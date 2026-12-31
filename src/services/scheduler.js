'use strict';

// Cron scheduler (croner): per-server tasks (restart/backup/rcon/stop/start)
// and global maintenance (update check, storage rescan, tmp cleanup, backup
// pruning). Every firing is a history event; next-run times come from croner.

const path = require('node:path');
const httpError = require('../utils/httpError');
const { Cron } = require('croner');
const { nanoid } = require('nanoid');
const db = require('../db');
const { recordEvent, lifecycleActionSince } = require('../events');
const { getTimezone } = require('./settings');
const tasks = require('./tasks');
const logger = require('../logger')(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');

const jobs = new Map(); // schedule id -> Cron

// `capability` is the per-server permission a server-scoped task needs
// (services/permissions.js); panel-global tasks follow the global role.
const TASK_TYPES = {
  restart: { label: 'Restart Server', serverScoped: true, capability: 'power' },
  backup: { label: 'Backup', serverScoped: true, capability: 'backups' },
  stop: { label: 'Stop Server', serverScoped: true, capability: 'power' },
  start: { label: 'Start Server', serverScoped: true, capability: 'power' },
  rcon: { label: 'Run Command', serverScoped: true, capability: 'console' },
  // Fleet tasks: act on every server, so they are admin-only (a per-server
  // grant cannot cover "all"). Each server is handled on its own - one failure
  // does not stop the rest - and any failure fails the run at the end.
  'backup-all': { label: 'Back Up All Servers', serverScoped: false, adminOnly: true },
  'restart-all': { label: 'Restart All Running Servers', serverScoped: false, adminOnly: true },
  // The panel's own upkeep (`own`): there from the first boot, see seedGlobalDefaults.
  'update-check': { label: 'Update Check', serverScoped: false, own: true },
  'storage-scan': { label: 'Storage Re-Scan', serverScoped: false, own: true },
  'tmp-clean': { label: 'Clear Temporary Files', serverScoped: false, own: true },
  'ban-expiry-sweep': { label: 'Ban Expiry Sweep', serverScoped: false, own: true },
  'content-meta-backfill': { label: 'Content Metadata Backfill', serverScoped: false, own: true },
};

// A scheduled backup or start refused only because another action holds its
// server (a restore, a backup cleanup, a port change) tries again every minute
// until that action is done, for up to 30 minutes, instead of losing this run.
// Both are safe to repeat. Restart and stop are not retried: a restart that
// collided with someone's restart has in effect happened and repeating it would
// kick players twice, and a stop or restart that met a backup or restore should
// not land unannounced minutes later. They run again at their next time.
// Before each retry the schedule must still exist and be on.
// Any other failure fails at once, as before.
const RETRY_WHEN_BUSY = new Set(['backup', 'start']);
// Schedules whose last firing is still waiting to retry. A new firing of the
// same schedule (or one re-armed meanwhile, e.g. after a time zone change) is
// skipped, so one schedule never runs twice in parallel.
/** @type {Set<string>} */
const waitingToRetry = new Set();
const BUSY_RETRY_MS = 60_000;
const BUSY_MAX_WAIT_MS = 30 * 60_000;

/**
 * @param {{ id: string, task_type: string, server_id?: string | null, payload_json?: string }} job a schedules row
 * @param {{ retryMs?: number, maxWaitMs?: number }} [opts]
 * @param {any} [task] the tray task this run reports to, if it is shown there
 */
async function runTaskWithRetry(job, { retryMs = BUSY_RETRY_MS, maxWaitMs = BUSY_MAX_WAIT_MS } = {}, task = null) {
  const firedAt = Date.now();
  const giveUpAt = firedAt + maxWaitMs;
  let current = job; // re-read before each retry: the schedule may have been edited
  let marked = false; // only the run that marked the schedule as waiting clears it
  try {
    return await retryLoop();
  } finally {
    if (marked) waitingToRetry.delete(job.id);
  }
  async function retryLoop() {
    for (let attempt = 0; ; attempt++) {
      try {
        return await runTask(current, task);
      } catch (err) {
        const busy = err && err.code === 'BUSY';
        if (!busy || !RETRY_WHEN_BUSY.has(current.task_type) || Date.now() + retryMs > giveUpAt) throw err;
        if (attempt === 0) {
          logger.info('A scheduled task found its server busy and will retry.', {
            scheduleId: job.id,
            taskType: job.task_type,
            serverId: job.server_id || undefined,
          });
        }
        waitingToRetry.add(job.id);
        marked = true;
        if (task) task.step('Waiting for the server to finish another action…');
        await new Promise((resolve) => setTimeout(resolve, retryMs).unref());
        const still = db.get('SELECT * FROM schedules WHERE id = ?', job.id);
        if (!still || !still.enabled) return; // turned off or deleted while waiting
        current = still;
        // A start that waited must not undo what a person did meanwhile (a Stop
        // pressed while the backup that blocked it was running, say).
        if (current.task_type === 'start' && current.server_id && lifecycleActionSince(current.server_id, firedAt)) {
          logger.debug('Dropped a scheduled start because the server was stopped or started meanwhile.', {
            scheduleId: job.id,
            serverId: current.server_id,
          });
          return;
        }
      }
    }
  }
}

/**
 * One firing of a schedule: record it, run it (with busy retries), record a failure.
 * @param {{ id: string, task_type: string, server_id?: string | null, payload_json?: string }} job a schedules row
 * @param {{ retryMs?: number, maxWaitMs?: number }} [retry] for tests
 */
async function fireJob(job, retry) {
  if (waitingToRetry.has(job.id)) {
    logger.debug('Skipped a scheduled task because its previous run is still waiting to retry.', {
      scheduleId: job.id,
    });
    return;
  }
  db.run("UPDATE schedules SET last_run_at = datetime('now') WHERE id = ?", job.id);
  recordEvent({
    serverId: job.server_id || null,
    actor: 'scheduler',
    type: 'schedule-fired',
    summary: `Scheduled task fired: ${TASK_TYPES[job.task_type]?.label || job.task_type}.`,
  });
  logger.info('A scheduled task fired.', {
    scheduleId: job.id,
    taskType: job.task_type,
    serverId: job.server_id || undefined,
  });
  try {
    await runTracked(job, retry);
  } catch (err) {
    recordEvent({
      serverId: job.server_id || null,
      actor: 'scheduler',
      type: 'schedule-failed',
      summary: `Scheduled ${job.task_type} failed: ${String(err.message || 'unknown error').replace(/[.!?]+$/, '')}.`,
    });
    logger.error('A scheduled task failed.', {
      scheduleId: job.id,
      taskType: job.task_type,
      serverId: job.server_id || undefined,
      err: serializeError(err),
    });
  }
}

// Servers a fleet restart acts on. Mid-boot servers (starting, stalled) are left
// alone: restarting one only restarts the boot it is already in.
const FLEET_RESTART_STATUSES = new Set(['running', 'unhealthy']);

/**
 * Run `fn` for each server in turn (backups and restarts are heavy, so never in
 * parallel). One failure doesn't stop the rest: it goes into that server's own
 * history, and the run fails at the end with a count. Everyone signed in can see
 * a panel-wide task and its history line, so neither names a server.
 * @param {{ doing: string, noun: string }} words e.g. "Backing up", "backup"
 * @param {Array<{id: string, display_name: string}>} list
 * @param {(server: any) => Promise<void>} fn
 * @param {{ step: (label: string) => void } | null} task
 */
async function forEachServer({ doing, noun }, list, fn, task) {
  let failed = 0;
  for (const [i, server] of list.entries()) {
    if (task) task.step(`${doing} server ${i + 1} of ${list.length}…`);
    try {
      await fn(server);
    } catch (err) {
      failed += 1;
      recordEvent({
        serverId: server.id,
        actor: 'scheduler',
        type: 'schedule-failed',
        summary: `Scheduled ${noun} failed: ${String(err.message).replace(/\.$/, '')}.`,
      });
      logger.warn('A fleet task failed for one server.', {
        serverId: server.id,
        task: noun,
        err: serializeError(err, { includeStack: false }),
      });
    }
  }
  if (failed) throw new Error(`the ${noun} failed on ${failed} of ${list.length} servers`);
}

/** Back up one server on a schedule, or say in its history why there was no need to. */
async function scheduledBackup(serverId, { actor, task, shrink }) {
  const backups = require('./backups');
  if (await backups.isScheduledBackupRedundant(serverId)) {
    recordEvent({
      serverId,
      actor,
      type: 'backup-skipped',
      summary: 'Scheduled backup skipped because the server is stopped and nothing changed since its last backup.',
    });
    logger.info('Skipped a scheduled backup because the server is stopped and already backed up.', { serverId });
    return;
  }
  // shrinkAfter is opt-in per schedule: it trims rarely-visited chunks after the
  // archive is written, and only when the server is stopped (see createBackupImpl).
  const backup = await backups.createBackup(serverId, { reason: 'scheduled', actor, task, shrinkAfter: shrink });
  // Read the fresh archive back end to end. A damaged one throws, so the run is
  // marked failed and the operator hears about it now, not at restore time.
  await backups.verifyBackup(backup.id, { actor, task });
}

async function backupAllServers({ actor, task, shrink = false }) {
  await forEachServer(
    { doing: 'Backing up', noun: 'backup' },
    require('./servers').listServers(),
    // Its own steps name files, so only the count above is shown.
    (server) => scheduledBackup(server.id, { actor, task: null, shrink }),
    task
  );
}

async function restartRunningServers({ actor, task }) {
  const servers = require('./servers');
  await forEachServer(
    { doing: 'Restarting', noun: 'restart' },
    servers.listServers().filter((s) => FLEET_RESTART_STATUSES.has(s.status)),
    (server) => servers.restartServer(server.id, { actor }),
    task
  );
}

async function runTask(schedule, task = null) {
  const payload = JSON.parse(schedule.payload_json || '{}');
  const actor = 'scheduler';
  const servers = require('./servers');
  // A restart or a command is for a server that is up. Waking an empty one for it
  // would undo what it went to sleep for.
  if (['restart', 'rcon'].includes(schedule.task_type) && require('./wake').isAsleep(schedule.server_id)) {
    recordEvent({
      serverId: schedule.server_id,
      actor,
      type: 'schedule-skipped',
      summary: `Scheduled ${schedule.task_type === 'rcon' ? 'command' : 'restart'} skipped because the server is asleep.`,
    });
    return;
  }
  switch (schedule.task_type) {
    case 'restart':
      await servers.restartServer(schedule.server_id, { actor });
      break;
    case 'stop':
      await servers.stopServer(schedule.server_id, { actor });
      break;
    case 'start':
      await servers.startServer(schedule.server_id, { actor });
      break;
    case 'backup':
      await scheduledBackup(schedule.server_id, { actor, task, shrink: Boolean(payload.shrink) });
      break;
    case 'backup-all':
      await backupAllServers({ actor, task, shrink: Boolean(payload.shrink) });
      break;
    case 'restart-all':
      await restartRunningServers({ actor, task });
      break;
    case 'rcon': {
      const { execCapture } = require('../docker/containers');
      // '--' stops rcon-cli parsing command words that start with '-' as flags.
      // Trim and drop a leading slash like the console does: " say hi" used to
      // send an empty first word, and "/say hi" an unknown "/say" command.
      const words = (
        String(payload.command || '')
          .trim()
          .replace(/^\//, '') || 'list'
      ).split(/\s+/);
      const out = await execCapture(schedule.server_id, ['rcon-cli', '--', ...words]);
      recordEvent({
        serverId: schedule.server_id,
        actor,
        type: 'rcon',
        summary: `Scheduled RCON: ${payload.command}.`,
        details: { output: out.slice(0, 1000) },
      });
      break;
    }
    case 'update-check':
      if (task) task.step('Checking for updates…');
      await require('../updates/checker').checkAll({ actor });
      if (task) task.step('Applying automatic updates…');
      // Only the scheduled daily check triggers auto-updates - the manual
      // "check now" buttons never apply anything (#24; the settings-page
      // policy label promises exactly this).
      await require('../updates/upgrade').runAutoUpgrades({ actor });
      // Mods after the pack, so they are judged against what the pack just became.
      await require('../updates/contentUpgrade').runAutoContentUpdates({ actor });
      break;
    case 'storage-scan':
      if (task) task.step('Scanning storage…');
      await require('../storage/indexer').scan();
      await require('../storage/indexer').enforceStrictQuotas();
      break;
    case 'tmp-clean':
      // Scheduled path only clears entries older than 24h so in-flight
      // downloads/uploads survive the 04:30 sweep (boot still wipes fully).
      require('../storage/dataRoot').cleanTmp({ olderThanMs: 24 * 60 * 60 * 1000 });
      require('./auth').pruneExpiredSessions();
      break;
    case 'ban-expiry-sweep':
      await require('./players').sweepExpiredBans();
      break;
    case 'content-meta-backfill':
      await require('./contentIcons').backfillContentMeta();
      break;
    default:
      throw new Error(`Unknown task type ${schedule.task_type}`);
  }
}

// Scheduled jobs a person would wonder about show in the top-bar task tray. The
// once-a-minute housekeeping jobs (temp files, ban sweep, metadata backfill,
// rcon) stay out of it so the tray does not flicker all day.
const TRAY_VERBS = { restart: 'Restarting', stop: 'Stopping', start: 'Starting', backup: 'Backing up' };
const TRAY_TITLES = {
  'update-check': 'Checking for updates…',
  'storage-scan': 'Scanning storage…',
  'backup-all': 'Backing up all servers (scheduled)…',
  'restart-all': 'Restarting all running servers (scheduled)…',
};

/**
 * @param {{ id: string, task_type: string, server_id?: string | null, payload_json?: string }} job a schedules row
 * @param {{ retryMs?: number, maxWaitMs?: number }} [retry]
 */
function runTracked(job, retry) {
  const server = job.server_id ? db.get('SELECT display_name FROM servers WHERE id = ?', job.server_id) : null;
  const verb = TRAY_VERBS[job.task_type];
  const title = verb && server ? `${verb} ${server.display_name} (scheduled)…` : TRAY_TITLES[job.task_type];
  if (!title) return runTaskWithRetry(job, retry);
  // One tray entry covers every busy retry, so waiting does not flash a failure.
  return tasks.track(title, { serverId: job.server_id || null, actor: 'scheduler' }, (task) =>
    runTaskWithRetry(job, retry, task)
  );
}

function schedule(job) {
  stopJob(job.id);
  if (!job.enabled) return;
  try {
    // protect: true - a still-running invocation blocks the next firing
    // instead of overlapping it (e.g. hour-long backups on a 5-min cron).
    // timezone: without it croner evaluates the expression in the SYSTEM
    // timezone (UTC in most containers), not the operator's configured one -
    // "0 3 * * *" would then fire at 3am UTC, not 3am in Settings.
    const cron = new Cron(job.cron, { catch: true, protect: true, timezone: getTimezone() }, () => fireJob(job));
    jobs.set(job.id, cron);
  } catch (err) {
    logger.error('A schedule has an invalid cron expression and was not armed.', {
      scheduleId: job.id,
      cron: job.cron,
      err: serializeError(err, { includeStack: false }),
    });
  }
}

function stopJob(id) {
  const existing = jobs.get(id);
  if (existing) {
    existing.stop();
    jobs.delete(id);
  }
}

/** Re-arm every schedule against the CURRENT timezone - call after it changes
 *  in Settings, or already-running jobs keep firing on the old one until the
 *  panel restarts. */
function rearmAll() {
  for (const job of db.all('SELECT * FROM schedules')) schedule(job);
}

function startScheduler() {
  seedGlobalDefaults();
  for (const job of db.all('SELECT * FROM schedules')) schedule(job);
  logger.info('Armed the scheduler.', { jobs: jobs.size });
}

/** Global maintenance tasks exist from first boot; user can disable/edit. */
function seedGlobalDefaults() {
  const defaults = [
    { task_type: 'update-check', cron: '0 3 * * *' },
    { task_type: 'storage-scan', cron: '0 */6 * * *' },
    { task_type: 'tmp-clean', cron: '30 4 * * *' },
    { task_type: 'ban-expiry-sweep', cron: '*/15 * * * *' },
    { task_type: 'content-meta-backfill', cron: '20 3 * * *' },
  ];
  for (const d of defaults) {
    const exists = db.get('SELECT 1 AS x FROM schedules WHERE task_type = ? AND server_id IS NULL', d.task_type);
    if (!exists) {
      db.run(
        'INSERT INTO schedules (id, server_id, task_type, cron, payload_json, enabled) VALUES (?, NULL, ?, ?, ?, 1)',
        `sch_${nanoid(8)}`,
        d.task_type,
        d.cron,
        '{}'
      );
    }
  }
}

function checkSchedule(taskType, cron) {
  if (!TASK_TYPES[taskType]) throw httpError(400, `Unknown task type ${taskType}`);
  try {
    new Cron(cron, { timezone: getTimezone() }); // validates; throws on a bad expression
  } catch {
    // croner's error is a plain Error, which the JSON error handler would
    // report as a generic 500 - this is user input, so say what is wrong.
    throw httpError(
      400,
      `"${cron}" is not a valid schedule. Use five cron fields such as "0 4 * * *" (minute hour day month weekday).`
    );
  }
}

function createSchedule({ serverId = null, taskType, cron, payload = {}, enabled = true }, { actor = 'system' } = {}) {
  checkSchedule(taskType, cron);
  const id = `sch_${nanoid(8)}`;
  db.run(
    'INSERT INTO schedules (id, server_id, task_type, cron, payload_json, enabled) VALUES (?, ?, ?, ?, ?, ?)',
    id,
    serverId,
    taskType,
    cron,
    JSON.stringify(payload),
    enabled ? 1 : 0
  );
  const job = db.get('SELECT * FROM schedules WHERE id = ?', id);
  schedule(job);
  recordEvent({
    serverId,
    actor,
    type: 'schedule-created',
    summary: `Schedule created: ${TASK_TYPES[taskType].label} (${cron}).`,
  });
  return listSchedules().find((s) => s.id === id);
}

/** Change what a schedule does and when. Its id, last run, and history stay; `enabled` too unless it is given. */
function updateSchedule(id, { serverId = null, taskType, cron, payload = {}, enabled }, { actor = 'system' } = {}) {
  checkSchedule(taskType, cron);
  const { changes } = db.run(
    `UPDATE schedules SET server_id = ?, task_type = ?, cron = ?, payload_json = ?, enabled = COALESCE(?, enabled)
      WHERE id = ?`,
    serverId,
    taskType,
    cron,
    JSON.stringify(payload),
    enabled === undefined ? null : Number(enabled),
    id
  );
  if (!changes) throw httpError(404, 'This schedule no longer exists. Refresh the page.');
  schedule(db.get('SELECT * FROM schedules WHERE id = ?', id));
  recordEvent({
    serverId,
    actor,
    type: 'schedule-updated',
    summary: `Schedule changed: ${TASK_TYPES[taskType].label} (${cron}).`,
  });
  return listSchedules().find((s) => s.id === id);
}

function setEnabled(id, enabled, { actor = 'system' } = {}) {
  db.run('UPDATE schedules SET enabled = ? WHERE id = ?', enabled ? 1 : 0, id);
  const job = db.get('SELECT * FROM schedules WHERE id = ?', id);
  if (job) schedule(job);
  recordEvent({
    serverId: job?.server_id || null,
    actor,
    type: 'schedule-toggled',
    summary: `Schedule ${enabled ? 'enabled' : 'disabled'}: ${job?.task_type}.`,
  });
}

function deleteSchedule(id, { actor = 'system' } = {}) {
  const job = db.get('SELECT * FROM schedules WHERE id = ?', id);
  stopJob(id);
  db.run('DELETE FROM schedules WHERE id = ?', id);
  if (job)
    recordEvent({
      serverId: job.server_id,
      actor,
      type: 'schedule-deleted',
      summary: `Schedule deleted: ${job.task_type}.`,
    });
}

function listSchedules() {
  const rows = db.all('SELECT * FROM schedules ORDER BY server_id IS NULL, server_id, task_type');
  const serverIds = [...new Set(rows.map((s) => s.server_id).filter(Boolean))];
  const serverNames = new Map();
  if (serverIds.length) {
    for (const r of db.all(
      'SELECT id, display_name FROM servers WHERE id IN (SELECT value FROM json_each(?))',
      JSON.stringify(serverIds)
    ))
      serverNames.set(r.id, r.display_name);
  }
  return rows.map((s) => {
    let next = null;
    let nextMs = null;
    try {
      const nextRun = new Cron(s.cron, { timezone: getTimezone() }).nextRun();
      if (nextRun) {
        next = nextRun.toISOString().replace('T', ' ').slice(0, 16);
        nextMs = nextRun.getTime();
      }
    } catch {
      /* invalid cron stays null */
    }
    // last_run_at is SQLite datetime('now') - UTC without a zone marker.
    const lastRunMs = s.last_run_at ? Date.parse(s.last_run_at.replace(' ', 'T') + 'Z') : null;
    const server = s.server_id ? (serverNames.get(s.server_id) ?? null) : null;
    return {
      id: s.id,
      serverId: s.server_id,
      // serverNames maps id -> display name. A schedule whose server row is gone
      // shows its id, not "Whole Panel", so it is not mistaken for a panel-wide one.
      server: s.server_id ? (server ?? s.server_id) : 'Whole Panel',
      task: TASK_TYPES[s.task_type]?.label || s.task_type,
      taskType: s.task_type,
      cron: s.cron,
      payload: JSON.parse(s.payload_json || '{}'),
      enabled: Boolean(s.enabled),
      lastRun: s.last_run_at,
      lastRunMs: Number.isFinite(lastRunMs) ? lastRunMs : null,
      next,
      nextMs,
    };
  });
}

/**
 * When the next scheduled backup of each server runs: its own schedules, and the one for all servers.
 * @param {string[]} serverIds
 * @returns {Map<string, number>} server ID -> epoch ms; a server without one is missing
 */
function nextBackups(serverIds) {
  const out = new Map();
  const rows = db.all(
    "SELECT server_id, cron FROM schedules WHERE enabled = 1 AND task_type IN ('backup', 'backup-all')"
  );
  for (const { server_id: serverId, cron } of rows) {
    let at;
    try {
      at = new Cron(cron, { timezone: getTimezone() }).nextRun()?.getTime();
    } catch {
      /* a broken expression never runs */
    }
    if (!at) continue;
    for (const id of serverId ? [serverId] : serverIds) out.set(id, Math.min(at, out.get(id) ?? at));
  }
  return out;
}

module.exports = {
  startScheduler,
  nextBackups,
  createSchedule,
  updateSchedule,
  setEnabled,
  deleteSchedule,
  listSchedules,
  rearmAll,
  runTaskWithRetry,
  fireJob,
  runTask,
  TASK_TYPES,
};
