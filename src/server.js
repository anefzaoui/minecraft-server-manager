'use strict';

// Error-reporting seam FIRST - before anything else loads - so a future Sentry
// wiring in instrument.js patches the runtime ahead of the rest of the app.
require('./instrument');

// Preflight SECOND - fail clearly on an unsupported Node runtime before config,
// the DB, or the runtime error net can turn it into a cryptic crash.
require('./preflight');

const logger = require('./logger')('boot');
const { captureError, closeSentry } = require('./instrument');
const { serializeError } = require('./utils/logSanitize');
const { makeFailureThrottle } = require('./logger');

// How often boot re-checks a Docker daemon that was not reachable yet.
const DOCKER_RETRY_MS = 15_000;

function bailOut(code = 1) {
  closeSentry().finally(() => process.exit(code));
}

function installRuntimeGuards() {
  // Last-resort safety net: a control panel must stay up. The specific fixes (e.g.
  // WebSocket 'error' handlers) prevent the known crash paths; this backstop keeps
  // a stray uncaught error or rejected promise from taking the whole panel down.
  // Installed only AFTER a successful boot, so startup errors stay fatal and
  // visible instead of being silently swallowed.
  //
  // Operators running under a supervisor (systemd, Docker restart:) that WANT a
  // hard restart on an unexpected fault can set MSM_EXIT_ON_FATAL=1.
  const exitOnFatal = /^(1|true|yes)$/i.test(process.env.MSM_EXIT_ON_FATAL || '');

  const report = (kind, err) => {
    const info = serializeError(err);
    // Structured line for log aggregators, plus a panel event so it surfaces in
    // Activity (and Discord Alerts, if wired) rather than only in stdout.
    logger.error('Caught a fatal runtime fault and kept the panel alive.', { kind, err: info });
    captureError(err, { scope: 'runtime-guard', kind });
    try {
      require('./events').recordEvent({
        type: 'panel-error',
        actor: 'system',
        summary: `Uncaught ${kind}: ${info.errorMessage}.`.slice(0, 300),
        details: info,
      });
    } catch {
      /* the DB may be exactly what broke - never let reporting throw */
    }
    if (exitOnFatal) process.exit(1);
  };

  process.on('uncaughtException', (err) => report('exception', err));
  process.on('unhandledRejection', (reason) => report('rejection', reason));
}

try {
  const config = require('./config');
  const { ensureDataRoot } = require('./storage/dataRoot');
  const { migrate } = require('./db/migrate');

  // Boot order matters: data root first (the DB lives inside it), then schema. An update of
  // the panel that was cut off comes in between: it may put the older database back.
  const recoveries = ensureDataRoot();
  require('./services/selfUpdate').settleBeforeBoot();
  migrate();
  try {
    require('./storage/restoreSwap').recordRecoveries(recoveries);
  } catch (err) {
    logger.error('Recording recovered restores in the history failed.', { err: serializeError(err) });
  }
  // In the background: reading the files of a big modpack takes a while.
  require('./services/restoredContent').matchAfterRestart();

  // Fast, read-only sanity check on the one file that holds all panel state.
  // A corrupt DB won't fix itself; say so loudly so the operator reaches for a
  // panel-DB snapshot (data/backups/_panel/) before more writes pile on.
  try {
    const row = require('./db').get('PRAGMA integrity_check');
    const verdict = row ? row.integrity_check || Object.values(row)[0] : 'unknown';
    if (verdict !== 'ok') {
      logger.error('The SQLite integrity check did not pass.', { verdict });
      logger.error('Restore the newest good copy from data/backups/_panel and restart.');
    }
  } catch (err) {
    logger.error('The SQLite integrity check could not run.', { err: serializeError(err) });
  }

  if (require('./storage/dataPersistence').dataIsNotKept()) {
    logger.warn(
      'The data folder is not mapped to a folder or a named volume, so replacing this container loses every account, server, world and backup. See docs/storage.md.',
      { dataDir: config.dataDir }
    );
  }

  // Rewrite any credential still encrypted under the legacy SESSION_SECRET-derived
  // key so a later SESSION_SECRET rotation can't strand it. No-op once done.
  try {
    require('./services/secretsMigration').migrateLegacySecrets();
  } catch (err) {
    logger.error('Migrating legacy-encrypted secrets failed.', { err: serializeError(err) });
  }

  require('./services/apiKeys').importFromEnvOnce();

  // Servers from before 0.9.7 (or with hand-edited env) can still carry an
  // unpinned modpack selector, which silently auto-updates on every start
  // (#22). Pin them to what's already installed; no-op once repaired.
  try {
    require('./services/packPins').pinUnpinnedServers();
  } catch (err) {
    logger.error('The unpinned-modpack sweep failed.', { err: serializeError(err) });
  }

  // A version compatibility scan only exists inside the process that runs it,
  // so anything still marked running belongs to a previous life of the panel.
  // Marking it once here is what lets the Versions tab offer Resume instead of
  // showing a scan that will never finish (#52).
  try {
    require('./services/compat').reconcileScans();
  } catch (err) {
    logger.error('Reconciling interrupted version checks failed.', { err: serializeError(err) });
  }

  require('./blueprints')
    .seedStarters()
    .catch((err) => logger.error('Seeding starter blueprints failed.', { err: serializeError(err) }));

  const { createApp } = require('./web/app');
  const app = createApp();

  const httpServer = app.listen(config.port, config.host, () => {
    const shownHost = config.host === '0.0.0.0' || config.host === '::' ? 'localhost' : config.host;
    logger.info('The panel is listening.', {
      url: `http://${shownHost}:${config.port}`,
      dataDir: config.dataDir,
    });
    if (config.isExposedBind) {
      logger.warn(
        'The panel is bound to an address reachable beyond this machine. Only expose it behind a reverse proxy with TLS.',
        {
          host: config.host,
        }
      );
      const pin = require('./services/setupGate').ensurePin();
      if (pin) {
        logger.warn(
          'First-run setup on this exposed panel is PIN-gated. Enter this PIN on the /setup page to create the admin account. It is shown only here and disappears once the admin account exists.',
          {
            pin,
          }
        );
      }
    }
    if (config.cookieSecure === false && (config.trustProxy !== false || config.isExposedBind)) {
      logger.warn(
        'The session cookie (including the 30-day "remember me" cookie) is being sent without the Secure flag while the panel looks proxied or exposed. If you serve it over HTTPS, set COOKIE_SECURE=auto with TRUST_PROXY, or COOKIE_SECURE=true.'
      );
    }
    installRuntimeGuards();
    startBackgroundServices(httpServer);
  });

  httpServer.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      logger.fatal(
        'The configured port is already in use. Stop whatever is using it, or set PANEL_PORT in your .env to a free port.',
        {
          host: config.host,
          port: config.port,
        }
      );
    } else if (err.code === 'EACCES') {
      logger.fatal(
        'The panel is not allowed to bind that address. Ports below 1024 need elevated privileges, so pick a higher PANEL_PORT.',
        {
          host: config.host,
          port: config.port,
        }
      );
    } else {
      logger.fatal('The HTTP server hit an error.', { err: serializeError(err) });
    }
    captureError(err, { scope: 'boot' });
    bailOut(1);
  });
} catch (err) {
  logger.fatal('Startup failed.', { err: serializeError(err) });
  captureError(err, { scope: 'boot' });
  bailOut(1);
}

// The Discord bot connects on its own; without settings it does nothing. On a
// shutdown it says goodbye first, so it doesn't show as online for minutes after.
// Each signal is handled once and then sent again, so the process ends the way it
// would have without this. As process 1 that would do nothing: Linux drops a signal
// process 1 has no handler for, and the Docker image starts node without an init.
function startDiscordBot() {
  const bot = require('./integrations/discordBot');
  try {
    bot.start();
  } catch (err) {
    logger.error('Starting the Discord bot failed.', { err: serializeError(err) });
  }
  for (const signal of /** @type {const} */ (['SIGTERM', 'SIGINT'])) {
    process.once(signal, () => {
      bot
        .stop()
        .catch(() => {})
        .finally(() => {
          if (process.pid === 1) process.exit(0);
          process.kill(process.pid, signal);
        });
    });
  }
}

// Everything that runs once the panel is listening. Split out so a throw here is
// clearly a post-boot background failure, not a startup failure.
function startBackgroundServices(httpServer) {
  require('./ws').attachWebSockets(httpServer);
  require('./storage/indexer').startIndexer();
  require('./crashes').startCrashWatcher({});
  require('./services/scheduler').startScheduler();
  const dockerImport = require('./services/dockerImport');
  dockerImport
    .recoverInterrupted()
    .catch((err) => logger.error('Undoing an interrupted copy of a container failed.', { err: serializeError(err) }));
  require('./integrations/discord').startEventBridge();
  startDiscordBot();
  require('./services/selfUpdate').watch();
  require('./services/inventory').startSnapshotWatcher();
  require('./services/wizard').startOutreachWatcher();

  // Daily maintenance: prune old analytics timeline rows and closed sessions
  // according to the panel's Analytics retention settings, thin old stat
  // snapshots, and prune the chatbot's outreach log so the DB doesn't grow
  // without bound over months of uptime. Runs shortly after boot, then every 24h.
  const OUTREACH_RETENTION_DAYS = 90;
  // Event history retention: previously events pruned ONLY when an admin hit
  // POST /api/events/prune by hand, so the scheduler/watcher/lowdash writes the
  // panel generates every day piled up without bound. A year of full action
  // history is a reasonable ceiling for a control panel; a full year is past
  // the point where anyone's auditing that far back.
  const EVENT_RETENTION_DAYS = 365;
  // API-cache retention: mostly short-TTL platform responses (searches, page
  // metadata) that fall out of use but never got cleaned. 30 days bounds the
  // table; long-lived keys like the Mojang manifest keep a fresh fetched_at so
  // they always survive.
  const API_CACHE_RETENTION_DAYS = 30;
  async function runMaintenance() {
    try {
      const settingsService = require('./services/settings');
      const eventDays = settingsService.getEventRetentionDays(); // null = Forever
      const sessionDays = settingsService.getSessionRetentionDays(); // null = Forever
      const r = require('./analytics/ingest').pruneOlderThan(eventDays, sessionDays);
      const thinned = require('./analytics/stats').thinStatSnapshots(sessionDays ?? 90);
      const wizard = require('./services/wizard');
      wizard.pruneTranscripts();
      wizard.pruneOutreach(OUTREACH_RETENTION_DAYS);
      if (r.events || r.sessions || thinned) {
        logger.info('Pruned old analytics rows.', {
          events: r.events,
          sessions: r.sessions,
          snapshotsThinned: thinned,
          eventRetentionDays: eventDays,
          sessionRetentionDays: sessionDays,
        });
      }
    } catch (err) {
      logger.error('Pruning old analytics rows failed.', { err: serializeError(err) });
    }
    // Event history + API-cache retention (see the constants above).
    try {
      const eventsPruned = await require('./events').pruneEvents(EVENT_RETENTION_DAYS, { actor: 'system' });
      if (eventsPruned.removed) {
        logger.info('Pruned old event history.', {
          removedEvents: eventsPruned.removed,
          removedExcerpts: eventsPruned.excerpts,
          olderThanDays: EVENT_RETENTION_DAYS,
        });
      }
      // Skip keys that carry their own invalidation and are meant to live for
      // as long as the thing they describe: the per-server item registry is
      // fingerprint-validated against the installed jars (never TTL-refreshed),
      // so pruning it by age would force a full jar rescan every month.
      const apiCacheRemoved = require('./db').run(
        "DELETE FROM api_cache WHERE fetched_at < datetime('now', ?) AND key NOT LIKE 'item-registry:%'",
        `-${API_CACHE_RETENTION_DAYS} days`
      ).changes;
      if (apiCacheRemoved) {
        logger.info('Pruned old API cache rows.', { removed: apiCacheRemoved });
      }
    } catch (err) {
      logger.error('Pruning event history or API cache failed.', { err: serializeError(err) });
    }
    // Snapshot the panel DB itself - the server backups only cover per-server
    // world dirs, so without this the users/schedules/pins/history/2FA store has
    // no backup at all.
    try {
      const { file, blockedMs } = await require('./storage/panelSnapshots').create('nightly');
      logger.info('Snapshotted the panel database.', { blockedMs, file });
    } catch (err) {
      logger.error('The panel database backup failed.', { err: serializeError(err) });
    }
  }
  setTimeout(runMaintenance, 60_000).unref();
  setInterval(runMaintenance, 24 * 3600 * 1000).unref();

  // One-shot after boot so a freshly-updated panel repairs missing mod/datapack
  // icons and names right away instead of waiting for the nightly
  // content-meta-backfill schedule. Steady-state repair happens lazily from the
  // Mods tab render.
  setTimeout(
    () =>
      require('./services/contentIcons')
        .backfillContentMeta()
        .catch((err) => {
          logger.error('The boot-time content-metadata backfill failed. The nightly schedule will retry.', {
            err: serializeError(err, { includeStack: false }),
          });
        }),
    90_000
  ).unref();

  // Docker integration comes up in the background - the panel must stay usable
  // when the daemon is down (setup wizard handles that state).
  (async () => {
    const { checkDocker } = require('./docker/connect');
    let status = await checkDocker();
    if (!status.available) {
      logger.warn('Docker is not reachable. Server start, stop, and create stay disabled until it comes up.', {
        reason: status.error,
      });
      // Keep checking: a panel that boots before the Docker daemon (host
      // reboot, service ordering) must pick it up once it is ready, not stay
      // without the watcher, status reconcile and live data until restarted.
      while (!status.available) {
        await new Promise((resolve) => setTimeout(resolve, DOCKER_RETRY_MS).unref());
        status = await checkDocker();
      }
    }
    logger.info('Connected to Docker.', { os: status.os, version: status.version });
    const { startWatcher } = require('./docker/watcher');
    const serversService = require('./services/servers');
    await startWatcher().catch((err) =>
      logger.error('The Docker events watcher failed to start.', { err: serializeError(err) })
    );
    await serversService.refreshStatuses({ boot: true });
    // After the statuses are true again, so nothing that happened while the panel
    // was down reads as happening now, and before the servers below are started.
    require('./automations/engine').startAutomations();

    // Servers that were asleep before the panel restarted: listen for players again.
    const wake = require('./services/wake');
    await wake.resume().catch((err) => logger.error('Resuming sleeping servers failed.', { err: serializeError(err) }));
    // Periodic reconcile: without it, cached statuses drift after any missed
    // docker event and healthcheck-less servers stay 'starting' forever.
    const statusThrottle = makeFailureThrottle();
    const statusTimer = setInterval(() => {
      serversService
        .refreshStatuses()
        .then(() => wake.syncAll())
        .then(() => statusThrottle.ok(logger.info, 'The server status reconcile recovered.'))
        .catch((err) =>
          statusThrottle.fail(logger.warn, 'Reconciling server statuses failed.', { err: serializeError(err) })
        );
    }, 60_000);
    statusTimer.unref();
    require('./analytics/ingest')
      .startIngest()
      .catch((err) => logger.error('Starting analytics ingest failed.', { err: serializeError(err) }));
    require('./analytics/stats').startStatsIngest({});
    (async () => {
      const { resolveSessionUuids } = require('./analytics/identity');
      for (const s of require('./services/servers').listServers()) {
        try {
          await resolveSessionUuids(s.id);
        } catch (err) {
          logger.warn('Filling player UUIDs on existing sessions failed.', {
            serverId: s.id,
            err: serializeError(err, { includeStack: false }),
          });
        }
      }
    })();
    require('./services/liveCache').startLiveCache({});
    // Honor "start on panel boot", and recover servers that crashed while the
    // panel was down: the live docker-events watcher never saw that 'die', so
    // nothing scheduled the auto-restart for them. guardOp de-dupes a server
    // that matches both conditions.
    const { inCrashLoopBackoff } = require('./docker/watcher');
    // First the updates that were under way when the panel ended: they start their servers themselves.
    const resumed = require('./updates/resume').resumeInterrupted();
    for (const s of serversService.listServers()) {
      if (resumed.servers.has(s.id)) continue;
      // A sleeping server is left asleep: a join starts it.
      const autoStart = s.auto_start && !['running', 'starting'].includes(s.status) && !s.sleeping_since;
      const crashRecover = serversService.wantsCrashRestart(s, s.status);
      if (!autoStart && !crashRecover) continue;
      if (dockerImport.isHalfMade(s.id)) continue; // it is being rolled back
      // Crash recovery must respect the same crash-loop backoff the live watcher
      // enforces - otherwise every panel restart gives a crash-looping server
      // one more free attempt.
      if (crashRecover && !autoStart && inCrashLoopBackoff(s.id)) {
        logger.warn('Did not auto-restart a server on boot because it is in crash-loop backoff.', { serverId: s.id });
        continue;
      }
      serversService
        .startServer(s.id, { actor: 'system' })
        .catch((err) =>
          logger.error('Auto-starting a server on boot failed.', { serverId: s.id, err: serializeError(err) })
        );
    }
  })().catch((err) => logger.error('Background Docker initialisation failed.', { err: serializeError(err) }));
}
