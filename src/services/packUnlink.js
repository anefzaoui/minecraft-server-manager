'use strict';

// Take a server out of its modpack (#130). What is installed stays exactly as it
// is; the pack stops managing it. The server becomes an ordinary one of the loader
// the pack installed, on the build it installed, so the next start changes nothing
// and from then on its Minecraft version, loader and mods are its owner's.

const path = require('node:path');
const httpError = require('../utils/httpError');
const db = require('../db');
const { recordEvent } = require('../events');
const loaderVersions = require('./loaderVersions');
const { readInstalled } = require('./loaderPin');
const { retryWhileBusy, guardOp } = require('./opLock');
const backups = require('./backups');
const mods = require('./mods');
const packs = require('./packs');
const servers = require('./servers');
const logger = require('../logger')(path.basename(__filename));

const LOADER_NAMES = { fabric: 'Fabric', quilt: 'Quilt', forge: 'Forge', neoforge: 'NeoForge' };
const TYPE_OF = { fabric: 'FABRIC', quilt: 'QUILT', forge: 'FORGE', neoforge: 'NEOFORGE' };
const PACK_ENV = /^(CF_|MODRINTH_|FTB_)/;
// Mods and keys a person can also set without any pack: the image reads these on
// every kind of server.
const NOT_THE_PACKS = new Set([
  'CF_API_KEY',
  'MODRINTH_PROJECTS',
  'MODRINTH_PROJECTS_DEFAULT_VERSION_TYPE',
  'MODRINTH_DOWNLOAD_DEPENDENCIES',
]);

/**
 * What the server would become, or an error that says why it can't be unlinked.
 * @param {string} serverId
 */
function plan(serverId) {
  const server = servers.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  const pack = packs.packIdentity(serverId) || (mods.isPackServer(server) ? { platform: 'file' } : null);
  if (!pack) throw httpError(400, 'This server has no modpack to unlink.');
  if (pack.platform === 'gtnh') {
    throw httpError(400, "GT New Horizons runs on its own server files, so it can't be unlinked.");
  }
  const loader = mods.loaderOf(server);
  const installed = loader && Object.hasOwn(TYPE_OF, loader) ? readInstalled(serverId, loader) : null;
  if (!installed || !installed.version) {
    throw httpError(
      409,
      "This modpack hasn't been installed yet, so there is nothing to keep. Start the server once, then unlink it."
    );
  }
  const pinned = /^\d/.test(server.mc_version || '') ? server.mc_version : null;
  const mcVersion = installed.mcVersion || pinned;
  if (!mcVersion) throw httpError(409, "The panel can't tell which Minecraft version this modpack installed.");
  const env = Object.fromEntries(
    Object.entries(server.env).filter(([key]) => NOT_THE_PACKS.has(key) || !PACK_ENV.test(key))
  );
  env[loaderVersions.envKeyFor(loader)] = installed.version;
  return { name: pack.project_name || 'The modpack', loader, type: TYPE_OF[loader], mcVersion, env };
}

const unlinkImpl = guardOp('unlink', async (serverId, { actor, backupId }) => {
  const next = plan(serverId); // again: the backup took a while
  db.transaction(() => {
    db.run(
      'UPDATE servers SET type = ?, mc_version = ?, env_json = ?, pending_recreate = 1 WHERE id = ?',
      next.type,
      next.mcVersion,
      JSON.stringify(next.env),
      serverId
    );
    db.run('DELETE FROM server_packs WHERE server_id = ?', serverId);
    db.run("DELETE FROM update_checks WHERE subject_type = 'pack' AND subject_id = ?", serverId);
    // Rows the pack owned are now mods like any other.
    db.run("UPDATE server_content SET managed_by = 'overlay' WHERE server_id = ? AND managed_by = 'pack'", serverId);
  });
  recordEvent({
    serverId,
    actor,
    type: 'modpack-unlinked',
    summary: `${next.name} was unlinked. Its mods and configs stay as they are, and this is now a ${LOADER_NAMES[next.loader]} server on Minecraft ${next.mcVersion}.`,
    details: { type: next.type, mcVersion: next.mcVersion, backupId },
  });
  logger.info('Unlinked a modpack from a server.', { serverId, actor, type: next.type, mcVersion: next.mcVersion });
  return { type: next.type, mcVersion: next.mcVersion, backupId };
});

/**
 * @param {string} serverId
 * @param {{ actor?: string, task: any }} opts
 */
async function unlinkPack(serverId, { actor = 'system', task }) {
  plan(serverId); // refuse before a backup that would be for nothing
  task.step('Creating a backup…');
  const backup = await backups.createBackup(serverId, {
    reason: 'pre-update',
    actor,
    note: 'Before unlinking the modpack',
    task,
  });
  task.step('Unlinking the modpack…');
  return retryWhileBusy(() => unlinkImpl(serverId, { actor, backupId: backup.id }));
}

module.exports = { plan, unlinkPack };
