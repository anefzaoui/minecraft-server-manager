'use strict';

// Docker events watcher: turns container die/start/oom events on managed
// containers into history events, updates cached status, and drives crash
// detection with auto-restart backoff.

const path = require('node:path');
const { getDocker } = require('./connect');
const { LABEL, inspectStatus } = require('./containers');
const { fetchLogs } = require('./logs');
const { recordEvent, lifecycleActionSince } = require('../events');
const db = require('../db');
const { classify } = require('../analytics/logClassifier');
const logger = require('../logger')(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');

const MAX_RAPID_CRASHES = 3;
const CRASH_WINDOW_MINUTES = 10;
// How long a stop/restart/kill request still "explains" a container exit (a slow
// world save can run well past docker's SIGTERM→SIGKILL grace, and the events
// stream can deliver events late, so the kill lands outside the old 3-min window;
// 137 during a stop must never read as an unrequested crash).
const STOP_REQUESTED_WINDOW_MINUTES = 10;

/** Whether an event is about a container this server no longer uses (a rebuild replaced it). */
function fromReplacedContainer(server, evt) {
  const eventContainer = evt.id || (evt.Actor && evt.Actor.ID);
  return Boolean(eventContainer && server.container_id && eventContainer !== server.container_id);
}

/**
 * Whether a stop, restart or kill the panel asked for explains this event. The
 * request covers the run it ended and no later one: once the server was started
 * again, an exit is a new problem (running out of memory two minutes after a
 * restart is a crash). The old container of a rebuild is the exception, because
 * its exit can arrive after the new one has started.
 */
function stopRequestedFor(server, evt) {
  const request = db.get(
    `SELECT id FROM events WHERE server_id = ? AND type IN ('stop-requested','restart-requested','kill-requested')
       AND created_at > datetime('now', ?) ORDER BY id DESC LIMIT 1`,
    server.id,
    `-${STOP_REQUESTED_WINDOW_MINUTES} minutes`
  );
  if (!request) return false;
  if (fromReplacedContainer(server, evt)) return true;
  return !db.get(
    "SELECT 1 AS x FROM events WHERE server_id = ? AND type = 'started' AND id > ?",
    server.id,
    request.id
  );
}

// Docker streams one event per line and lines are complete frames, but a whole
// line must still be buffered before it can be parsed. Defense-in-depth cap: a
// stream that never delivers a newline (e.g. a daemon wedged mid-write) must
// not grow the buffer without bound - drop the oldest bytes once past the cap.
const MAX_EVENT_BUFFER_BYTES = 64 * 1024;

let stream = null;
let retryTimer = null;
let retryDelayMs = 5000;

async function startWatcher() {
  if (stream) return;
  const docker = getDocker();
  const s = await docker.getEvents({
    filters: { type: ['container'], label: ['msm.managed=true'] },
  });
  stream = s;
  let buffer = '';
  s.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    if (buffer.length > MAX_EVENT_BUFFER_BYTES) buffer = buffer.slice(buffer.length - MAX_EVENT_BUFFER_BYTES);
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        handleEvent(JSON.parse(line)).catch((err) =>
          logger.error('Handling a Docker event failed.', { err: serializeError(err) })
        );
      } catch {
        // intentional: a full line that isn't JSON (e.g. a status line from the
        // daemon) - there's no partial frame to wait for, so drop it.
      }
    }
  });
  const onDrop = () => {
    if (stream !== s) return; // stale stream's late event - a newer stream is live
    stream = null;
    retryLater();
  };
  s.on('error', onDrop);
  s.on('end', onDrop);
  logger.info('Connected to the Docker events stream.');
}

/** Schedule a reconnect. Keeps retrying forever; never dies after one failure.
 *  Backs off exponentially so a long daemon outage doesn't hammer the socket. */
function retryLater() {
  if (retryTimer) return; // a retry is already scheduled
  // grow the delay on each successive failure, capped at 60s
  retryTimer = setTimeout(() => {
    retryTimer = null;
    startWatcher()
      .then(() => {
        retryDelayMs = 5000; // connected again - reset the backoff
      })
      .catch((err) => {
        logger.warn('Reconnecting to the Docker events stream failed; retrying.', {
          err: serializeError(err, { includeStack: false }),
          retryInSeconds: retryDelayMs / 1000,
        });
        const next = retryDelayMs * 2;
        retryDelayMs = Math.min(next || retryDelayMs, 60_000);
        retryLater();
      });
  }, retryDelayMs);
  retryTimer.unref();
}

async function handleEvent(evt) {
  const serverId = evt.Actor && evt.Actor.Attributes && evt.Actor.Attributes[LABEL];
  if (!serverId) return;
  // Soft-deleted rows are tombstones: die/start events landing after a delete
  // must not resurrect status or pollute history for a server that is gone.
  const server = db.get('SELECT * FROM servers WHERE id = ? AND deleted_at IS NULL', serverId);
  if (!server) return;

  // Docker emits the event kind as both `status` and `Action` (daemons have
  // historically sent `status`, newer releases also/only `Action`). Reading
  // only `status` means a crash reported as Action:"die" - exactly what a
  // SIGSEGV'd Java process produces - is ignored entirely: the server is never
  // marked crashed, let alone auto-restarted.
  const eventStatus = evt.status || evt.Action || evt.action || '';

  if (eventStatus === 'start') {
    db.run(
      "UPDATE servers SET status = 'starting', last_started_at = datetime('now'), stay_off = 0 WHERE id = ?",
      serverId
    );
    void require('../analytics/ingest').serverStarted(serverId);
    return;
  }
  if (eventStatus === 'health_status: healthy') {
    db.run("UPDATE servers SET status = 'running' WHERE id = ?", serverId);
    // A server on LATEST may have installed a newer Minecraft just now.
    require('../updates/checker').settleFollowingVersion(serverId);
    return;
  }
  if (eventStatus === 'health_status: unhealthy') {
    // The process is alive but the server stopped answering `mc-health` -
    // a "running but dead" state the die/oom events never cover. Only act on
    // it for a server the panel currently thinks is up (not one mid-stop).
    // A graceful stop of a slow-saving world keeps status 'running' while
    // mc-health probes fail, so skip the flip/alert if a stop/restart/kill was
    // just requested (same window the die handler below uses).
    const stopRequested = stopRequestedFor(server, evt);
    if (!stopRequested && ['running', 'starting', 'stalled'].includes(server.status)) {
      db.run("UPDATE servers SET status = 'unhealthy' WHERE id = ?", serverId);
      const already = db.get(
        "SELECT 1 AS x FROM events WHERE server_id = ? AND type = 'unhealthy' AND created_at > datetime('now', '-15 minutes')",
        serverId
      );
      if (!already) {
        const excerpt = await fetchLogs(serverId, { tail: 200 }).catch(() => '');
        const diag = diagnoseFatal(excerpt);
        recordEvent({
          serverId,
          type: 'unhealthy',
          summary: diag
            ? `Server stopped responding: ${diag.summary}`
            : 'Server stopped responding to health checks (process still running). Check the console; a restart may be needed.',
          details: { diagnosis: diag ? diag.key : null },
          logExcerpt: excerpt || null,
        });
      }
    }
    return;
  }
  if (eventStatus === 'oom') {
    recordEvent({
      serverId,
      type: 'oom',
      summary:
        'The server was stopped for running out of memory. Raise the container memory limit or lower the memory for Minecraft.',
    });
    return;
  }
  if (eventStatus !== 'die') return;
  // The old container's exit after a rebuild says nothing about the new one.
  if (fromReplacedContainer(server, evt) && stopRequestedFor(server, evt)) return;

  // The container is gone, so no leave lines will ever arrive: close any
  // sessions still open at the moment it died.
  try {
    const nano = Number(evt.timeNano);
    const secs = Number(evt.time);
    const diedAt =
      Number.isFinite(nano) && nano > 0 ? nano / 1e6 : Number.isFinite(secs) && secs > 0 ? secs * 1000 : NaN;
    const ts = Number.isNaN(diedAt) ? new Date() : new Date(diedAt);
    require('../analytics/ingest').closeAllSessions(serverId, ts.toISOString());
  } catch (err) {
    logger.warn('Closing open player sessions after a container exit failed.', {
      serverId,
      err: serializeError(err, { includeStack: false }),
    });
  }

  const exitCode = Number(evt.Actor.Attributes.exitCode ?? -1);
  const stopRequested = stopRequestedFor(server, evt);
  // Clean exits are judged by the exit code, not just the request window:
  // 0 = normal, 143 = SIGTERM (docker stop), 130 = SIGINT - all intentional.
  // A clean exit the panel did not ask for (an in-game `/stop`, a console
  // `stop`, the image's own auto-stop, a host shutdown) is still a stop, never
  // a crash: the panel must not fight the person or tool that stopped it.
  const cleanExit = exitCode === 0 || exitCode === 143 || exitCode === 130;
  // 137 = SIGKILL. A graceful `docker stop` escalates SIGTERM→SIGKILL after its
  // grace period, so a slow-saving world that misses the deadline exits 137 during
  // an intended stop. If a stop/restart was requested, treat it as intentional.
  const killedBySignal = exitCode === 137;

  // Fabric, Quilt and some server software print why they can't start and then
  // leave with code 0. Nobody asked for that stop, and the owner needs the reason.
  const gaveUp =
    exitCode === 0 && !stopRequested && ['starting', 'stalled'].includes(server.status)
      ? await startFailure(server)
      : null;
  if (gaveUp) {
    // Somebody may have started it again while its log was read.
    const now = db.get('SELECT last_started_at FROM servers WHERE id = ?', serverId);
    if (!now || now.last_started_at !== server.last_started_at) return;
  }

  if (!gaveUp && (cleanExit || (killedBySignal && stopRequested))) {
    db.run("UPDATE servers SET status = 'stopped' WHERE id = ?", serverId);
    const before = db.get('SELECT COALESCE(MAX(id), 0) AS id FROM events').id;
    // Lazy: the wake service starts servers, which leads back here.
    if (stopRequested || (await require('../services/wake').fellAsleep(serverId))) return;
    // Asked again: deciding whether it fell asleep takes a moment, and a Stop writes its own line.
    // A restart may even have started it again by now.
    const stoppedMeanwhile = db.get(
      `SELECT 1 AS x FROM events WHERE server_id = ? AND id > ?
         AND type IN ('stop-requested', 'restart-requested', 'kill-requested') LIMIT 1`,
      serverId,
      before
    );
    if (!stoppedMeanwhile) {
      db.run('UPDATE servers SET stay_off = 1 WHERE id = ?', serverId);
      recordEvent({ serverId, type: 'stopped', summary: `Server stopped (exit code ${exitCode}).` });
    }
    return;
  }

  // Crash path - even inside a stop/restart window a non-zero, non-signal exit
  // is a crash and must be recorded as one (a config error surfacing right
  // after a restart is exactly the case an operator needs to see).
  db.run("UPDATE servers SET status = 'crashed' WHERE id = ?", serverId);
  const excerpt = gaveUp || (await logsOfThisRun(server));

  // Config errors never fix themselves - diagnose them so the crash event
  // says WHAT to do, and skip auto-restarts that would just burn cycles.
  const diagnosis = diagnoseFatal(excerpt);
  // Only crashes that actually reach the auto-restart path count toward the
  // crash-loop backoff. A config-error crash, a stop-window crash, or a SIGKILL
  // is still recorded as 'crashed' but never armed a restart, so it must not
  // inflate the count (or the exponential backoff) for a later real one.
  const armedRestart = !diagnosis && !stopRequested && !killedBySignal && Boolean(server.auto_restart);
  recordEvent({
    serverId,
    type: 'crashed',
    summary: diagnosis
      ? `Server crashed: ${diagnosis.summary}`
      : gaveUp
        ? "The server couldn't start. The reason is in its log, near the end."
        : `Server crashed (exit code ${exitCode})${stopRequested ? ' while a stop or restart was in progress' : ''}.`,
    details: {
      exitCode,
      duringStopWindow: Boolean(stopRequested),
      diagnosis: diagnosis ? diagnosis.key : null,
      armedRestart,
    },
    logExcerpt: excerpt || null,
  });
  if (!armedRestart) return; // config error / stop window / SIGKILL / no auto_restart

  armRestart(serverId);
}

/** The end of the log since the server's last start, so an older run's error isn't read as this one's. */
function logsOfThisRun(server) {
  const started = Date.parse(`${String(server.last_started_at || '').replace(' ', 'T')}Z`);
  const since = Number.isFinite(started) ? Math.floor(started / 1000) - 5 : undefined;
  return fetchLogs(server.id, { tail: 300, since }).catch(() => '');
}

const WAS_UP = /Done \(/;

/** A log without what players said and did in it: nobody can type a crash reason into the chat. */
function serverLines(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => !classify(line))
    .join('\n');
}

/** The log of a start that failed, or null when the server simply stopped. */
async function startFailure(server) {
  const log = await logsOfThisRun(server);
  if (WAS_UP.test(serverLines(log))) return null; // it was up, so this was a stop
  return /Failed to start the minecraft server|Incompatible mods found!/i.test(log) || diagnoseFatal(log) ? log : null;
}

/** Count restart-arming crashes for `serverId` inside the crash-loop window,
 *  from the events table (not an in-memory map) so a panel restart in the
 *  middle of a crash loop doesn't wipe the backoff. */
function countArmedCrashes(serverId) {
  return (
    db.get(
      `SELECT COUNT(*) AS n FROM events
         WHERE server_id = ? AND type = 'crashed'
           AND created_at > datetime('now', ?)
           AND json_extract(details_json, '$.armedRestart') = 1`,
      serverId,
      `-${CRASH_WINDOW_MINUTES} minutes`
    )?.n || 0
  );
}

/**
 * Arm the guarded auto-restart after an unexpected exit, with exponential
 * backoff shared across crashes and unrequested stops (persisted to the events
 * table so a panel restart mid-loop doesn't reset it, and the previous event
 * is already recorded before this is called).
 */
function armRestart(serverId) {
  const recentCrashes = countArmedCrashes(serverId) || 1;
  if (recentCrashes > MAX_RAPID_CRASHES) {
    const suspended = db.get(
      `SELECT 1 AS x FROM events WHERE server_id = ? AND type = 'crash-loop'
         AND created_at > datetime('now', ?)`,
      serverId,
      `-${CRASH_WINDOW_MINUTES} minutes`
    );
    if (!suspended) {
      recordEvent({
        serverId,
        type: 'crash-loop',
        summary: `Auto-restart suspended: ${recentCrashes} crashes within ${CRASH_WINDOW_MINUTES} minutes.`,
      });
    }
    return;
  }
  const delayMs = 5000 * 2 ** (recentCrashes - 1); // 5s, 10s, 20s
  const armedAt = Date.now(); // a Stop pressed during the delay must count
  setTimeout(async () => {
    try {
      await restartAfterCrash(serverId, recentCrashes, { since: armedAt });
    } catch (err) {
      logger.error('An automatic restart after a crash failed.', {
        serverId,
        err: serializeError(err),
      });
    }
  }, delayMs).unref();
}

// Another action holding the server (a port change, a backup or its cleanup, a
// restore) answers a start with 409. A crashed server must not stay down over
// that: try again every 20 s until the action is done, for up to 30 minutes.
const BUSY_RETRY_MS = 20_000;
const BUSY_MAX_WAIT_MS = 30 * 60_000;

/**
 * Whether a crashed server still wants this automatic restart.
 * @param {string} serverId
 * @param {number} since ms epoch: when this restart was armed
 */
function stillWantsAutoRestart(serverId, since) {
  const row = db.get('SELECT auto_restart FROM servers WHERE id = ? AND deleted_at IS NULL', serverId);
  if (!row || !row.auto_restart) return false;
  return !lifecycleActionSince(serverId, since);
}

/**
 * Start a crashed server, unless something else already dealt with it.
 * @param {string} serverId
 * @param {number} attemptNo which rapid-crash attempt this is (for history)
 * @param {{ since?: number, retryMs?: number, maxWaitMs?: number }} [opts] since:
 *   when the restart was armed (default now)
 * @returns {Promise<boolean>} whether it was started
 */
async function restartAfterCrash(
  serverId,
  attemptNo,
  { since = Date.now(), retryMs = BUSY_RETRY_MS, maxWaitMs = BUSY_MAX_WAIT_MS } = {}
) {
  const calledAt = since;
  const giveUpAt = Date.now() + maxWaitMs;
  for (;;) {
    // Re-check before every try so this can't race what people did meanwhile:
    // the container must still read as crashed, and the server must still want
    // this restart - not deleted, auto-restart still on, and nobody has stopped,
    // killed or started it since (a stopped crashed container still reads as
    // crashed to Docker, so only the history says someone stopped it).
    if (!stillWantsAutoRestart(serverId, calledAt)) return false;
    const info = await inspectStatus(serverId);
    // Docker calls a start that failed with exit code 0 "stopped"; the panel's own row knows better.
    const down =
      info.status === 'crashed' ||
      (info.status === 'stopped' &&
        !info.neverRan &&
        db.get('SELECT status FROM servers WHERE id = ?', serverId)?.status === 'crashed');
    if (!(info.exists && down)) return false;
    try {
      // Go through the guarded lifecycle (not startContainer directly) so this
      // can't race a user start/recreate/delete and so pending config changes
      // (pending_recreate) are honored rather than starting a stale container.
      await require('../services/servers').startServer(serverId, { actor: 'watcher' });
    } catch (err) {
      const busy = err && err.code === 'BUSY';
      if (!busy) throw err;
      if (Date.now() + retryMs > giveUpAt) {
        recordEvent({
          serverId,
          type: 'auto-restart-gave-up',
          summary:
            'Gave up restarting the server after its crash because another action kept it busy for too long. Start it from the panel.',
        });
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, retryMs).unref());
      continue;
    }
    recordEvent({
      serverId,
      type: 'auto-restarted',
      summary: `Auto-restart attempt ${attemptNo}/${MAX_RAPID_CRASHES} after a crash.`,
    });
    return true;
  }
}

/**
 * True when a server is currently held back by crash-loop protection - either an
 * explicit 'crash-loop' suspension event, or enough recent restart-arming
 * crashes to have tripped MAX_RAPID_CRASHES. The boot-time crash recovery checks
 * this so a panel restart mid-loop doesn't start the server one more time.
 */
function inCrashLoopBackoff(serverId) {
  const suspended = db.get(
    `SELECT 1 AS x FROM events WHERE server_id = ? AND type = 'crash-loop'
       AND created_at > datetime('now', ?)`,
    serverId,
    `-${CRASH_WINDOW_MINUTES} minutes`
  );
  if (suspended) return true;
  return countArmedCrashes(serverId) > MAX_RAPID_CRASHES;
}

/** Match known unrecoverable startup errors → actionable message. */
const DIAG_MAX_CHARS = 128 * 1024; // fatal errors are in the recent log; never regex a huge blob
function diagnoseFatal(logText) {
  if (!logText) return null;
  // Bound the scanned text to the newest tail - these are startup-fatal errors,
  // so scanning the whole (potentially large) excerpt up to 6 times is wasted
  // work that only grows with uptime.
  const scan = serverLines(logText.length > DIAG_MAX_CHARS ? logText.slice(-DIAG_MAX_CHARS) : logText);
  const KNOWN = [
    {
      key: 'cf-api-key',
      re: /API key is not set.*CF_API_KEY/is,
      summary: 'The CurseForge API key is missing. Add your key in Settings → API keys, then rebuild this server.',
    },
    {
      key: 'eula',
      re: /You need to agree to the EULA/i,
      summary:
        'The Minecraft EULA was not accepted. Rebuild the server from the panel and it will accept the EULA automatically.',
    },
    {
      key: 'java-version',
      re: /UnsupportedClassVersionError/i,
      summary:
        'Wrong Java version for this Minecraft build. Set the Java image override in Settings (or clear it to auto), then rebuild the server.',
    },
    {
      key: 'world-downgrade',
      re: /No key dimensions in MapLike|loading a newer world|created by a newer version/i,
      summary:
        'The world was created on a newer Minecraft version than this server runs. Reset or swap the world on the Worlds tab, or raise the Minecraft version.',
    },
    {
      key: 'port-bind',
      re: /Failed to bind to port|Address already in use/i,
      summary:
        'The game port is already in use on this machine. Pick another one on the Settings → Configuration tab. The change applies right away.',
    },
    {
      key: 'oom',
      re: /OutOfMemoryError/i,
      summary:
        'Java ran out of memory. Raise RAM in Settings → Resources (packs usually need 4 to 8 GB), then rebuild the server.',
    },
  ];
  for (const k of KNOWN) if (k.re.test(scan)) return k;
  // Mods keep a server from starting. Once it was up, their old warnings explain nothing.
  return WAS_UP.test(scan) ? null : diagnoseMods(scan);
}

/** What Fabric and Quilt say when a mod keeps the server from starting, in words that name the mod. */
function diagnoseMods(scan) {
  const missing = scan.match(/Mod '([^'\n]{1,80})' \([^)\n]*\) \S+ requires ([^\n]{1,160}?), which is missing!/);
  if (missing) {
    const what = missing[2].replace(/^(?:any version|version \S+(?: or later)?) of /, '').replace(/^mod /, '');
    return {
      key: 'mod-missing-dependency',
      summary: `The mod ${missing[1]} needs ${what}, which isn't installed. Add it on the Mods tab, or remove ${missing[1]}.`,
    };
  }
  if (/Incompatible mods found!|Some of your mods are incompatible/i.test(scan)) {
    return {
      key: 'mod-conflict',
      summary:
        "Some mods don't fit together, or don't fit this Minecraft version. The log names them near its end. Update or remove them on the Mods tab.",
    };
  }
  const broken = scan.match(/due to errors, provided by '([^'\n]{1,80})'/);
  if (!broken) return null;
  // Classes only the game has: class_437 is its screen class in Fabric's own names.
  const wantsGame =
    /(?:NoClassDefFoundError|ClassNotFoundException): (?:net[./]minecraft[./](?:class_(?:437|310)\b|client[./])|com[./]mojang[./]blaze3d)|in environment type SERVER/.test(
      scan.slice(broken.index)
    );
  return {
    key: wantsGame ? 'mod-client-only' : 'mod-failed',
    summary: wantsGame
      ? `The mod "${broken[1]}" only works in the player's game and keeps the server from starting. Remove or disable it on the Mods tab.`
      : `The mod "${broken[1]}" failed and keeps the server from starting. Update, disable or remove it on the Mods tab.`,
  };
}

module.exports = { startWatcher, handleEvent, diagnoseFatal, inCrashLoopBackoff, restartAfterCrash };
