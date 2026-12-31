'use strict';

// Sleeping servers: a server that stopped because nobody was on it, and starts
// again when somebody joins (issue #163).
//
// Stopping is the image's own auto-stop. The panel then holds the server's game
// port with a small listener (src/wake/) that shows the server as asleep in the
// server list and starts it when somebody tries to join. The port changes hands
// twice: the listener lets go right before the container starts, and takes it
// again after the server fell asleep. One lock per server keeps that in order.
//
// `sleeping_since` says that a server should be asleep. `status` says 'sleeping'
// only while the listener is really up: a server nobody can wake reads "Stopped".

const path = require('node:path');
const db = require('../db');
const config = require('../config');
const { readSmallFile } = require('../storage/readSmallFile');
const { decode } = require('../storage/serverProperties');
const { valuesIn } = require('../utils/javaProperties');
const { recordEvent } = require('../events');
const { createKeyedMutex } = require('../utils/keyedMutex');
const httpError = require('../utils/httpError');
const { heldBy, onWork, operationOn } = require('./opLock');
const logger = require('../logger')(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');

/** After this many wakes that failed, or that nobody then played on, joins stop waking the server for a while. */
const MAX_IDLE_WAKES = 3;
const IDLE_WAKES_HOURS = 6;
/** How long joins don't try again after the first wake that failed, and after the second. */
const RETRY_AFTER_MS = [60_000, 10 * 60_000];
/** An icon the game accepts is 64x64; a bigger file than this isn't one. */
const MAX_ICON_BYTES = 20 * 1024;
const MAX_LIST_BYTES = 4 * 1024 * 1024;
const MAX_PROPERTIES_BYTES = 256 * 1024;

// How the image says that its auto-stop is what stops the server. Both start the
// line, where a chat message can't be: those come after the game's own prefix.
const AUTO_STOP_RE =
  /^(?:\[Autostop loop\] No client (?:connected since startup|reconnected) - stopping|\[\d{4}-[^\]\s]+\] \[Autostop\] )/m;

/**
 * @typedef {object} Holder what holds a sleeping server's port
 * @property {(answers: import('../wake/protocol').Answers) => void} update
 * @property {() => Promise<void>} stop
 * @property {number} port
 * @property {boolean} [ended] it broke, and holds the port no longer
 */

/** @type {Map<string, Holder>} */
const holders = new Map();
/** Why a sleeping server can't be woken by joining. @type {Map<string, string>} */
const problems = new Map();
/** The reasons already in the history since the server fell asleep. @type {Map<string, Set<string>>} */
const told = new Map();
/** Wakes that failed since the server last started. @type {Map<string, { count: number, last: number }>} */
const failures = new Map();
/** Servers whose container is about to take the port. @type {Set<string>} */
const starting = new Set();
/** Servers a join is starting. @type {Set<string>} */
const waking = new Set();
const { withLock } = createKeyedMutex();

/** @param {any} server a row or a server object */
function autoStops(server) {
  const env = server.env || JSON.parse(server.env_json || '{}');
  return String(env.ENABLE_AUTOSTOP || '').toLowerCase() === 'true';
}

/** Whether an empty server goes to sleep instead of just stopping. */
const canSleep = (server) => Boolean(server && server.wake_on_join) && autoStops(server);

const row = (id) => db.get('SELECT * FROM servers WHERE id = ? AND deleted_at IS NULL', id);

/** Whether the server is asleep, or would be if its listener was up. */
const isAsleep = (id) => Boolean(db.get('SELECT sleeping_since FROM servers WHERE id = ?', id)?.sleeping_since);

/** Whether a join can wake the server right now. */
const isListening = (id) => holders.has(id);

// ---------------------------------------------------------------------------
// Who wakes it, and how often

/** Wakes since somebody last played, in the hours that count. */
function idleWakes(id) {
  return db.get(
    `SELECT COUNT(*) AS n FROM events
      WHERE server_id = ? AND type = 'woken' AND created_at > datetime('now', ?)
        AND created_at > COALESCE((SELECT datetime(MAX(started_at)) FROM player_sessions WHERE server_id = ?), '')`,
    id,
    `-${IDLE_WAKES_HOURS} hours`,
    id
  ).n;
}

/** Wakes that failed, in the hours that count. */
function failedWakes(id) {
  const f = failures.get(id);
  return f && Date.now() - f.last < IDLE_WAKES_HOURS * 3600_000 ? f.count : 0;
}

const isPaused = (id) => idleWakes(id) + failedWakes(id) >= MAX_IDLE_WAKES;

/** Whether the last wake failed so recently that trying again makes no sense yet. */
function isResting(id) {
  const count = failedWakes(id);
  if (!count) return false;
  return Date.now() - failures.get(id).last < (RETRY_AFTER_MS[count - 1] || Infinity);
}

/** Whether the panel is working on the server: its files may be half replaced, so nothing may start it. */
const isBusy = (id) => Boolean(heldBy(id));
// Whoever looks at the server list meanwhile must not read that joining wakes it.
onWork((id) => {
  if (holders.has(id)) syncSoon(id);
});

/** Put a reason in the history, once: the same one again tells nobody anything. */
function tellOnce(id, reason, summary) {
  if (!told.has(id)) told.set(id, new Set());
  const reasons = told.get(id);
  if (reasons.has(reason)) return;
  reasons.add(reason);
  recordEvent({ serverId: id, type: 'wake-failed', summary });
}

function recordPaused(id) {
  recordEvent({
    serverId: id,
    type: 'wake-paused',
    summary: `Joins tried to wake the server ${MAX_IDLE_WAKES} times in ${IDLE_WAKES_HOURS} hours, and nobody got to play. Joining doesn't start it for now. You can start it from the panel.`,
  });
}

/** It started, or somebody switched it off: what went wrong before is over. */
function forgetTroubles(id) {
  told.delete(id);
  failures.delete(id);
}

/**
 * Whether anybody who finds the port could wake this server, for the warning beside the
 * switch. A server that never ran has no file yet, so its settings answer.
 */
function isOpenToAnybody(server) {
  const enforced = require('./players').readWhitelistEnforced(server.id);
  if (enforced !== null) return !enforced;
  const { WHITELIST, ENABLE_WHITELIST } = server.env || {};
  return !WHITELIST && String(ENABLE_WHITELIST).toLowerCase() !== 'true';
}

/** @returns {string[]} the names in one of the game's own lists, in lower case */
function namesIn(id, file) {
  try {
    const list = JSON.parse(String(readSmallFile(['servers', id, file], MAX_LIST_BYTES)));
    return Array.isArray(list) ? list.map((e) => String((e && e.name) || '').toLowerCase()) : [];
  } catch {
    return []; // no such list, or one the game couldn't read either
  }
}

/** When the file that says so can't be read, only listed players wake the server. */
const hasWhitelist = (id) => require('./players').readWhitelistEnforced(id) !== false;

/**
 * Whether this name may wake the server. The name is only what the visitor sent:
 * nobody has checked it with Mojang, and nobody can before the server runs. So a
 * whitelist keeps strangers and scanners from waking the server, not somebody who
 * knows a listed name. Getting in is another matter: that the server decides.
 * @param {string} id
 * @param {string} name
 */
function mayWake(id, name) {
  const wanted = name.toLowerCase();
  if (namesIn(id, 'banned-players.json').includes(wanted)) return false;
  if (!hasWhitelist(id)) return true;
  return namesIn(id, 'whitelist.json').includes(wanted) || namesIn(id, 'ops.json').includes(wanted);
}

/** Somebody tried to join a sleeping server. Everyone gets the same message back, whatever comes of it. */
async function onLogin(id, name) {
  if (waking.has(id)) return;
  if (!isAsleep(id) || isBusy(id) || isPaused(id) || isResting(id) || !mayWake(id, name)) {
    logger.debug('A join did not wake a sleeping server.', { serverId: id });
    return;
  }
  waking.add(id);
  try {
    await require('./servers').startServer(id, { actor: 'system', wokenBy: name });
  } catch (err) {
    if (err && err.code === 'BUSY') return; // something else got there first; the player tries again anyway
    const reason = reasonOf(err);
    failures.set(id, { count: failedWakes(id) + 1, last: Date.now() });
    tellOnce(id, reason, `A join could not wake the server: ${reason}`);
    logger.warn('A join could not wake a sleeping server.', {
      serverId: id,
      err: serializeError(err, { includeStack: false }),
    });
    if (isPaused(id)) {
      recordPaused(id);
      syncSoon(id); // it says so in the server list too
    }
  } finally {
    waking.delete(id);
  }
}

/** An error as a sentence for people: our own ones are, Docker's are not. */
function reasonOf(err) {
  const message = String((err && err.message) || '');
  if (err && err.status) return /[.!?]$/.test(message) ? message : `${message}.`;
  if (
    err &&
    (err.code === 'EADDRINUSE' ||
      /port is already allocated|address already in use|ports are not available|only one usage of each socket/i.test(
        message
      ))
  ) {
    return 'Something else on this machine is using its port.';
  }
  if (err && err.code === 'EACCES') return 'The panel is not allowed to use its port.';
  return 'Docker reported a problem. The panel log has the details.';
}

/** The start that a join caused, for the history. Called by the server service once the server is starting. */
function recordWoken(id, name) {
  recordEvent({
    serverId: id,
    type: 'woken',
    summary: `Somebody joining as ${name} woke the server.`,
    details: { name, nameChecked: false },
  });
}

// ---------------------------------------------------------------------------
// What the sleeping server says

function motdOf(server) {
  let motd = server.env.MOTD;
  if (!motd) {
    const bytes = readSmallFile(['servers', server.id, 'server.properties'], MAX_PROPERTIES_BYTES);
    motd = bytes && valuesIn(decode(bytes).text).get('motd');
  }
  return (
    String(motd || server.display_name)
      .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\n|[\r\n]+/g, ' ')
      .replace(/[§&][0-9a-fk-or]/gi, '')
      .trim()
      .slice(0, 80) || server.display_name
  );
}

const PNG_START = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'); // the signature, then the header chunk

/** The server's icon, if it is one: a PNG of 64 by 64, which is all the game shows. */
function iconOf(id) {
  const png = readSmallFile(['servers', id, 'server-icon.png'], MAX_ICON_BYTES);
  if (!png || png.length < 24 || !png.subarray(0, 16).equals(PNG_START)) return undefined;
  if (png.readUInt32BE(16) !== 64 || png.readUInt32BE(20) !== 64) return undefined;
  return `data:image/png;base64,${png.toString('base64')}`;
}

/** @returns {import('../wake/protocol').Answers} */
function answersFor(server) {
  const paused = isPaused(server.id);
  const busy = isBusy(server.id);
  const hint = busy
    ? 'Sleeping, and being worked on.'
    : paused
      ? 'Sleeping. Its owner can start it.'
      : 'Sleeping. Join to wake it up.';
  return {
    motd: `${motdOf(server)}\n${hint}`,
    maxPlayers: Number(server.env.MAX_PLAYERS) || 20,
    favicon: iconOf(server.id),
    goodbye: busy
      ? "This server is asleep, and its owner's panel is working on it right now. Try again in a few minutes."
      : paused
        ? "This server is asleep, and joining doesn't start it right now. Ask its owner to start it."
        : hasWhitelist(server.id)
          ? 'This server is asleep. It starts when a player on its whitelist joins. If that is you, try again in a minute.'
          : 'This server was asleep and is starting now. Try again in a minute, or a little later if it is busy.',
  };
}

// Nobody turned it off, or asked for a stop since the server last started, but for a stop
// that failed: the server went on running after that one. Part of the statement that puts
// it to sleep, so that a Stop can't slip in between looking and writing.
const NOBODY_STOPPED_IT = `servers.stay_off = 0 AND NOT EXISTS (
  SELECT 1 FROM events e WHERE e.server_id = servers.id
    AND e.type IN ('stop-requested', 'restart-requested', 'kill-requested')
    AND e.id > COALESCE(
      (SELECT MAX(s.id) FROM events s WHERE s.server_id = servers.id AND s.type IN ('started', 'stop-failed')), 0))`;

// ---------------------------------------------------------------------------
// Holding the port

/**
 * Take a sleeping server's port: in this process, or through a helper container
 * when the panel runs in one that doesn't share the machine's network.
 * @returns {Promise<Holder>}
 */
async function hold(server) {
  const id = server.id;
  const helper = require('../docker/wakeHelper');
  const port = server.port_game;
  const answers = answersFor(server);
  const joined = (name) => void onLogin(id, name);
  /** @type {Holder} */
  const holder = { port, update() {}, stop: async () => {} };
  const lost = () => {
    holder.ended = true;
    if (holders.get(id) !== holder) return; // another one has taken over, or this one never got to
    holders.delete(id);
    logger.warn('The listener of a sleeping server ended. The next check starts it again.', { serverId: id });
    db.run("UPDATE servers SET status = 'stopped' WHERE id = ? AND status = 'sleeping'", id);
  };
  // A panel in a container that Docker knows is on the machine Docker runs on, whatever
  // the address it reaches Docker at (a socket proxy, host.docker.internal).
  const own = await helper.ownContainer().catch((err) => {
    if (helper.dockerIsElsewhere()) return null;
    throw err;
  });
  if (!own && helper.dockerIsElsewhere()) {
    throw httpError(409, "Docker runs on another machine, so the panel can't listen on the server's port.");
  }
  if (own && !own.hostNetwork) {
    return Object.assign(
      holder,
      await helper.startHelper({ serverId: id, hostPort: port, answers, onJoin: joined, onExit: lost })
    );
  }
  const { createListener } = require('../wake/listener');
  const listener = createListener({ answers, onLogin: joined, onError: lost });
  await listener.listen(port, config.ports.gameBindHost || (await helper.defaultBindHost()) || undefined);
  return Object.assign(holder, { update: listener.update, stop: listener.close });
}

async function letGo(id) {
  const holder = holders.get(id);
  if (!holder) return;
  holders.delete(id);
  await holder.stop();
}

/**
 * Bring the listener in line with the server's row: up while the server is asleep
 * and allowed to be, on its current port, saying the current things; gone
 * otherwise. Safe to call at any time, and called after everything that may change it.
 * @param {string} id
 */
function sync(id) {
  return withLock(id, async () => {
    const { getServer } = require('./servers');
    let server = getServer(id);
    if (server && server.sleeping_since && !canSleep(server)) {
      // The setting was switched off while it slept: it is simply stopped now.
      clearSleep(id);
      server = getServer(id);
    }
    const wanted = Boolean(server && server.sleeping_since) && !starting.has(id);
    const holder = holders.get(id);
    if (holder && (!wanted || holder.port !== server.port_game)) await letGo(id);
    if (!wanted) {
      problems.delete(id);
      return;
    }
    try {
      const kept = holders.get(id);
      if (kept) kept.update(answersFor(server));
      else {
        const taken = await hold(server);
        if (taken.ended) throw new Error('The listener ended right after it started.');
        holders.set(id, taken);
      }
      problems.delete(id);
      db.run(
        `UPDATE servers SET status = 'sleeping'
          WHERE id = ? AND sleeping_since IS NOT NULL AND status IN ('stopped', 'crashed')`,
        id
      );
    } catch (err) {
      const reason = reasonOf(err);
      db.run("UPDATE servers SET status = 'stopped' WHERE id = ? AND status = 'sleeping'", id);
      if (problems.get(id) !== reason) {
        problems.set(id, reason);
        tellOnce(id, reason, `The server is empty and stopped, but joining can't wake it: ${reason}`);
        logger.warn('Could not listen for players on the port of a sleeping server.', {
          serverId: id,
          port: server.port_game,
          err: serializeError(err, { includeStack: false }),
        });
      }
    }
  });
}

/** Like sync, for callers that don't wait: a failure is logged, never thrown at them. */
function syncSoon(id) {
  sync(id).catch((err) =>
    logger.error('Checking a sleeping server failed.', { serverId: id, err: serializeError(err) })
  );
}

function clearSleep(id) {
  db.run(
    "UPDATE servers SET sleeping_since = NULL, status = CASE status WHEN 'sleeping' THEN 'stopped' ELSE status END WHERE id = ?",
    id
  );
}

/**
 * Run `start`, which starts the server's container, with the game port free. The
 * listener lets go right before it, and takes the port back if the start fails.
 * @template T
 * @param {string} id
 * @param {() => Promise<T>} start
 * @returns {Promise<T>}
 */
async function withPortFree(id, start) {
  starting.add(id);
  try {
    await sync(id);
    const result = await start();
    clearSleep(id);
    forgetTroubles(id);
    return result;
  } finally {
    starting.delete(id);
    if (isAsleep(id)) syncSoon(id);
  }
}

/**
 * Docker says that a server runs which should be asleep: the panel ended, or lost Docker's
 * answer, between the container's start and writing that down. It is awake. Left as it was,
 * a Stop would only switch off the sleep, and the server would run on.
 * @param {{ id: string, sleeping_since: string | null }} server as it was before Docker was asked
 */
async function foundRunning({ id, sleeping_since: since }) {
  if (!since || starting.has(id)) return; // a start under way writes it down itself
  const awake = db.run('UPDATE servers SET sleeping_since = NULL WHERE id = ? AND sleeping_since = ?', id, since);
  if (!awake.changes) return;
  logger.info('A server that was put down as asleep is running.', { serverId: id });
  forgetTroubles(id);
  await sync(id);
}

/** Somebody stopped, restored or deleted the server: from now on it is off, and a join doesn't start it. */
async function switchOff(id) {
  if (!isAsleep(id) && !holders.has(id)) return false;
  clearSleep(id);
  forgetTroubles(id);
  await sync(id);
  return true;
}

/**
 * Work that replaces a server's files is about to begin (a pack update): the server
 * stops being asleep, so that no join can start it halfway. If the panel is cut off
 * in the middle, the server is simply stopped.
 * @param {string} id
 * @returns {Promise<{ wasAsleep: boolean, backToSleep: () => Promise<void> }>}
 *   backToSleep: for when nothing was changed after all
 */
async function letGoForWork(id) {
  if (waking.has(id)) {
    throw httpError(409, 'Somebody just joined, so the server is starting. Try again once it is up.');
  }
  const server = row(id);
  const since = server?.sleeping_since;
  if (!since) return { wasAsleep: false, backToSleep: async () => {} };
  clearSleep(id);
  await sync(id);
  return {
    wasAsleep: true,
    backToSleep: async () => {
      // Not if somebody started or stopped it meanwhile.
      db.run(
        `UPDATE servers SET sleeping_since = ?
          WHERE id = ? AND deleted_at IS NULL AND wake_on_join = 1 AND sleeping_since IS NULL
            AND status = 'stopped' AND last_started_at IS ? AND ${NOBODY_STOPPED_IT}`,
        since,
        id,
        server.last_started_at
      );
      await sync(id);
    },
  };
}

// ---------------------------------------------------------------------------
// Falling asleep

// Longer than the version check before a restart may take (servers.js, HOLD_TIMEOUT_MS).
const DECIDE_MAX_MS = 15_000;

/**
 * A restart or a rebuild first checks whether it may go ahead, and only then writes to the
 * history that it stops the server. When the server ends by itself in between, wait for that
 * line, or for the refusal: a restart that is refused leaves an empty server asleep.
 * @param {string} id
 */
async function restartDecided(id) {
  const giveUpAt = Date.now() + DECIDE_MAX_MS;
  const undecided = () =>
    ['restart', 'recreate'].includes(operationOn(id) || '') &&
    db.get(`SELECT 1 AS x FROM servers WHERE id = ? AND ${NOBODY_STOPPED_IT}`, id);
  while (undecided() && Date.now() < giveUpAt) await new Promise((r) => setTimeout(r, 50));
}

/**
 * After a clean stop nobody asked for: if the image's auto-stop did it and the
 * server may sleep, put it to sleep.
 * @param {string} id
 * @returns {Promise<boolean>} whether it sleeps now (or should, with the reason it can't in history)
 */
async function fellAsleep(id) {
  const server = row(id);
  if (!canSleep(server) || starting.has(id)) return false;
  const startedMs = Date.parse(`${String(server.last_started_at || '').replace(' ', 'T')}Z`);
  const log = await require('../docker/logs')
    .fetchLogs(id, {
      tail: 200,
      // The container is reused: an auto-stop of an earlier run is not this one.
      since: Number.isFinite(startedMs) ? Math.floor(startedMs / 1000) - 5 : undefined,
    })
    .catch(() => '');
  if (!AUTO_STOP_RE.test(log)) return false;
  await restartDecided(id);
  // Read again: a start or stop may have come in while Docker answered.
  const changed = db.run(
    `UPDATE servers SET sleeping_since = datetime('now'), status = 'stopped'
      WHERE id = ? AND deleted_at IS NULL AND wake_on_join = 1 AND sleeping_since IS NULL AND last_started_at IS ?
        AND ${NOBODY_STOPPED_IT}`,
    id,
    server.last_started_at
  ).changes;
  if (!changed) return isAsleep(id);
  recordEvent({
    serverId: id,
    type: 'asleep',
    summary: 'Nobody was playing, so the server went to sleep. Joining it starts it again.',
  });
  if (isPaused(id)) recordPaused(id);
  logger.info('A server went to sleep.', { serverId: id });
  await sync(id);
  return true;
}

/**
 * The state to show for a server Docker says is not running.
 * @param {string} id
 * @param {string} status what Docker's answer means otherwise
 */
function restingStatus(id, status) {
  if (!['stopped', 'crashed'].includes(status) || !isAsleep(id)) return status;
  return isListening(id) ? 'sleeping' : 'stopped';
}

/** Check every sleeping server: a port that was taken may be free by now, a pause over. */
async function syncAll() {
  const ids = new Set([
    ...holders.keys(),
    ...db.all('SELECT id FROM servers WHERE sleeping_since IS NOT NULL AND deleted_at IS NULL').map((r) => r.id),
  ]);
  for (const id of ids) await sync(id);
}

/** At panel start: clear away what an earlier run left, then hold the ports again. */
async function resume() {
  const helper = require('../docker/wakeHelper');
  const known = (id) => Boolean(db.get('SELECT 1 AS x FROM servers WHERE id = ?', id));
  await helper.removeLeftovers(known).catch((err) =>
    logger.warn('Looking for helper containers of an earlier run failed.', {
      err: serializeError(err, { includeStack: false }),
    })
  );
  await syncAll();
}

/** Let go of every port. The servers stay asleep: the next panel start takes the ports again. */
async function shutdown() {
  await Promise.allSettled([...holders.keys()].map(letGo));
  for (const memory of [problems, told, failures]) memory.clear(); // a new panel starts without them too
}

/**
 * What the pages and the API say about it.
 * @param {any} server
 * @returns {{ enabled: boolean, joinWakes: boolean, note: string | null }}
 *   enabled: it goes to sleep when it's empty. joinWakes: a join starts it now.
 *   note: a sentence on how to wake it, for a server that is asleep.
 */
function describe(server) {
  const enabled = canSleep(server);
  if (!server.sleeping_since) return { enabled, joinWakes: false, note: null };
  const problem = problems.get(server.id);
  if (problem) return { enabled, joinWakes: false, note: `Nobody is playing, and joining can't wake it: ${problem}` };
  if (isPaused(server.id)) {
    return {
      enabled,
      joinWakes: false,
      note: `Nobody is playing. Joins tried to wake it ${MAX_IDLE_WAKES} times and nobody got to play, so joining doesn't wake it for now. Start it here.`,
    };
  }
  if (!isListening(server.id)) {
    const note = "Nobody is playing. Joining can't wake it right now. The panel tries again within a minute.";
    return { enabled, joinWakes: false, note };
  }
  if (isBusy(server.id)) {
    const note =
      "Nobody is playing. The panel is working on the server right now, so joining doesn't wake it until that's done.";
    return { enabled, joinWakes: false, note };
  }
  const note = server.port_bedrock
    ? 'Nobody is playing. Joining the server wakes it up, from Java Edition only.'
    : 'Nobody is playing. Joining the server wakes it up.';
  return { enabled, joinWakes: true, note };
}

module.exports = {
  autoStops,
  canSleep,
  isAsleep,
  isListening,
  fellAsleep,
  switchOff,
  withPortFree,
  foundRunning,
  letGoForWork,
  isOpenToAnybody,
  recordWoken,
  restingStatus,
  sync,
  syncSoon,
  syncAll,
  resume,
  shutdown,
  describe,
  onLogin,
  mayWake,
  AUTO_STOP_RE,
  MAX_IDLE_WAKES,
};
