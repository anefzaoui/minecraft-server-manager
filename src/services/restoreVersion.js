'use strict';

// A backup holds the world, but not the version setting of the server. So a
// world restored from before an update would be converted again by the newer
// version at the next start, and one from a newer version could not be opened
// at all. This finds out which Minecraft version a backup is from, what that
// means for the server it goes onto, and moves the setting along with it.

const { readEntryBuffers } = require('../utils/zip');
const httpError = require('../utils/httpError');
const { dataPath } = require('../storage/pathGuard');
const { installedMc, followsNewest, compareMc, versionId } = require('./installedVersion');
const versionChange = require('./versionChange');
const mojang = require('./mojang');
const { decode } = require('../storage/serverProperties');
const { valuesIn } = require('../utils/javaProperties');
const logger = require('../logger')(require('node:path').basename(__filename));
const { serializeError } = require('../utils/logSanitize');

/** @typedef {import('./installedVersion').VersionedServer & { env: Record<string, string> }} Server */

const LEVEL_FILE = /^[^/]+\/level\.dat$/;

/**
 * The Minecraft version of the world a server would play after restoring an archive.
 * @param {Server} server the server it is restored onto: its world name setting wins over the archive's
 * @param {string} relPath the archive, inside the data folder
 * @returns {Promise<{ hasWorld: boolean, mc: string|null }>} no `mc` with a world: it doesn't say
 */
async function worldIn(server, relPath) {
  const files = await readEntryBuffers(
    dataPath(relPath),
    (name) => name === 'server.properties' || LEVEL_FILE.test(name),
    { maxEntryBytes: 16 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024 }
  );
  const properties = files.get('server.properties');
  const named = properties && valuesIn(decode(properties).text).get('level-name');
  const level = files.get(`${server.env.LEVEL || named || 'world'}/level.dat`);
  if (!level) return { hasWorld: false, mc: null };
  const name = require('./worlds').levelVersionOf(level);
  return { hasWorld: true, mc: name ? versionId(name) : null };
}

/**
 * What restoring a backup means for the Minecraft version of a server.
 * @param {Server} server
 * @param {{ rel_path: string }} backup
 * @returns {Promise<{ backup: string|null, server: string|null,
 *   order: 'same'|'older'|'newer'|'unknown', locked: string|null }>} `order` is the backup's world
 *   compared with what the server runs; `locked` says why the setting can't follow it
 */
async function compareWithServer(server, backup) {
  const locked = versionChange.lockedReason(server);
  const world = await worldIn(server, backup.rel_path).catch((err) => {
    logger.warn('Could not read the Minecraft version of a backup.', {
      serverId: server.id,
      err: serializeError(err, { includeStack: false }),
    });
    return { hasWorld: true, mc: null };
  });
  // On LATEST the installed version is the one to compare with: a backup from it
  // changes nothing about what the next start does.
  const installed = installedMc(server);
  const runs =
    (followsNewest(server.mc_version) && installed) || (await versionChange.wouldInstall(server)).mc || installed;
  if (!world.hasWorld) return { backup: null, server: runs, order: 'same', locked };
  if (!world.mc || !runs) return { backup: world.mc, server: runs, order: 'unknown', locked };
  let order = compareMc(world.mc, runs);
  if (order === null) {
    const { versions } = await mojang.getVersionManifest().catch(() => ({ versions: [] }));
    order = compareMc(world.mc, runs, versions);
  }
  const word = order === null ? 'unknown' : order === 0 ? 'same' : order < 0 ? 'older' : 'newer';
  return { backup: world.mc, server: runs, order: word, locked };
}

/**
 * The version to set along with a restore. Refused before anything is touched
 * when there is none, or the server can't be set to one.
 * @param {Server} server
 * @param {{ rel_path: string }} backup
 */
async function versionToSet(server, backup) {
  const locked = versionChange.lockedReason(server);
  if (locked) throw httpError(409, locked);
  const { mc } = await worldIn(server, backup.rel_path);
  if (!mc) throw httpError(409, "This backup doesn't say which Minecraft version its world is from.");
  return mc;
}

module.exports = { compareWithServer, versionToSet };
