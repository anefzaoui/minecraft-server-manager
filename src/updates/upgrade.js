// @ts-nocheck - dynamic Docker/NBT/HTTP-JSON interop; not yet under checkJs (incremental typing).
'use strict';

// Controlled upgrade orchestrator: preview → pre-update backup → graceful stop
// → re-pin → recreate → start → monitor → one-click rollback on failure.
// Never automatic unless the server's update_policy is 'auto'.

const path = require('node:path');
const httpError = require('../utils/httpError');
const { recordEvent } = require('../events');
const serversService = require('../services/servers');
const logger = require('../logger')(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');
const packsService = require('../services/packs');
const keptFiles = require('../services/keptFiles');
const backupsService = require('../services/backups');
const { fetchLogs } = require('../docker/logs');
const { retryWhileBusy, holdServer } = require('../services/opLock');
const wake = require('../services/wake');
const { lastEventId } = require('../events');
const runningUpdates = require('./runningUpdates');
const { watchBoot, startUnlessTaken } = require('./bootWatch');

const activeUpgrades = new Map(); // serverId -> {step, startedAt}

function upgradeStatus(serverId) {
  return activeUpgrades.get(serverId) || null;
}

/**
 * Run `fn` as this server's one update in flight (a pack or mod update, or a rollback).
 * @param {string} serverId
 * @param {(step: (name: string) => void) => Promise<any>} fn
 */
async function asOnlyUpdate(serverId, fn) {
  if (activeUpgrades.has(serverId)) throw httpError(409, 'An upgrade or rollback is already running for this server.');
  const startedAt = Date.now();
  const step = (name) => activeUpgrades.set(serverId, { step: name, startedAt });
  step('resolving');
  try {
    return await fn(step);
  } finally {
    activeUpgrades.delete(serverId);
  }
}

/**
 * Run the full safe switch to a target pack version, newer or older (the
 * version picker uses it as well as the "upgrade to latest" buttons).
 * onStep(step: string) is invoked as the flow progresses.
 * opts.allowVersionChange must be true to move to a newer MC version (409
 * otherwise); a version on an OLDER MC version than the world is always
 * refused, since the game can't load a world a newer version has saved.
 * Without a versionId it goes to the newest one, but never to an older one: that is
 * a choice somebody makes by naming it. opts.onlyNewer asks the same of a versionId.
 * opts.usePackFiles: files the person changed that should take the new version's
 * content after all (services/keptFiles.js); every other one stays as it is.
 * opts.task: optional tasks.js handle - step() calls are mirrored to it.
 */
async function upgradePack(
  serverId,
  {
    versionId = null,
    onlyNewer = !versionId,
    skipBackup = false,
    allowVersionChange = false,
    usePackFiles = [],
    actor = 'system',
    onStep = () => {},
    task = null,
  } = {}
) {
  if (activeUpgrades.has(serverId)) throw httpError(409, 'An upgrade or rollback is already running for this server.');
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  // packIdentity, not getPack: a server whose pin was never recorded (the boot
  // sweep found no evidence) is pinned through this same guarded path.
  const pack = packsService.packIdentity(serverId);
  if (!pack) throw httpError(400, 'This server has no managed modpack.');
  const fromName = pack.pinned_version_name || 'an unpinned version';
  if (usePackFiles.length) keptFiles.assertKept(serverId, usePackFiles);

  const STEP_LABELS = {
    resolving: 'Resolving target version…',
    'backing-up': 'Creating pre-update backup…',
    stopping: 'Stopping server…',
    applying: 'Applying pack version…',
    recreating: 'Rebuilding the server…',
    monitoring: 'Waiting for the server to come up…',
    overlay: 'Restoring custom mod overlay…',
  };
  const step = (s) => {
    activeUpgrades.set(serverId, { step: s, startedAt: activeUpgrades.get(serverId)?.startedAt || Date.now() });
    release.touch();
    if (task) task.step(STEP_LABELS[s] || s);
    logger.debug('A pack version change advanced.', { serverId, step: s });
    onStep(s);
  };

  logger.info('Started a pack version change.', { serverId, actor, pack: pack.project_name || pack.project_ref });
  const release = holdServer(serverId, 'pack update');
  /** @type {Awaited<ReturnType<typeof wake.letGoForWork>> | null} */
  let sleep = null;
  let filesTouched = false;
  try {
    // It stops the server itself, so the rebuild's own check would come too late.
    await serversService.assertCanRebuild(serverId);
    step('resolving');
    // Thread the pin's own channel through: without this, an explicit versionId-less
    // upgrade on a beta-pinned GTNH server silently resolves to the newest STABLE
    // (pickLatest's default), while the UI (latestFor) showed the newest BETA - a
    // downgrade the user never confirmed. includeBeta is a no-op for every other
    // platform/branch, which doesn't key off a stored channel.
    const resolved = await packsService.resolvePack(pack.platform, pack.project_ref, {
      versionId,
      includeBeta: pack.channel === 'beta',
    });
    if (pack.pinned_version_id != null && resolved.versionId === String(pack.pinned_version_id)) {
      throw httpError(400, `Already on ${pack.pinned_version_name}. Nothing to change.`);
    }
    if (onlyNewer && pack.pinned_version_id != null && !(await packsService.isNewerThanPinned(pack, resolved))) {
      const err = httpError(
        409,
        `${resolved.versionName} is not newer than the installed ${fromName}, so nothing was changed. To go back on purpose, pick it under Change Version.`
      );
      err.notNewer = true;
      throw err;
    }

    // Judged against the world's own version (else the server's): an older
    // game can't load it at all, and a newer one converts it for good. Both
    // are decided BEFORE any backup/stop work happens.
    const baseline = packsService.baselineMcVersion(server);
    const mcOrder = packsService.compareMcVersions(resolved.mcVersion, baseline);
    if (mcOrder === -1) {
      const err = httpError(
        409,
        `${resolved.versionName} runs Minecraft ${resolved.mcVersion}, which is older than this world (${baseline}). ` +
          'Minecraft cannot load a world on an older version, so this pack version cannot be installed here.'
      );
      err.olderMinecraft = true;
      throw err;
    }
    if (mcOrder === 1 && !allowVersionChange) {
      const err = httpError(
        409,
        `${resolved.versionName} runs Minecraft ${resolved.mcVersion} but this server is on ${baseline}. ` +
          'Changing will permanently convert the world to the new Minecraft version. Confirm the version change to proceed.'
      );
      err.requiresVersionConfirm = true;
      err.fromMcVersion = baseline;
      err.toMcVersion = resolved.mcVersion;
      throw err;
    }

    const releasing = usePackFiles.length
      ? await keptFiles.assertReleasable(serverId, usePackFiles, resolved.versionId)
      : [];
    // From here on nobody may start it by joining: its files are about to be replaced.
    sleep = await wake.letGoForWork(serverId);

    let backupId = null;
    if (!skipBackup) {
      step('backing-up');
      const backup = await backupsService.createBackup(serverId, {
        reason: 'pre-update',
        actor,
        note: `Before pack ${fromName} → ${resolved.versionName}`,
        task,
      });
      backupId = backup.id;
    }

    step('stopping');
    // 'stalled' is still a genuinely running container - it must be gracefully
    // stopped too, or applyPack() below rewrites mod/pack files on disk while
    // the still-live JVM may be concurrently reading/writing the same directory.
    // Read again: the backup took a while, and somebody may have started it.
    const { status } = serversService.getServer(serverId) || server;
    const wasRunning = ['running', 'starting', 'unhealthy', 'stalled'].includes(status);
    // For a panel that is restarted before this is through (resume.js).
    const remember = (at) =>
      runningUpdates.save(serverId, 'pack', at, {
        backupId,
        data: { from: fromName, to: resolved.versionName, versionId: resolved.versionId, wasRunning },
      });
    remember('stopping');
    if (wasRunning) await serversService.stopServer(serverId, { actor });
    const stoppedAt = lastEventId();

    step('applying');
    filesTouched = true;
    remember('applying');
    // The pre-update backup above is the safety net; still require the caller
    // to have confirmed cross-MC-version upgrades (checked before backup by
    // the route via resolvePack diff) - here we proceed.
    const { previous } = await packsService.applyPack(serverId, resolved, { actor, force: true });
    rememberBackup(serverId, backupId);
    if (releasing.length) await keptFiles.releaseForUpdate(serverId, releasing, actor);
    await keptFiles.untrackKept(serverId);

    step('recreating');
    // Each step is locked on its own; a short action landing between them
    // (a port change, a backup cleanup) must delay this, not break it halfway.
    await retryWhileBusy(() => serversService.recreateServer(serverId, { actor, quiet: true }));
    const started = await startUnlessTaken(serverId, stoppedAt, actor);

    step('monitoring');
    remember('monitoring');
    // CF/Modrinth installs download the whole pack on first boot - give them
    // twice the window. GTNH downloads a ~1-2 GB server pack and then builds a
    // 1.7.10 world with several hundred mods, which routinely outlasts both.
    const INSTALL_TIMEOUTS_MS = { gtnh: 30 * 60 * 1000, curseforge: 20 * 60 * 1000, modrinth: 20 * 60 * 1000 };
    const timeoutMs = INSTALL_TIMEOUTS_MS[pack.platform] || 10 * 60 * 1000;
    const { outcome } = started ? await watchBoot(serverId, { timeoutMs }) : { outcome: 'taken' };
    const excerpt = await fetchLogs(serverId, { tail: 200 }).catch(() => '');
    const minutes = timeoutMs / 60_000;

    if (outcome === 'down' || outcome === 'waiting') {
      // Rollback re-pins the recorded previous version; a server pinned here
      // for the first time has none, so only its backup is left to restore.
      const canRollBack = Boolean(backupId && previous);
      // Still alive when the time was up: maybe just slow, so it isn't called a failure.
      const waiting = outcome === 'waiting';
      const what = waiting
        ? `The server was not up ${minutes} minutes after the change to pack version ${resolved.versionName}. It may still be starting.`
        : `Pack version ${resolved.versionName} failed to start.`;
      recordEvent({
        serverId,
        actor,
        type: 'update-failed',
        summary: canRollBack && !waiting ? `${what} A rollback is available.` : what,
        details: { backupId, previousVersion: previous ? previous.pinned_version_id : null },
        logExcerpt: excerpt || null,
      });
      logger.warn('A pack version change did not come up healthy.', {
        serverId,
        toVersion: resolved.versionName,
        backupId,
        canRollBack,
        outcome,
      });
      const err = httpError(
        502,
        (waiting
          ? `${what} Look at its console before you decide.`
          : `The server did not come up healthy on ${resolved.versionName}.`) +
          (canRollBack
            ? ` Roll back to restore ${fromName}.`
            : backupId
              ? ' Its pre-update backup can be restored from the Backups tab.'
              : '')
      );
      err.stillWaiting = waiting;
      err.rollbackAvailable = canRollBack;
      // The unattended auto-update path needs the id to roll back without a
      // human in the loop; the interactive path keeps offering the button.
      err.backupId = backupId;
      throw err;
    }

    step('overlay');
    await packsService.afterPackOperation(serverId, { actor });

    const changed = `Pack version changed: ${pack.project_name || resolved.projectName} ${fromName} → ${resolved.versionName}.`;
    recordEvent({
      serverId,
      actor,
      type: 'update-applied',
      summary:
        outcome === 'taken'
          ? `${changed} Somebody stopped or restarted the server before it was up, so the panel left it as it is and does not know yet whether this version starts.`
          : changed,
      details: { backupId, from: pack.pinned_version_id, to: resolved.versionId, confirmed: outcome === 'up' },
      logExcerpt: excerpt || null,
    });
    logger.info('Finished a pack version change.', {
      serverId,
      actor,
      from: pack.pinned_version_name,
      to: resolved.versionName,
      backupId,
    });
    return { ok: true, from: fromName, to: resolved.versionName, backupId };
  } catch (err) {
    if (sleep) await afterFailedWork(serverId, sleep, filesTouched);
    throw err;
  } finally {
    runningUpdates.clear(serverId, 'pack');
    release();
    activeUpgrades.delete(serverId);
  }
}

/**
 * A pack update failed. If nothing was changed yet, a server that was asleep sleeps on.
 * With its files half replaced, only a person may start it, also when it fell asleep
 * during the backup.
 */
async function afterFailedWork(serverId, sleep, filesTouched) {
  if (!filesTouched) return sleep.backToSleep();
  const dozedOff = await wake.switchOff(serverId);
  const server = serversService.getServer(serverId);
  if (!(sleep.wasAsleep || dozedOff) || !server || server.status !== 'stopped') return; // it did start, or is gone
  recordEvent({
    serverId,
    type: 'stopped',
    summary: "The server was asleep. It stays off after the failed update, and joining doesn't start it.",
  });
}

/**
 * Apply pending pack updates for every server whose update_policy is 'auto',
 * one at a time, straight after the scheduled daily check (deliberately NOT
 * from the manual "check now" buttons - the settings label promises the daily
 * check, so that is the only trigger). Unattended safety: the pre-update
 * backup stays on, cross-MC-version updates are skipped with an event (they
 * permanently convert the world - always a human decision), and a failed
 * boot rolls back automatically instead of waiting for a click (#24).
 */
async function runAutoUpgrades({ actor = 'scheduler' } = {}) {
  const db = require('../db');
  const results = { applied: 0, skipped: 0, failed: 0 };
  for (const server of serversService.listServers()) {
    if (server.update_policy !== 'auto') continue;
    const pack = packsService.getPack(server.id);
    if (!pack) continue; // the pack only: mods have contentUpgrade.js, images and loaders stay manual
    const check = db.get(
      "SELECT * FROM update_checks WHERE subject_type = 'pack' AND subject_id = ? AND latest_version IS NOT NULL",
      server.id
    );
    if (!check || check.latest_version === pack.pinned_version_id) continue;
    // "Ignore this update" pins update_checks.ignored_version to the offered
    // build; auto policy must respect it exactly like the badge and digest do.
    // A newer build changes latest_version and the ignore lapses on its own.
    if (check.ignored_version != null && String(check.ignored_version) === String(check.latest_version)) {
      results.skipped += 1;
      continue;
    }
    // Neither does one that was rolled back come again every night, with the same end.
    if (pack.rolled_back_version != null && String(pack.rolled_back_version) === String(check.latest_version)) {
      results.skipped += 1;
      continue;
    }
    try {
      const compared = await keptFiles.compare(server.id, String(check.latest_version));
      await upgradePack(server.id, { versionId: check.latest_version, onlyNewer: true, actor });
      results.applied += 1;
      noteKeptFiles(server.id, check.latest_name || check.latest_version, compared, actor);
    } catch (err) {
      if (err.notNewer) {
        // An offer from an earlier check that no longer holds.
        results.skipped += 1;
        logger.debug('Skipped an automatic pack upgrade; the version is not newer than the installed one.', {
          serverId: server.id,
          version: check.latest_name || check.latest_version,
        });
        continue;
      }
      if (err.requiresVersionConfirm) {
        results.skipped += 1;
        recordEvent({
          serverId: server.id,
          actor,
          type: 'auto-update-skipped',
          summary: `Auto-update to ${check.latest_name || check.latest_version} skipped: it moves Minecraft ${err.fromMcVersion} → ${err.toMcVersion}, which permanently converts the world. Apply it manually when you are ready.`,
        });
        continue;
      }
      if (err.code === 'BEDROCK_PORT_BUSY') {
        results.skipped += 1;
        recordEvent({
          serverId: server.id,
          actor,
          type: 'auto-update-skipped',
          summary: `Auto-update to ${check.latest_name || check.latest_version} skipped. ${err.message}`,
        });
        continue;
      }
      results.failed += 1;
      logger.warn('An automatic pack upgrade failed.', {
        serverId: server.id,
        toVersion: check.latest_name || check.latest_version,
        err: serializeError(err, { includeStack: false }),
      });
      if (err.stillWaiting) {
        // Taking it back would undo what is played by the time it is up.
        recordEvent({
          serverId: server.id,
          actor,
          type: 'auto-update-failed',
          summary: `The server is still not up after the automatic update to ${check.latest_name || check.latest_version}, but it has not stopped either, so nothing was put back. Look at its console. The backup from before the update is on the Backups tab.`,
          details: { backupId: err.backupId },
        });
      } else if (err.rollbackAvailable && err.backupId) {
        try {
          await rollbackPack(server.id, { backupId: err.backupId, actor });
        } catch (rbErr) {
          // upgradePack already recorded update-failed; this event is the
          // "your server needs you" escalation for the truly bad night.
          recordEvent({
            serverId: server.id,
            actor,
            type: 'auto-update-failed',
            summary: `Auto-update failed, and the automatic rollback also failed. The server needs manual attention. The pre-update backup is intact.`,
          });
          logger.error('The automatic rollback after a failed auto-update also failed.', {
            serverId: server.id,
            backupId: err.backupId,
            err: serializeError(rbErr),
          });
        }
      }
    }
  }
  if (results.applied || results.skipped || results.failed) {
    logger.info('Finished the automatic pack upgrades.', results);
  }
  return results;
}

/** Nobody was asked before an automatic update, so the history says which of their files the pack changed too. */
function noteKeptFiles(serverId, versionName, { compared, files }, actor) {
  const both = compared ? files.filter((f) => f.change === 'changed' || f.change === 'added') : [];
  if (!both.length) return;
  const named = both.slice(0, 5).map((f) => f.path);
  const more = both.length - named.length;
  recordEvent({
    serverId,
    actor,
    type: 'pack-files-kept',
    summary: `Kept your version of ${named.join(', ')}${more ? ` and ${more} more` : ''}. Pack version ${versionName} changes ${both.length === 1 ? 'it' : 'them'} too, so check on the Configs tab whether you want the pack's.`,
    details: { files: both },
  });
}

/** Note which backup belongs to the pack change that was just made ('' = none was taken). */
function rememberBackup(serverId, backupId) {
  require('../db').run('UPDATE server_packs SET backup_id = ? WHERE server_id = ?', backupId || '', serverId);
}

/**
 * The backup a rollback of the last pack change restores: the one taken for that very
 * change, never a newer one from another update. Null when that change had none.
 * @returns {string | null}
 */
function backupForRollback(serverId) {
  const db = require('../db');
  const pack = packsService.getPack(serverId);
  if (!pack || pack.backup_id === '') return null;
  if (pack.backup_id == null) {
    // Changed before the panel noted it down: known by its note and its time.
    const row = db.get(
      `SELECT id FROM backups WHERE server_id = ? AND reason = 'pre-update' AND for_mods = 0 AND note LIKE 'Before pack %'
         AND created_at <= ? ORDER BY created_at DESC, id DESC LIMIT 1`,
      serverId,
      pack.installed_at
    );
    return row ? row.id : null;
  }
  if (!db.get('SELECT 1 AS x FROM backups WHERE id = ? AND server_id = ?', pack.backup_id, serverId)) {
    throw httpError(
      409,
      'The backup from before this pack change is gone, so it cannot be rolled back. Pick the pack version you want on the Overview tab instead.'
    );
  }
  return pack.backup_id;
}

/** Roll back: restore the pre-update backup + re-pin the previous version. */
async function rollbackPack(serverId, { backupId, actor = 'system' } = {}) {
  // Same activeUpgrades guard as upgradePack - without it, a rollback fired
  // while an upgrade is still mid-flight for the same server (e.g. the user
  // gets impatient during the 'monitoring' wait) can interleave applyPack's
  // pinned/previous-version bookkeeping and the recreate/start sequence,
  // leaving it unclear which pack version actually ended up installed.
  if (activeUpgrades.has(serverId)) throw httpError(409, 'An upgrade or rollback is already running for this server.');
  const pack = packsService.getPack(serverId);
  if (!pack || !pack.previous_version_id) throw httpError(400, 'No previous pack version recorded.');

  activeUpgrades.set(serverId, { step: 'rolling-back', startedAt: Date.now() });
  logger.info('Started a pack rollback.', { serverId, actor, toVersion: pack.previous_version_name, backupId });
  const release = holdServer(serverId, 'pack rollback');
  try {
    await serversService.assertCanRebuild(serverId);
    runningUpdates.save(serverId, 'pack', 'rolling-back', { backupId, data: { to: pack.previous_version_name } });
    await serversService.stopServer(serverId, { actor }).catch((err) => {
      logger.debug('A stop before rollback failed; continuing.', {
        serverId,
        err: serializeError(err, { includeStack: false }),
      });
    });
    if (backupId) {
      await retryWhileBusy(() => backupsService.restoreBackup(serverId, backupId, { actor, skipSafety: true }));
    }

    const resolved = await packsService.resolvePack(pack.platform, pack.project_ref, {
      versionId: pack.previous_version_id,
    });
    await packsService.applyPack(serverId, resolved, { actor, force: true }); // backup restore precedes this
    rememberBackup(serverId, null); // the way back from here has no backup of its own
    require('../db').run(
      'UPDATE server_packs SET rolled_back_version = ? WHERE server_id = ?',
      pack.pinned_version_id,
      serverId
    );
    // The backup brought back files that had been handed to the pack for the update.
    if (backupId) await keptFiles.keepReleased(serverId, pack.released_files, actor);
    await keptFiles.untrackKept(serverId);
    // Each step is locked on its own; a short action landing between them
    // (a port change, a backup cleanup) must delay this, not break it halfway.
    await retryWhileBusy(() => serversService.recreateServer(serverId, { actor, quiet: true }));
    await retryWhileBusy(() => serversService.startServer(serverId, { actor }));

    const back = `Rolled back to ${pack.previous_version_name}${backupId ? ' (backup restored). Anything played since that backup is undone' : ''}.`;
    recordEvent({
      serverId,
      actor,
      type: 'update-rolled-back',
      summary:
        serversService.getServer(serverId)?.update_policy === 'auto'
          ? `${back} ${pack.pinned_version_name} is not installed automatically again. A newer version is, and you can still upgrade to this one yourself.`
          : back,
    });
    logger.info('Finished a pack rollback.', { serverId, actor, toVersion: pack.previous_version_name, backupId });
    return { ok: true, version: pack.previous_version_name };
  } finally {
    runningUpdates.clear(serverId, 'pack');
    release();
    activeUpgrades.delete(serverId);
  }
}

module.exports = { upgradePack, rollbackPack, backupForRollback, upgradeStatus, runAutoUpgrades, asOnlyUpdate };
