// @ts-nocheck - rides the pack orchestrator and the mod services, which aren't under checkJs yet.
'use strict';

// Automatic updates of the mods and plugins a server's owner added, for servers
// whose mod policy is 'auto' (#160). It runs right after the daily update check
// and the automatic pack updates, one server at a time, and works like a pack
// update: download → backup → stop → swap → start → wait until the server is up.
//
//  - All updates of a server go in together: one backup, one restart. When that
//    fails, which one broke it is not known, so each gets its own try on a later
//    night, one a night. A build that failed on its own is not tried again; the
//    owner can still install it, and a newer build starts afresh. A plugin that
//    failed says so in the log while the server runs on: only that one goes back.
//  - Going back means the old files of the swapped mods. The world is only restored
//    when the server had opened it with a new build and then went down, since a mod
//    may have changed it by then; the history says so, because it undoes what was
//    played since the backup.
//  - Somebody who stops or restarts the server meanwhile has the last word: it is
//    left as they want it, and nothing is put back or blamed.
//  - Time running out is no failure while the server is still alive. When the old
//    files don't come up either, a person has to look before anything else goes in.
//  - Only a server that is up or asleep is touched. One that is off stays off, and one
//    that is already in trouble can't tell a bad update from its old problem.
//  - A sleeping server is started with the new files like any other, and falls asleep
//    again by itself. No join starts it from the backup on, and when nothing was
//    changed after all, it sleeps on.
//  - Never across Minecraft versions: contentTargets.js only picks builds listed
//    for the server's exact version, and a server that follows the newest
//    Minecraft is left alone, since any restart can move it.
//  - Datapacks and resource packs are left to people: a broken one doesn't stop
//    a server from starting, so nothing here would notice.
//  - Every step is written down first (runningUpdates.js), so a panel that was
//    restarted in the middle finishes it at boot.

const path = require('node:path');
const fs = require('node:fs');
const db = require('../db');
const httpError = require('../utils/httpError');
const { recordEvent, lastEventId, lifecycleActionAfter } = require('../events');
const { dataPath } = require('../storage/pathGuard');
const indexer = require('../storage/indexer');
const serversService = require('../services/servers');
const modsService = require('../services/mods');
const library = require('../services/library');
const backupsService = require('../services/backups');
const { retryWhileBusy, holdServer } = require('../services/opLock');
const wake = require('../services/wake');
const { fetchLogs } = require('../docker/logs');
const { inspectStatus } = require('../docker/containers');
const { parseVersion } = require('../services/javaMatrix');
const { modPolicyOf } = require('./policies');
const { targetFor, missingFinder } = require('./contentTargets');
const { asOnlyUpdate } = require('./upgrade');
const { watchBoot, bootLog, openedWorld, startUnlessTaken } = require('./bootWatch');
const runningUpdates = require('./runningUpdates');
const { parseJarMeta } = require('../services/modIdentify');
const logger = require('../logger')(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');

const NAMES_IN_SUMMARY = 6;
const brief = (err) => serializeError(err, { includeStack: false });

/** The mods an automatic update may look at: ours, on, not pinned, with a registry to ask. */
function candidates(serverId) {
  return db.all(
    `SELECT sc.*, uc.latest_name FROM server_content sc
       JOIN library_files lf ON lf.id = sc.library_id AND lf.project_id IS NOT NULL
       JOIN update_checks uc ON uc.subject_type = 'content' AND uc.subject_id = sc.id AND uc.latest_name IS NOT NULL
      WHERE sc.server_id = ? AND sc.managed_by = 'overlay' AND sc.kind IN ('mod', 'plugin')
        AND sc.enabled = 1 AND sc.update_pinned = 0 AND uc.latest_name != COALESCE(sc.version, '')
        AND (sc.ignored_update_version IS NULL OR sc.ignored_update_version != uc.latest_name)
      ORDER BY sc.name COLLATE NOCASE`,
    serverId
  );
}

function setNote(rowId, state, version = null, detail = null) {
  db.run(
    'UPDATE server_content SET auto_state = ?, auto_version = ?, auto_detail = ? WHERE id = ?',
    state,
    version,
    detail,
    rowId
  );
}

/**
 * What would go in tonight: `[{ row, target }]`. Leaves a note on every mod whose
 * update has to wait, for the Mods tab.
 */
async function planFor(server) {
  const loader = modsService.loaderOf(server);
  const missingOf = missingFinder(server.id);
  const fresh = [];
  const oneByOne = [];
  for (const row of candidates(server.id)) {
    if (row.kind === 'mod' && !loader) continue; // no telling which builds would run
    const file = dataPath('servers', server.id, modsService.contentDir(server, row.kind), row.filename);
    if (!fs.existsSync(file)) continue; // removed or turned off behind the panel's back
    const lib = db.get('SELECT * FROM library_files WHERE id = ?', row.library_id);
    let target;
    try {
      target = await targetFor(row, lib, { mcVersion: server.mc_version, loader, type: server.type }, missingOf);
    } catch (err) {
      logger.debug('An automatic mod update could not be judged; it waits for the next check.', {
        serverId: server.id,
        contentId: row.id,
        err: brief(err),
      });
      continue;
    }
    if (target.state === 'none' || target.name === row.ignored_update_version) continue;
    const triedBefore = row.auto_version === target.name && String(row.auto_state).startsWith('put-back');
    if (target.state !== 'ready') {
      if (!triedBefore) setNote(row.id, target.state, target.name, target.detail || null);
    } else if (!triedBefore) fresh.push({ row, target, lib });
    else if (row.auto_state === 'put-back-together') oneByOne.push({ row, target, lib });
  }
  return fresh.length ? fresh : oneByOne.slice(0, 1);
}

/** Fetch every build before anything is stopped. One that can't be had just stays out. */
async function download(server, plan, actor) {
  const ready = [];
  for (const item of plan) {
    try {
      const ref = modsService.buildRef(item.lib, item.target.id);
      const found = await modsService.resolveDownload(server.id, ref, { kind: item.row.kind });
      const build = await library.downloadToLibrary(found.downloadUrl, found.meta, { actor, serverId: server.id });
      ready.push({ ...item, build });
    } catch (err) {
      logger.warn('A mod build for an automatic update could not be downloaded.', {
        serverId: server.id,
        contentId: item.row.id,
        err: brief(err),
      });
    }
  }
  if (ready.length) {
    indexer.assertUnderQuota(
      server,
      ready.reduce((sum, i) => sum + (i.build.size_bytes || 0), 0)
    );
  }
  return ready;
}

/** "Jade 19.3.1 → 19.3.2, Waystones 21.8.3 → 21.8.5 and 3 more" */
function listed(batch) {
  const all = batch.map((i) => `${i.row.name} ${i.row.version || '?'} → ${i.target.name}`);
  const rest = all.length - NAMES_IN_SUMMARY;
  return all.slice(0, NAMES_IN_SUMMARY).join(', ') + (rest > 0 ? ` and ${rest} more` : '');
}

const changesOf = (batch) =>
  batch.map((i) => ({ name: i.row.name, from: i.row.version, to: i.target.name, contentId: i.row.id }));

/** What is left of a batch once everything somebody changed meanwhile is out of it. */
function stillWanted(server, batch) {
  if (modPolicyOf(serversService.getServer(server.id)) !== 'auto') return [];
  return batch.filter(({ row, target }) => {
    const now = db.get('SELECT * FROM server_content WHERE id = ?', row.id);
    return (
      now &&
      now.library_id === row.library_id &&
      now.filename === row.filename &&
      now.enabled === 1 &&
      now.update_pinned === 0 &&
      now.ignored_update_version !== target.name &&
      fs.existsSync(dataPath('servers', server.id, modsService.contentDir(server, row.kind), row.filename))
    );
  });
}

// ---- One update, step by step ---------------------------------------------------

/**
 * @typedef {object} Run
 * @property {any} server
 * @property {{ row: any, target: { id: string, name: string }, build: any }[]} batch
 * @property {string} backupId
 * @property {string} actor
 * @property {(name: string) => void} step
 * @property {boolean} [resumed]  finished after a restart of the panel
 */

/** Write down where a run is, with all it takes to undo it. */
function remember(run, step, more = {}) {
  runningUpdates.save(run.server.id, 'mods', step, {
    backupId: run.backupId,
    data: { items: run.batch.map(({ row, target, build }) => ({ row, target, buildId: build.id })), ...more },
  });
}

/** Big packs take their time to boot, whoever added the mod. */
const timeoutOf = (server) => (modsService.isPackServer(server) ? 20 : 10) * 60 * 1000;

function tell(run, type, summary, extra = {}) {
  recordEvent({
    serverId: run.server.id,
    actor: run.actor,
    type,
    summary: run.resumed ? `${summary} The panel was restarted in the middle of this.` : summary,
    details: { backupId: run.backupId, mods: changesOf(run.batch), automatic: true },
    ...extra,
  });
}

const TAKEN =
  'Somebody stopped or restarted the server before it was up, so the panel left it as it is and does not know yet whether it starts';

/**
 * Put the old files of these mods back, and point their rows at them again. A mod
 * somebody has removed or changed since is theirs and stays out of it.
 */
async function putFilesBack(server, items) {
  for (const { row, build } of items) {
    const dirRel = modsService.contentDir(server, row.kind);
    const file = (name) => dataPath('servers', server.id, dirRel, name);
    const now = db.get('SELECT * FROM server_content WHERE id = ?', row.id);
    if (now && ![row.library_id, build.id].includes(now.library_id)) continue;
    if (!now || build.filename !== row.filename) {
      await fs.promises.rm(file(build.filename), { force: true });
      await fs.promises.rm(file(`${build.filename}.disabled`), { force: true });
    }
    if (!now) {
      await fs.promises.rm(file(row.filename), { force: true }); // a restored backup brought it back
      continue;
    }
    await library.installToServer(row.library_id, server.id, dirRel, { filename: row.filename });
    if (!now.enabled) await fs.promises.rename(file(row.filename), file(`${row.filename}.disabled`));
    db.run(
      `UPDATE server_content SET library_id = ?, filename = ?, version = ?, icon_url = ?,
         previous_library_id = ?, previous_version = ?, previous_at = ?,
         auto_state = ?, auto_version = ?, auto_detail = ? WHERE id = ?`,
      row.library_id,
      row.filename,
      row.version,
      row.icon_url,
      row.previous_library_id,
      row.previous_version,
      row.previous_at,
      row.auto_state,
      row.auto_version,
      row.auto_detail,
      row.id
    );
  }
}

const MAX_LOG_LINES = 20_000;
/**
 * The plugin a log line reports as broken, as Spigot and Paper word it: "Could not load
 * 'plugins/x.jar' in 'plugins'", "Could not load plugin 'x.jar' in folder 'plugins'",
 * "Error occurred while enabling X v1.1 (Is it up to date?)". '?' when it names none,
 * null for any other line.
 */
function brokenPlugin(line) {
  const file = /Could not load (?:plugin )?'([^']+)'/.exec(line);
  if (file) return file[1].split(/[\\/]/).pop().toLowerCase();
  const name = /Error occurred while enabling (.+?)(?: v\S+)? \(Is it up to date/.exec(line);
  if (name) return name[1].toLowerCase();
  return line.includes('Error loading plugin: ') ? '?' : null;
}

/** The names a server's log can use for a plugin. */
async function namesOf({ row, build }) {
  const inside = await fs.promises
    .readFile(dataPath(build.rel_path))
    .then(parseJarMeta)
    .catch(() => null);
  return [build.filename, row.filename, row.name, inside && inside.name].filter(Boolean).map((n) => n.toLowerCase());
}

/**
 * A server starts without a plugin that is broken, so its log has to be read.
 * @returns {Promise<{ broken: Run['batch'], unsure: string | null }>} unsure: why the log settles nothing, for the history
 */
async function pluginErrors(serverId, batch, startedAt) {
  const plugins = batch.filter((i) => i.row.kind === 'plugin');
  if (!plugins.length) return { broken: [], unsure: null };
  const lines = (await bootLog(serverId, startedAt, MAX_LOG_LINES)).split(/\r?\n/);
  if (!lines.some((l) => l.includes('Done ('))) {
    return { broken: [], unsure: "The panel could not read the server's log, so check that the plugins work." };
  }
  const reported = new Set(lines.map(brokenPlugin).filter(Boolean));
  const broken = [];
  for (const item of plugins) {
    const names = (await namesOf(item)).filter((n) => reported.has(n));
    if (names.length) broken.push(item);
    names.forEach((n) => reported.delete(n));
  }
  return {
    broken,
    unsure: reported.size
      ? 'The log also has errors from other plugins. The panel could not tell whether they have to do with this, so check that everything works.'
      : null,
  };
}

/** Which note a build gets that was put back. Every one of them keeps it from going in again by itself. */
const noteBack = (items, state, detail = null) => {
  for (const { row, target } of items) setNote(row.id, state, target.name, detail);
};

/** Nothing goes in by itself on this server any more until a person has started, stopped or restarted it. */
function waitForPerson(run, items) {
  noteBack(items, 'put-back-unsure');
  remember(run, runningUpdates.NEEDS_PERSON);
}

/**
 * The server has been started with the new builds: see what becomes of it.
 * @param {Run} run
 * @param {{ outcome: string, startedAt: string | null }} boot
 */
async function settle(run, { outcome, startedAt }) {
  const { server, batch } = run;
  const excerpt = (await fetchLogs(server.id, { tail: 200 }).catch(() => '')) || null;
  if (outcome === 'down') {
    // After a restart of the panel there is no telling how long people have played since.
    const restoreWorld = !run.resumed && (await openedWorld(server.id, startedAt));
    tell(
      run,
      'update-failed',
      `The server did not start after an automatic update: ${listed(batch)}. Putting the old files back.`,
      { logExcerpt: excerpt }
    );
    return undo(run, batch, { restoreWorld, why: 'down' });
  }

  const { broken, unsure } =
    outcome === 'up' ? await pluginErrors(server.id, batch, startedAt) : { broken: [], unsure: null };
  if (broken.length) {
    tell(
      run,
      'update-failed',
      `The server started after an automatic update, but reports an error for ${listed(broken)}. Putting ${broken.length === 1 ? 'its old file' : 'their old files'} back.`,
      { logExcerpt: excerpt }
    );
    return undo(run, broken, { why: 'plugin' });
  }
  const more = outcome === 'taken' ? `${TAKEN}.` : unsure;
  tell(run, 'update-applied', `Updated automatically: ${listed(batch)}.${more ? ` ${more}` : ''}`, {
    logExcerpt: excerpt,
  });
  if (outcome === 'waiting') {
    tell(
      run,
      'auto-update-failed',
      `The server is still not up ${timeoutOf(server) / 60_000} minutes after an automatic update, but it has not stopped either, so nothing was put back. Look at its console. The backup from before the update is on the Backups tab.`
    );
  }
  logger.info('Finished an automatic mod update.', { serverId: server.id, count: batch.length, outcome });
  runningUpdates.clear(server.id, 'mods');
  indexer.scheduleScan();
  return 'applied';
}

/**
 * Take new builds out again and start the server on the old ones.
 * @param {Run} run
 * @param {Run['batch']} items
 * @param {{ restoreWorld?: boolean, why: 'down' | 'plugin' | 'unfinished' | 'interrupted' }} how
 *   unfinished: something other than the mods went wrong
 */
async function undo(run, items, { restoreWorld = false, why }) {
  const { server, actor } = run;
  run.step('rolling-back');
  const ids = items.map((i) => i.row.id);
  logger.warn('Putting the old files back after an automatic mod update.', {
    serverId: server.id,
    count: items.length,
    backupId: run.backupId,
    why,
    restoreWorld,
  });
  let boot = { outcome: 'down', startedAt: null };
  let world = null; // 'restored' | 'kept'
  try {
    remember(run, 'undoing', { ids, restoreWorld, why });
    // Refused while it still runs: files are never swapped under a live server.
    await retryWhileBusy(() => serversService.stopServer(server.id, { actor }));
    let mark = lastEventId();
    if (restoreWorld) {
      try {
        await retryWhileBusy(() =>
          backupsService.restoreBackup(server.id, run.backupId, { actor, skipSafety: true, followFiles: false })
        );
        world = 'restored';
      } catch (err) {
        world = 'kept';
        logger.warn('The backup from before automatic mod updates could not be restored.', {
          serverId: server.id,
          backupId: run.backupId,
          err: brief(err),
        });
      }
      mark = lastEventId(); // a restore stops the server once more by itself
    }
    await putFilesBack(server, items);
    remember(run, 'undone', { ids, why, world });
    const started = await startUnlessTaken(server.id, mark, actor);
    if (started) remember(run, 'undone', { ids, why, world, started });
    boot = started
      ? await watchBoot(server.id, { timeoutMs: timeoutOf(server) })
      : { outcome: 'taken', startedAt: null };
  } catch (err) {
    logger.error('Undoing an automatic mod update failed.', {
      serverId: server.id,
      backupId: run.backupId,
      err: serializeError(err),
    });
  }
  return settleUndone(run, items, boot, { why, world });
}

/** The server has been started with the old files again. */
async function settleUndone(run, items, { outcome, startedAt }, { why, world }) {
  const { server } = run;
  const what =
    items.length === 1
      ? `Put ${items[0].row.name} back on ${items[0].row.version || 'the build it had'}`
      : `Put ${items.length} mods back on the builds they had`;
  const aboutWorld = {
    restored:
      ' The backup from before the update was restored too, because the world had been opened with the new files. Anything played since that backup is undone.',
    kept: ' The world had been opened with the new files, and its backup could not be restored. It is still on the Backups tab.',
  }[world];
  if (outcome === 'down' || outcome === 'waiting') {
    // Not up with the old files as well: whatever is wrong, the update isn't known to be it.
    waitForPerson(run, items);
    tell(
      run,
      'auto-update-failed',
      `${what}, but the server is ${outcome === 'down' ? 'not up' : 'still not up'} again. It needs a look.${aboutWorld || ' The backup from before the update is on the Backups tab.'} No mod updates itself on this server until somebody has started or restarted it.`
    );
    return 'failed';
  }
  if (why === 'plugin' && outcome === 'up') {
    const again = await pluginErrors(server.id, items, startedAt);
    if (again.broken.length) {
      noteBack(items, 'put-back-unsure');
      runningUpdates.clear(server.id, 'mods');
      tell(
        run,
        'auto-update-failed',
        `${what}, but the server reports an error for ${again.broken.map((i) => i.row.name).join(', ')} with the old file too. It needs a look.`
      );
      return 'failed';
    }
  }
  // The old files run, so the new ones were the problem. What broke off halfway isn't theirs to answer for.
  if (why === 'plugin' || (why === 'down' && items.length === 1)) noteBack(items, 'put-back');
  else if (why === 'down') noteBack(items, 'put-back-together', String(items.length));
  else if (why === 'unfinished') noteBack(items, 'put-back-unfinished');
  runningUpdates.clear(server.id, 'mods');
  indexer.scheduleScan();
  const others = run.batch.length - items.length;
  tell(
    run,
    'update-rolled-back',
    (outcome === 'up' ? `${what}, and the server is up again.` : `${what}. ${TAKEN}.`) +
      (others ? ` The other ${others === 1 ? 'update stays' : `${others} updates stay`}.` : '') +
      (aboutWorld || '')
  );
  return 'failed';
}

/**
 * Update the mods of one server.
 * @returns {Promise<'applied' | 'failed' | 'skipped' | 'none'>}
 */
async function updateServerMods(serverId, { actor = 'scheduler' } = {}) {
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  if (!parseVersion(server.mc_version)) return 'skipped'; // follows the newest Minecraft; the settings page says so
  if (!candidates(serverId).length) return 'none';
  // Saved settings would ride along with the restart, and take the blame for each other.
  if (server.pending_recreate) return 'skipped';
  // The last one is still being finished, or left something a person has to look at.
  const last = runningUpdates.get(serverId, 'mods');
  if (last && (last.step !== runningUpdates.NEEDS_PERSON || runningUpdates.waitsForPerson(serverId))) return 'skipped';
  // 'sleeping' only while it can be woken: one whose port is taken could not be started either.
  const isFine = async () => {
    if (serversService.getServer(serverId)?.status === 'sleeping') return true;
    const info = await inspectStatus(serverId);
    return info.exists && info.status === 'running';
  };
  if (!(await isFine())) return 'skipped';

  return asOnlyUpdate(serverId, async (step) => {
    const plan = await planFor(server);
    if (!plan.length) return 'none';
    let batch = await download(server, plan, actor);
    if (!batch.length) return 'skipped';

    logger.info('Started an automatic mod update.', { serverId, count: batch.length });
    const release = holdServer(serverId, 'mod update');
    try {
      return await install(server, batch, { actor, isFine, step: (name) => (release.touch(), step(name)) });
    } finally {
      release();
    }
  });
}

/** Backup, stop, swap, start and watch, for builds that are already downloaded. */
async function install(server, downloaded, { actor, isFine, step }) {
  const serverId = server.id;
  let batch = downloaded;
  let sleep = null;
  let filesTouched = false;
  try {
    step('backing-up');
    const backup = await retryWhileBusy(() =>
      backupsService.createBackup(serverId, {
        reason: 'pre-update',
        forMods: true,
        actor,
        note: `Before updating ${batch.length === 1 ? batch[0].row.name : `${batch.length} mods`}`,
      })
    );
    // All that took a while. Is there still something to do, and is the server still fine?
    batch = stillWanted(server, batch);
    if (!batch.length || serversService.getServer(serverId).pending_recreate || !(await isFine())) return 'skipped';

    /** @type {Run} */
    const run = { server, batch, backupId: backup.id, actor, step };
    const asleepUntil = lastEventId();
    sleep = await wake.letGoForWork(serverId);
    step('stopping');
    remember(run, 'stopping');
    try {
      if (!sleep.wasAsleep) await retryWhileBusy(() => serversService.stopServer(serverId, { actor }));
    } catch (err) {
      runningUpdates.clear(serverId, 'mods');
      throw err;
    }
    // Nothing locks a server that was only asleep, so a Start or Stop pressed since then counts.
    const stopped = sleep.wasAsleep ? asleepUntil : lastEventId();
    run.batch = sleep.wasAsleep && lifecycleActionAfter(serverId, stopped) ? [] : stillWanted(server, batch);
    if (!run.batch.length) {
      if (!sleep.wasAsleep) await startUnlessTaken(serverId, stopped, actor);
      runningUpdates.clear(serverId, 'mods');
      return 'skipped';
    }

    let boot;
    try {
      step('applying');
      filesTouched = true;
      remember(run, 'swapping');
      for (const { row, build } of run.batch) await modsService.swapOverlayBuild(serverId, row, build);
      remember(run, 'starting');
      const started = await startUnlessTaken(serverId, stopped, actor);
      step('monitoring');
      if (started) remember(run, 'watching');
      boot = started
        ? await watchBoot(serverId, { timeoutMs: timeoutOf(server) })
        : { outcome: 'taken', startedAt: null };
    } catch (err) {
      logger.warn('An automatic mod update broke off.', { serverId, err: brief(err) });
      tell(
        run,
        'update-failed',
        `An automatic update could not be finished: ${listed(run.batch)}. Putting the old files back.`
      );
      return await undo(run, run.batch, { why: 'unfinished' });
    }
    return await settle(run, boot);
  } finally {
    if (sleep && !filesTouched) await sleep.backToSleep();
  }
}

/**
 * Finish a mod update that was under way when the panel ended.
 * @param {import('./runningUpdates').RunningUpdate} record
 */
async function resumeModUpdate(record, { actor = 'system' } = {}) {
  const server = serversService.getServer(record.server_id);
  return asOnlyUpdate(server.id, async (step) => {
    const batch = record.data.items
      .map(({ row, target, buildId }) => ({
        row,
        target,
        build: db.get('SELECT * FROM library_files WHERE id = ?', buildId),
      }))
      .filter((i) => i.build);
    /** @type {Run} */
    const run = { server, batch, backupId: record.backup_id, actor, step, resumed: true };
    logger.info('Finishing an automatic mod update from before the panel was restarted.', {
      serverId: server.id,
      step: record.step,
    });
    try {
      const info = await inspectStatus(server.id);
      const isOn = info.exists && ['running', 'starting', 'unhealthy'].includes(info.status);
      const watch = (mark) => watchBoot(server.id, { timeoutMs: timeoutOf(server), mark });
      // A stop from before the panel ended counts, and so does one pressed since it is back.
      const boot = async (mark) => {
        if (lifecycleActionAfter(server.id, mark)) return { outcome: 'taken', startedAt: null };
        if (isOn) return watch(mark);
        // How it ended says something about these files only if it has run with them. And 137 is
        // what is left of a server whose machine went down, so only a real crash counts as one.
        const ranWithThem = record.step === 'watching' || record.data.started;
        if (ranWithThem && info.status === 'crashed' && ![130, 137, 143].includes(info.exitCode)) {
          return { outcome: 'down', startedAt: info.lastStartedAt || null };
        }
        const started = await startUnlessTaken(server.id, mark, actor);
        if (started) remember(run, record.step, { ...record.data, started });
        return started ? await watch() : { outcome: 'taken', startedAt: null };
      };
      const items = batch.filter((i) => (record.data.ids || []).includes(i.row.id));
      switch (record.step) {
        case 'stopping': {
          if (!isOn) await startUnlessTaken(server.id, lastEventId(), actor);
          runningUpdates.clear(server.id, 'mods');
          tell(run, 'auto-update-skipped', 'An automatic update ended before any mod was changed.');
          return 'skipped';
        }
        case 'watching':
          return settle(run, await boot(record.event_id));
        case 'undoing':
          return undo(run, items, { restoreWorld: record.data.restoreWorld && !isOn, why: record.data.why });
        case 'undone':
          return settleUndone(
            run,
            items,
            await boot(record.data.started ? record.event_id : lastEventId()),
            record.data
          );
        default: // 'swapping' or 'starting': some of the files are in, and the server has not run with them
          tell(run, 'update-failed', `An automatic update broke off: ${listed(batch)}. Putting the old files back.`);
          return undo(run, batch, { why: 'interrupted' });
      }
    } catch (err) {
      logger.error('Finishing an automatic mod update failed.', { serverId: server.id, err: serializeError(err) });
      remember(run, runningUpdates.NEEDS_PERSON);
      tell(
        run,
        'auto-update-failed',
        `An automatic update could not be finished: ${listed(batch)}. Check the versions on the ${modsService.contentKindOf(server) === 'plugin' ? 'Plugins' : 'Mods'} tab, then start the server. The backup from before the update is on the Backups tab.`
      );
      return 'failed';
    }
  });
}

/** Every server whose mod policy is 'auto', one after the other. */
async function runAutoContentUpdates({ actor = 'scheduler' } = {}) {
  const results = { applied: 0, skipped: 0, failed: 0 };
  for (const server of serversService.listServers()) {
    if (modPolicyOf(server) !== 'auto') continue;
    try {
      const outcome = await updateServerMods(server.id, { actor });
      if (outcome !== 'none') results[outcome] += 1;
    } catch (err) {
      // Before the swap (no room for a backup, a server that would not stop): nothing changed.
      results.failed += 1;
      recordEvent({
        serverId: server.id,
        actor,
        type: 'auto-update-skipped',
        summary: `Automatic mod updates did not run${err.status ? `: ${String(err.message).replace(/[.!?]+$/, '')}` : ' because something went wrong before they started'}. No mod was changed.`,
      });
      logger.warn('Automatic mod updates did not run for a server.', { serverId: server.id, err: brief(err) });
    }
  }
  if (results.applied || results.skipped || results.failed) {
    logger.info('Finished the automatic mod updates.', results);
  }
  return results;
}

module.exports = { runAutoContentUpdates, updateServerMods, resumeModUpdate };
