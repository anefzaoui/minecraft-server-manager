'use strict';

// The Minecraft version a server really has, as opposed to the one it is set
// to. A server on LATEST is moved to a newer version by the image at any start,
// and one that was just changed keeps its old version until it starts, so the
// setting alone never says what is installed (#132).
//
// Two answers, both read from the server's own files:
//   installedMc  what the image last installed, from the manifest it writes
//                next to the server jar
//   worldMc      what the active world was last saved with, from level.dat.
//                This is the one that decides what is "older": Minecraft can't
//                load a world on a version from before it.

const fs = require('node:fs');
const { dataPath } = require('../storage/pathGuard');

// Server types whose installer records the Minecraft version, and the name of
// its manifest. The others (Leaf, Pufferfish, Spigot, the hybrids, modpacks, a
// custom jar) record none, and the world answers for them.
/** @type {Record<string, string>} */
const MANIFEST_OF = {
  VANILLA: 'vanilla',
  PAPER: 'papermc',
  FOLIA: 'papermc',
  PURPUR: 'purpur',
  FABRIC: 'fabric',
  QUILT: 'quilt',
  FORGE: 'forge',
  NEOFORGE: 'neoforge',
};

// Server types that only exist for one Minecraft version, whatever they are set to.
/** @type {Record<string, string>} */
const FIXED_MC = { CLEANROOM: '1.12.2', CRUCIBLE: '1.7.10', CANYON: 'b1.7.3' };

/** @typedef {{ id: string, type: string, mc_version?: string|null, env?: Record<string, string> }} VersionedServer */

/** LATEST and SNAPSHOT (or nothing set) follow the newest version instead of naming one. */
const followsNewest = (/** @type {string|null|undefined} */ version) =>
  !version || /^(LATEST|SNAPSHOT)$/i.test(version);

/** @type {Map<string, { stamp: string, value: string|null }>} */
const memo = new Map(); // file -> its answer, kept until the file changes

/**
 * Pages ask about every server on every render, so an answer is kept for as
 * long as the file it came from is the same.
 * @param {string} abs
 * @param {(abs: string) => string|null} read
 */
function remembered(abs, read) {
  let stamp;
  try {
    const st = fs.statSync(abs);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    memo.delete(abs);
    return null; // no such file: nothing installed, or no world yet
  }
  const kept = memo.get(abs);
  if (kept && kept.stamp === stamp) return kept.value;
  let value = null;
  try {
    value = read(abs);
  } catch {
    // Half-written or damaged: unknown until the file changes again.
  }
  memo.set(abs, { stamp, value });
  return value;
}

/** @param {string} abs */
function readManifestMc(abs) {
  const manifest = JSON.parse(fs.readFileSync(abs, 'utf8'));
  // Fabric nests its versions under `origin`, the others keep them at the top.
  const mc = manifest.minecraftVersion || (manifest.origin && manifest.origin.game);
  return typeof mc === 'string' && mc ? mc : null;
}

/** @param {VersionedServer} server */
const levelDat = (server) => dataPath('servers', server.id, require('./worlds').activeLevelName(server), 'level.dat');

/** Whether the server has a world to protect at all. @param {VersionedServer} server */
function hasWorld(server) {
  try {
    return fs.existsSync(levelDat(server));
  } catch (err) {
    // Which world it is can't be read right now: then there may be one to protect.
    return /** @type {{ code?: string }} */ (err).code === 'UNREADABLE';
  }
}

/** The version the active world was last saved with; null without a world, or when it doesn't say. @param {VersionedServer} server */
function worldMc(server) {
  try {
    return remembered(levelDat(server), (abs) => {
      const name = require('./worlds').readLevelVersion(abs);
      return name && versionId(name);
    });
  } catch {
    return null;
  }
}

/** The installed Minecraft version, or null before the first start. @param {VersionedServer} server */
function installedMc(server) {
  const manifest = MANIFEST_OF[server.type];
  const recorded = manifest
    ? remembered(dataPath('servers', server.id, `.${manifest}-manifest.json`), readManifestMc)
    : null;
  return recorded || (hasWorld(server) && FIXED_MC[server.type]) || worldMc(server);
}

/**
 * The version to go by wherever a real number is needed: the one the server is
 * set to, or what is installed when it follows the newest. Null when neither says.
 * @param {VersionedServer} server
 */
function effectiveMc(server) {
  if (FIXED_MC[server.type]) return FIXED_MC[server.type];
  return followsNewest(server.mc_version) ? installedMc(server) : server.mc_version || null;
}

// level.dat has the name a version is shown under ("26.4 Release Candidate 2"),
// everything else its id ("26.4-rc-2", or "1.21-rc1" before 2026). Both are the
// same version, so both are read into the same parts.
const STAGES = { snapshot: 0, pre: 1, rc: 2, release: 3 };
const NAMED = /^(\d+(?:\.\d+)+)[ -](snapshot|pre-release|pre|release candidate|rc)[ -]?(\d+)$/i;

/**
 * @param {string} v
 * @returns {{ core: string, stage: number, n: number }|null} null for a name without a
 *   release in it, like the weekly snapshots before 2026 ("25w14a")
 */
function partsOf(v) {
  if (/^\d+(\.\d+)+$/.test(v)) return { core: v, stage: STAGES.release, n: 0 };
  const m = NAMED.exec(v);
  if (!m) return null;
  const word = m[2].toLowerCase();
  const stage = word === 'snapshot' ? STAGES.snapshot : word.startsWith('pre') ? STAGES.pre : STAGES.rc;
  return { core: m[1], stage, n: Number(m[3]) };
}

/** The id of a version, given its id or its name. @param {string} v */
function versionId(v) {
  const p = partsOf(v);
  if (!p || p.stage === STAGES.release) return v;
  const word = ['snapshot', 'pre', 'rc'][p.stage];
  return Number(p.core.split('.')[0]) >= 26 ? `${p.core}-${word}-${p.n}` : `${p.core}-${word}${p.n}`;
}

/** Weekly snapshots sort by year, week and letter. @param {string} v */
const weekOf = (v) => (/^(\d{2}w\d{2}[a-z])$/.exec(v) || [])[1] || null;

/**
 * >0 when Minecraft version a is newer than b, <0 when it is older, 0 for the
 * same one, and null when that can't be told: never take null for "the same".
 * The release a version belongs to decides first, because Mojang's list is by
 * date and a fix for an old release can be younger than a new snapshot. The list
 * (newest first) decides where the names don't.
 * @param {string} a
 * @param {string} b
 * @param {{ id: string }[]} [versions] the manifest's list
 * @returns {number|null}
 */
function compareMc(a, b, versions = []) {
  const [ida, idb] = [versionId(a), versionId(b)];
  if (ida === idb) return 0;
  const { compareVersions } = require('./worlds');
  const [pa, pb] = [partsOf(a), partsOf(b)];
  if (pa && pb) {
    return compareVersions(pa.core, pb.core) || pa.stage - pb.stage || pa.n - pb.n;
  }
  const [wa, wb] = [weekOf(ida), weekOf(idb)];
  if (wa && wb) return wa < wb ? -1 : 1;
  const ia = versions.findIndex((v) => versionId(v.id) === ida);
  const ib = versions.findIndex((v) => versionId(v.id) === idb);
  return ia !== -1 && ib !== -1 ? ib - ia : null;
}

/** Whether a is b or newer; false when that can't be told. @type {(a: string, b: string, versions?: { id: string }[]) => boolean} */
const atLeast = (a, b, versions) => {
  const order = compareMc(a, b, versions);
  return order !== null && order >= 0;
};

module.exports = {
  installedMc,
  worldMc,
  hasWorld,
  effectiveMc,
  followsNewest,
  compareMc,
  atLeast,
  versionId,
  MANIFEST_IDS: [...new Set(Object.values(MANIFEST_OF))],
  FIXED_MC,
};
