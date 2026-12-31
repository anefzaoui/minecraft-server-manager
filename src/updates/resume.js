// @ts-nocheck - rides the update services, which aren't under checkJs yet.
'use strict';

// At boot: the updates that were under way when the panel ended (runningUpdates.js).
// A mod update is finished, or undone and the server started again. A pack change is
// only told about: its files are the installer's work, so what comes next is for a
// person to say.

const path = require('node:path');
const { recordEvent } = require('../events');
const serversService = require('../services/servers');
const packsService = require('../services/packs');
const keptFiles = require('../services/keptFiles');
const { inspectStatus } = require('../docker/containers');
const runningUpdates = require('./runningUpdates');
const { resumeModUpdate } = require('./contentUpgrade');
const logger = require('../logger')(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');

async function resumePackChange(record) {
  const serverId = record.server_id;
  const { from, to, versionId, wasRunning } = record.data;
  const info = await inspectStatus(serverId);
  const isOn = info.exists && ['running', 'starting', 'unhealthy'].includes(info.status);
  const pack = packsService.getPack(serverId);
  const changed = Boolean(pack) && String(pack.pinned_version_id) === String(versionId);
  const tell = (type, summary) =>
    recordEvent({ serverId, actor: 'system', type, summary, details: { backupId: record.backup_id } });

  if (record.step === 'rolling-back') {
    tell(
      'update-failed',
      `The panel was restarted while it was going back to pack version ${to}. Check the pack version on the Overview tab, then start the server.`
    );
  } else if (!changed) {
    // Nothing but the stop had happened.
    if (wasRunning && !isOn) await serversService.startServer(serverId, { actor: 'system' });
    tell(
      'update-failed',
      `The panel was restarted before it could change the pack to ${to}. The server is still on ${from}.`
    );
  } else if (isOn) {
    tell(
      'update-applied',
      `Pack version changed: ${pack.project_name || pack.project_ref} ${from} → ${to}. The panel was restarted while it waited for the server, so check that it is up.`
    );
  } else {
    await keptFiles.untrackKept(serverId);
    tell(
      'update-failed',
      `The panel was restarted in the middle of the change to pack version ${to}, so the server is off. Start it to finish the change, or pick another version on the Overview tab. ${record.backup_id ? 'The backup from before the change is on the Backups tab.' : 'No backup was taken before the change.'}`
    );
  }
  runningUpdates.clear(serverId, 'pack');
}

/**
 * Pick up every interrupted update, in the background.
 * @returns {{ servers: Set<string>, done: Promise<void> }} servers: the ones it takes
 *   care of, which nothing else may start meanwhile; done: when all are dealt with
 */
function resumeInterrupted() {
  const records = runningUpdates.interrupted().filter((r) => serversService.getServer(r.server_id));
  const all = records.map(async (record) => {
    try {
      if (record.kind === 'pack') await resumePackChange(record);
      else await resumeModUpdate(record);
    } catch (err) {
      logger.error('An interrupted update could not be picked up.', {
        serverId: record.server_id,
        kind: record.kind,
        err: serializeError(err),
      });
      recordEvent({
        serverId: record.server_id,
        actor: 'system',
        type: 'auto-update-failed',
        summary:
          'The panel was restarted in the middle of an update and could not finish it. Check the versions on the Mods and Overview tabs, then start the server.',
      });
      runningUpdates.clear(record.server_id, record.kind);
    }
  });
  return { servers: new Set(records.map((r) => r.server_id)), done: Promise.all(all).then(() => {}) };
}

module.exports = { resumeInterrupted };
