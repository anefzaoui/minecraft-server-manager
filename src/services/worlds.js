// @ts-nocheck - dynamic Docker/NBT/HTTP-JSON interop; not yet under checkJs (incremental typing).
'use strict';

// TOTAL WORLD MANAGEMENT. The world library (./data/library/worlds) plus every
// per-server world operation: import archives (smart root detection), extract
// consistent snapshots from live servers, install/replace/alongside, copy
// between instances, duplicate/rename/reset, downloads.
//
// Archive normalization: every library world zip has the world root at the top
// level (level.dat at the zip root). Bukkit-split dimension dirs travel as
// top-level sibling directories named `<base>_nether` / `<base>_the_end`.

const httpError = require('../utils/httpError');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { ZipArchive } = require('archiver');
const yauzl = require('yauzl');
const { extractZip, MAX_EXTRACT_BYTES, MAX_EXTRACT_ENTRIES } = require('../utils/zip');
const tar = require('tar');
const { nanoid } = require('nanoid');
const db = require('../db');
const { dataPath, safeJoin } = require('../storage/pathGuard');
const { recordEvent } = require('../events');
const { execCapture, inspectStatus } = require('../docker/containers');
const { serializeError } = require('../utils/logSanitize');
const { dirSize } = require('../utils/statSizes');
const { copyTree, withoutLinks, leftOutNote } = require('../utils/copyTree');
const indexer = require('../storage/indexer');
const worldSwap = require('../storage/worldSwap');
const library = require('./library');
const { withSaveLock } = require('./serverLocks');
const { guardOp } = require('./opLock');
const logger = require('../logger')(path.basename(__filename));

// Run the save-off/flush → copy → save-on dance under the shared per-server save
// lock when the server is running, so it can't overlap a concurrent backup or
// world export and tear the copy. When stopped, just run the copy directly.
// Not only for the active world: a plugin can have the others loaded, and a running
// server saves those too.
async function withPausedSaves(serverId, running, copy, actor = 'system') {
  if (!running) return copy();
  return withSaveLock(serverId, async () => {
    await execCapture(serverId, ['rcon-cli', 'save-off']).catch((err) => {
      logger.warn('Pausing world saves before a world operation failed; the copy may be slightly inconsistent.', {
        serverId,
        err: serializeError(err, { includeStack: false }),
      });
    });
    await execCapture(serverId, ['rcon-cli', 'save-all', 'flush']).catch((err) => {
      logger.warn('Flushing world saves before a world operation failed; the copy may be slightly inconsistent.', {
        serverId,
        err: serializeError(err, { includeStack: false }),
      });
    });
    await sleep(2000); // let region writes settle
    try {
      return await copy();
    } finally {
      // save-on MUST succeed - if it is swallowed here the server would be left
      // with world saves paused and nobody told. Surface it loudly (mirrors the
      // backup path).
      try {
        await execCapture(serverId, ['rcon-cli', 'save-on']);
      } catch (err) {
        logger.error(
          'Re-enabling world saves after a world operation failed, so the server may still have saves paused.',
          { serverId, err: serializeError(err, { includeStack: false }) }
        );
        recordEvent({
          serverId,
          actor,
          type: 'world-save-warning',
          summary: 'World saves were not re-enabled after a world operation. Check the server console and run save-on.',
        });
      }
    }
  });
}

const DIM_SUFFIXES = ['_nether', '_the_end'];

const FLAVOR_LABEL = {
  VANILLA: 'Vanilla',
  PAPER: 'Paper',
  PURPUR: 'Purpur',
  PUFFERFISH: 'Pufferfish',
  FOLIA: 'Folia',
  LEAF: 'Leaf',
  SPIGOT: 'Spigot',
  BUKKIT: 'Bukkit',
  FABRIC: 'Fabric',
  FORGE: 'Forge',
  NEOFORGE: 'NeoForge',
  QUILT: 'Quilt',
  CLEANROOM: 'Cleanroom',
  AUTO_CURSEFORGE: 'CurseForge pack',
  MODRINTH: 'Modrinth pack',
  FTBA: 'FTB pack',
  CUSTOM: 'Custom jar',
};

// Server-type family - used for compat warnings (Bukkit-family splits worlds
// into three dirs; modded worlds carry loader-specific dimensions/data).
const FAMILY = {
  PAPER: 'bukkit',
  PURPUR: 'bukkit',
  SPIGOT: 'bukkit',
  BUKKIT: 'bukkit',
  FOLIA: 'bukkit',
  LEAF: 'bukkit',
  PUFFERFISH: 'bukkit',
  FABRIC: 'modded',
  FORGE: 'modded',
  NEOFORGE: 'modded',
  QUILT: 'modded',
  CLEANROOM: 'modded',
  AUTO_CURSEFORGE: 'modded',
  MODRINTH: 'modded',
  FTBA: 'modded',
};
const familyOf = (type) => FAMILY[type] || 'vanilla';
const flavorLabel = (type) => FLAVOR_LABEL[type] || type;

// ---------------------------------------------------------------------------
// World root detection

/**
 * Find the world root inside an extracted archive: the shallowest directory
 * containing a level.dat (handles nested single-folder wrappers and level.dat
 * anywhere in the tree). Detects Bukkit-split layouts (sibling <name>_nether /
 * <name>_the_end directories next to the main world).
 * @returns {Promise<{rootAbs:string, split:boolean, dims:string[]}|null>}
 *          dims[0] is always the main root; extras are split dimension dirs.
 */
async function detectWorldRoot(extractedDir) {
  let queue = [path.resolve(extractedDir)];
  let found = null;

  while (queue.length && !found) {
    const next = [];
    const candidates = [];
    for (const dir of queue) {
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      if (entries.some((e) => e.isFile() && e.name.toLowerCase() === 'level.dat')) {
        candidates.push(dir); // don't descend into a found world
        continue;
      }
      for (const e of entries) {
        if (e.isDirectory() && !e.isSymbolicLink()) next.push(path.join(dir, e.name));
      }
    }
    if (candidates.length) {
      // Prefer a candidate that isn't itself a Bukkit dimension dir.
      found = candidates.find((c) => !isDimName(path.basename(c))) || candidates[0];
    }
    queue = next;
  }
  if (!found) return null;

  const dims = [found];
  let split = false;
  if (found !== path.resolve(extractedDir)) {
    const base = path.basename(found);
    const parent = path.dirname(found);
    for (const suffix of DIM_SUFFIXES) {
      const sibling = path.join(parent, base + suffix);
      try {
        if ((await fsp.stat(sibling)).isDirectory()) {
          dims.push(sibling);
          split = true;
        }
      } catch {
        /* no such sibling */
      }
    }
  }
  return { rootAbs: found, split, dims };
}

// ---------------------------------------------------------------------------
// Import (upload) into the library

/**
 * Import an uploaded world archive (.zip / .mcworld / .tar / .tar.gz) into the
 * library: extract to tmp, detect the world root, normalize into a fresh zip
 * under library/worlds, hash, and record a library_files row.
 */
async function importArchive(
  uploadPath,
  { name = '', originalName = '', actor = 'system', flavor = null, source = 'upload', onProgress = () => {} } = {}
) {
  const stat = await fsp.stat(uploadPath).catch(() => null);
  if (!stat || !stat.isFile()) throw httpError(400, 'Upload not found. Try again.');

  // Free-space preflight: extraction + re-zip can need ~3x the archive size.
  const { free } = await indexer.diskFree();
  if (free < stat.size * 3) {
    throw httpError(507, `Not enough disk space to import this world (~${humanBytes(stat.size * 3)} needed).`);
  }

  const tmpDir = dataPath('tmp', `world-import-${nanoid(6)}`);
  const zipTmp = dataPath('tmp', `world-norm-${nanoid(6)}.zip`);
  await fsp.mkdir(tmpDir, { recursive: true });

  try {
    onProgress({ stage: 'extract' });
    const links = await extractArchive(uploadPath, tmpDir, originalName);

    const detected = await detectWorldRoot(tmpDir);
    if (!detected) {
      throw httpError(400, "No level.dat found. This doesn't look like a Minecraft world.");
    }

    const mcVersion = readLevelVersion(path.join(detected.rootAbs, 'level.dat'));

    onProgress({ stage: 'pack' });
    await zipWorld(zipTmp, detected.rootAbs, detected.dims.slice(1));

    const worldName =
      (name || '').trim() ||
      path.basename(originalName || '', path.extname(originalName || '')) ||
      path.basename(detected.rootAbs) ||
      'Imported world';

    const row = await addZipToLibrary(zipTmp, {
      name: worldName,
      actor,
      worldSource: source,
      worldFlavor: flavor,
      mcVersion,
      split: detected.split,
    });
    return { ...row, leftOut: leftOutNote(links) };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(zipTmp, { force: true }).catch(() => {});
    await fsp.rm(uploadPath, { force: true }).catch(() => {});
  }
}

/** Move a finished world zip into library/worlds + insert the DB row (dedup by hash). */
async function addZipToLibrary(zipAbs, { name, actor, worldSource, worldFlavor, mcVersion, split }) {
  const sha256 = await sha256File(zipAbs);
  const existing = db.get("SELECT * FROM library_files WHERE sha256 = ? AND category = 'world'", sha256);
  if (existing) {
    await fsp.rm(zipAbs, { force: true });
    return existing;
  }

  const filename = `${sanitizeFilename(name)}.zip`;
  const relPath = `${library.CATEGORY_DIR.world}/${sha256.slice(0, 8)}-${filename}`;
  await fsp.mkdir(path.dirname(dataPath(relPath)), { recursive: true });
  await moveFile(zipAbs, dataPath(relPath));
  const size = (await fsp.stat(dataPath(relPath))).size;

  const id = `lib_${nanoid(8)}`;
  db.run(
    `INSERT INTO library_files (id, category, name, filename, rel_path, sha256, size_bytes,
       platform, version, mc_versions_json, loaders_json, world_source, world_flavor)
     VALUES (?, 'world', ?, ?, ?, ?, ?, 'upload', ?, ?, '[]', ?, ?)`,
    id,
    name,
    filename,
    relPath,
    sha256,
    size,
    mcVersion || null,
    JSON.stringify(mcVersion ? [mcVersion] : []),
    worldSource || 'upload',
    worldFlavor || null
  );
  recordEvent({
    actor,
    type: 'world-library-added',
    summary: `World added to library: ${name} (${humanBytes(size)}).`,
    details: { id, sha256, sizeBytes: size, split: Boolean(split), mcVersion: mcVersion || null, source: worldSource },
  });
  indexer.scheduleScan();
  return db.get('SELECT * FROM library_files WHERE id = ?', id);
}

// ---------------------------------------------------------------------------
// Extract from a server (consistent snapshot)

/**
 * Snapshot one world of a server (plus Bukkit-split dims) into the library: `world`, or
 * the active one without it. Works while the server runs - wraps the copy in
 * save-off/save-all/save-on, whichever world it is (see withPausedSaves).
 */
async function extractFromServerImpl(serverId, { world = '', name = '', actor = 'system' } = {}) {
  const server = mustServer(serverId);
  if (world) await mustServerWorld(serverId, world);
  const level = world || activeLevelName(server);
  const dims = serverWorldDims(serverId, level);
  if (!fs.existsSync(path.join(dims[0], 'level.dat'))) {
    throw httpError(404, `World "${level}" has no level.dat yet. Start the server once so it generates the world.`);
  }

  const worldBytes = await dirsSize(dims);
  const { free } = await indexer.diskFree();
  if (free < worldBytes * 2.2) {
    throw httpError(507, `Not enough disk space to snapshot this world (~${humanBytes(worldBytes * 2.2)} needed).`);
  }

  const releaseReservation = indexer.reserveDiskSpace(worldBytes);
  const running = await isRunning(serverId);
  const tmpDir = dataPath('tmp', `world-snap-${nanoid(6)}`);
  const zipTmp = dataPath('tmp', `world-snap-${nanoid(6)}.zip`);
  const links = [];
  await fsp.mkdir(tmpDir, { recursive: true });

  try {
    // Consistent copy: pause saves, flush, copy to tmp, resume - then zip at leisure.
    await withPausedSaves(
      serverId,
      running,
      async () => {
        for (const dim of dims) {
          links.push(...(await copyTree(dim, path.join(tmpDir, path.basename(dim)))));
        }
      },
      actor
    );

    const mainCopy = path.join(tmpDir, level);
    const dimCopies = dims.slice(1).map((d) => path.join(tmpDir, path.basename(d)));
    await zipWorld(zipTmp, mainCopy, dimCopies);

    const mcVersion =
      readLevelVersion(path.join(mainCopy, 'level.dat')) ||
      (server.mc_version !== 'LATEST' && server.mc_version !== 'SNAPSHOT' ? server.mc_version : null);

    const row = await addZipToLibrary(zipTmp, {
      name: (name || '').trim() || `${server.display_name} - ${level}`,
      actor,
      worldSource: `extract:${serverId}`,
      worldFlavor: server.type,
      mcVersion,
      split: dims.length > 1,
    });
    recordEvent({
      serverId,
      actor,
      type: 'world-extracted',
      summary: withNote(`World "${level}" saved to library as "${row.name}" (${humanBytes(row.size_bytes)}).`, links),
      details: { libraryId: row.id, level, sizeBytes: row.size_bytes, running },
    });
    return { ...row, leftOut: leftOutNote(links) };
  } finally {
    releaseReservation();
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(zipTmp, { force: true }).catch(() => {});
  }
}

// Guarded under the shared per-server op lock so a snapshot can't interleave
// with a concurrent restore/install of the same server (the source world is
// live while `withPausedSaves` runs).
const extractFromServer = guardOp('extract', extractFromServerImpl);

// ---------------------------------------------------------------------------
// Per-server world listing

/**
 * Scan a server dir for worlds (top-level dirs containing level.dat), grouping
 * Bukkit-split dims under their main world and marking the active one.
 * By default sizes come from a live recursive walk (for one-off ops like
 * duplicate/extract); pass `{ sizesFromIndex: true }` on page-render paths so
 * they reuse the storage index instead of stat-ing every region file.
 * @returns [{name, active, dims:[names], sizeBytes, seed}]
 */
async function listServerWorlds(serverId, { sizesFromIndex = false } = {}) {
  const server = mustServer(serverId);
  const base = dataPath('servers', serverId);
  const level = activeLevelName(server);
  const props = readProps(serverId);

  let entries;
  try {
    entries = await fsp.readdir(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirNames = new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name));
  const withLevelDat = [...dirNames].filter((n) => fs.existsSync(path.join(base, n, 'level.dat')));

  // A dir is a split dim (not its own world) when its base world also exists.
  const mains = withLevelDat.filter((n) => {
    const m = dimBase(n);
    return !(m && dirNames.has(m) && withLevelDat.includes(m));
  });

  const worlds = [];
  for (const main of mains) {
    const dimNames = [main, ...DIM_SUFFIXES.map((s) => main + s).filter((d) => dirNames.has(d))];
    // Same measure the storage breakdown bar uses (indexer.sizeOf) on index
    // renders, so the two numbers can't disagree - only the level.dat probe and
    // server.properties read stay live there.
    const sizeBytes = sizesFromIndex
      ? dimNames.reduce((sum, d) => sum + indexer.sizeOf(`servers/${serverId}/${d}`), 0)
      : await dirsSize(dimNames.map((d) => path.join(base, d)));
    const active = main === level;
    worlds.push({
      name: main,
      active,
      dims: dimNames,
      sizeBytes,
      seed: active ? props.get('level-seed') || null : null,
    });
  }
  worlds.sort((a, b) => b.active - a.active || a.name.localeCompare(b.name));
  return worlds;
}

/** Refuse a name that isn't one of the worlds this server lists: a dimension, a link and any other folder aren't. */
async function mustServerWorld(serverId, worldName) {
  checkWorldName(worldName);
  const all = await listServerWorlds(serverId, { sizesFromIndex: true });
  if (!all.some((w) => w.name === worldName)) throw httpError(404, `No world named "${worldName}" on this server.`);
}

// ---------------------------------------------------------------------------
// Install from library

/** Compat warnings for installing library world `libraryId` into `serverId`. */
function installWarnings(libraryId, serverId) {
  const lib = mustLibWorld(libraryId);
  const server = mustServer(serverId);
  return compatWarnings({ flavor: lib.world_flavor, version: lib.version }, server);
}

function compatWarnings(world, server) {
  const warnings = [];
  if (world.flavor && familyOf(world.flavor) !== familyOf(server.type)) {
    warnings.push(
      `This world came from a ${flavorLabel(world.flavor)} server but the target runs ${flavorLabel(server.type)}. ` +
        'Loader- or plugin-specific data (custom dimensions, plugin files) may not load.'
    );
  }
  const target = server.mc_version;
  if (world.version && target && target !== 'LATEST' && target !== 'SNAPSHOT' && world.version !== target) {
    if (compareVersions(world.version, target) > 0) {
      warnings.push(
        `The world was last played on Minecraft ${world.version} but this server runs ${target}. ` +
          'Minecraft cannot downgrade worlds safely, so expect corruption or a refusal to load.'
      );
    } else {
      warnings.push(
        `Version differs: world ${world.version} → server ${target}. The world will be upgraded on first load and cannot be downgraded afterwards.`
      );
    }
  }
  return warnings;
}

async function assertCanReplace(serverId) {
  if (await isRunning(serverId)) {
    throw httpError(
      409,
      'Stop the server before replacing its active world. Swapping it while running would corrupt the save.'
    );
  }
}

/** What "replace" would take the place of on this server, for the question before it; null when it has no world yet. */
async function worldToReplace(serverId) {
  const server = mustServer(serverId);
  await assertCanReplace(serverId);
  const world = activeLevelName(server);
  return fs.existsSync(serverWorldDims(serverId, world)[0]) ? { world, server: server.display_name } : null;
}

/**
 * Install a library world into a server.
 * mode 'replace': requires the server stopped; safety backup, then the active
 *                 world dirs are replaced in place (level-name unchanged).
 * mode 'alongside': extracts under `newName` next to existing worlds - switch
 *                   with activateWorld later. Safe while running.
 */
async function installToServerImpl(libraryId, serverId, { mode = 'replace', newName = '', actor = 'system' } = {}) {
  const lib = mustLibWorld(libraryId);
  const server = mustServer(serverId);
  const warnings = compatWarnings({ flavor: lib.world_flavor, version: lib.version }, server);

  // Disk-growing op: reserve the archive's REAL uncompressed size, not a guess
  // from the compressed zip. Minecraft region files compress past 2:1, so
  // sizing on compressed×2 gave sparse worlds no protection and ENOSPC after
  // the old dims were removed left the active world partially missing.
  const libZipPath = dataPath(lib.rel_path);
  const libZipStat = await fsp.stat(libZipPath).catch(() => null);
  if (!libZipStat) throw httpError(404, `Library world archive is missing on disk: ${lib.filename}`);
  const uncompressedBytes = await zipUncompressedBytes(libZipPath).catch(() => libZipStat.size * 4);
  indexer.assertUnderQuota(server, uncompressedBytes);
  // The new world is extracted whole before the live one is touched, so the old
  // world's bytes stay on disk the whole time, next to the safety backup: budget
  // for both, same as restoreBackupImpl's safetyBytes in backups.js.
  const existingBytes = mode === 'replace' ? indexer.sizeOf(`servers/${serverId}`) || 0 : 0;
  const neededBytes = uncompressedBytes + existingBytes;
  const { free } = await indexer.diskFree();
  const { free: serversFree } = await indexer.diskFree('servers');
  if (free < neededBytes * 1.1 || serversFree < uncompressedBytes * 1.1) {
    throw httpError(507, `Not enough disk space to install this world (~${humanBytes(neededBytes * 1.1)} needed).`);
  }

  let targetLevel;
  if (mode === 'replace') {
    await assertCanReplace(serverId);
    targetLevel = activeLevelName(server);
    serverWorldDims(serverId, targetLevel); // refuses a name that leads out of the server's folder
    const { createBackupUnguarded } = require('./backups');
    // Already inside the 'install' op lock - the guarded form would 409 against it.
    await createBackupUnguarded(serverId, {
      reason: 'manual',
      actor,
      note: `Safety backup before installing world "${lib.name}"`,
    });
  } else {
    targetLevel = sanitizeWorldName(newName || lib.name);
    if (['', ...DIM_SUFFIXES].some((suffix) => fs.existsSync(dataPath('servers', serverId, targetLevel + suffix)))) {
      throw httpError(409, `A world named "${targetLevel}" already exists on this server. Pick another name.`);
    }
  }

  // Extracted next to the live world, never in data/tmp: that can be another disk,
  // and a copy between disks can be cut off halfway (see worldSwap.js).
  fs.mkdirSync(dataPath('servers', serverId), { recursive: true });
  const { dir: installDir, fresh, old } = worldSwap.openInstall(dataPath('servers', serverId));
  let replacedBytes;
  // Reserved for the same reason as backups.js's createBackup/restoreBackup:
  // stop a second concurrent disk-growing op from passing its own preflight
  // against the same real free bytes this extraction is about to consume.
  const releaseReservation = indexer.reserveDiskSpace(uncompressedBytes);
  try {
    const unpacked = path.join(installDir, 'unpacked');
    await fsp.mkdir(unpacked);
    // Lift the extractor's default decompression-bomb cap to the archive's own
    // real total (already known above) - same reasoning as backups.js's
    // restoreBackupImpl for a self-generated archive that legitimately exceeds it.
    await extractZip(libZipPath, unpacked, { maxBytes: Math.max(MAX_EXTRACT_BYTES, uncompressedBytes) });

    await fsp.mkdir(path.join(fresh, targetLevel));
    for (const e of await fsp.readdir(unpacked, { withFileTypes: true })) {
      const dim = e.isDirectory() && DIM_SUFFIXES.find((suffix) => isDimName(e.name) && e.name.endsWith(suffix));
      await fsp.rename(
        path.join(unpacked, e.name),
        dim ? path.join(fresh, targetLevel + dim) : path.join(fresh, targetLevel, e.name)
      );
    }

    // The old Nether and End go too, even when the new world comes without them:
    // they belong to the world that is being replaced.
    const names =
      mode === 'replace' ? ['', ...DIM_SUFFIXES].map((suffix) => targetLevel + suffix) : await fsp.readdir(fresh);
    worldSwap.swapIn(installDir, names);
    replacedBytes = await dirSize(old);
  } finally {
    releaseReservation();
    await worldSwap.closeInstall(installDir);
  }

  const sizeBytes = await dirsSize(serverWorldDims(serverId, targetLevel));
  recordEvent({
    serverId,
    actor,
    type: 'world-installed',
    summary: `World "${lib.name}" installed as "${targetLevel}" (${mode}, ${humanBytes(sizeBytes)}).`,
    details: { libraryId, mode, installedAs: targetLevel, sizeBytes, replacedBytes, warnings },
  });
  logger.info('Installed a world onto a server.', { serverId, actor, installedAs: targetLevel, mode, sizeBytes });
  indexer.scheduleScan();
  return { installedAs: targetLevel, mode, warnings, sizeBytes };
}

// Guarded under the shared per-server op lock (keyed on serverId, the 2nd
// arg here) so it can't interleave with a concurrent start/stop/recreate/
// delete/restore/another world op - the 'replace' mode's isRunning() check
// above and its destructive directory work must be atomic with respect to
// those, or a start landing in between corrupts the live world.
const installToServer = guardOp('install', installToServerImpl, (_libraryId, serverId) => serverId);

/** Warnings for a server→server copy (source world flavor/version vs target) of `world`, or of the active one. */
function copyWarnings(sourceServerId, targetServerId, world = '') {
  const source = mustServer(sourceServerId);
  const target = mustServer(targetServerId);
  const level = world || activeLevelName(source);
  const version =
    readLevelVersion(dataPath('servers', sourceServerId, level, 'level.dat')) ||
    (source.mc_version !== 'LATEST' && source.mc_version !== 'SNAPSHOT' ? source.mc_version : null);
  return compatWarnings({ flavor: source.type, version }, target);
}

/**
 * Copy `world`, or the active one without it, from one server to another via the
 * library machinery: snapshot source (works while running) → install into target.
 */
async function copyBetweenServersImpl(
  sourceServerId,
  targetServerId,
  { world = '', mode = 'replace', newName = '', actor = 'system' } = {}
) {
  const source = mustServer(sourceServerId);
  const target = mustServer(targetServerId);
  if (sourceServerId === targetServerId)
    throw httpError(400, 'Source and target are the same server. Use Duplicate instead.');

  const level = world || activeLevelName(source);
  // Snapshot the source under its own op lock (the guarded extractFromServer)
  // so a concurrent restore of the SOURCE can't race the consistent copy...
  const row = await extractFromServer(sourceServerId, {
    world,
    name: `${source.display_name}: ${level} → ${target.display_name} (copy)`,
    actor,
  });
  // ... then install into the target. The guarded installToServer would 409
  // against our own 'copy' lock on the target, so call the impl directly
  // (this whole function already holds the target's op lock end-to-end).
  const result = await installToServerImpl(row.id, targetServerId, { mode, newName, actor });
  recordEvent({
    serverId: targetServerId,
    actor,
    type: 'world-copied',
    summary: `World "${level}" copied from ${source.display_name} as "${result.installedAs}" (${humanBytes(result.sizeBytes)}, ${mode}).`,
    details: { sourceServerId, world: level, libraryId: row.id, ...result },
  });
  return { library: row, ...result, leftOut: row.leftOut };
}

// Guarded on the TARGET server for the whole snapshot+install: a concurrent
// restore/duplicate of the target can't interleave with the destructive
// replace-mode swap at the end.
const copyBetweenServers = guardOp('copy', copyBetweenServersImpl, (_sourceServerId, targetServerId) => targetServerId);

// ---------------------------------------------------------------------------
// Duplicate / rename / activate / reset / delete

/** Fork a copy of a world within the same server (consistent while running). */
async function duplicateWorldImpl(serverId, worldName, { actor = 'system' } = {}) {
  const server = mustServer(serverId);
  checkWorldName(worldName);
  const dims = serverWorldDims(serverId, worldName);
  if (!fs.existsSync(dims[0])) throw httpError(404, `No world named "${worldName}" on this server.`);

  let copyName = `${worldName}-copy`;
  for (let i = 2; fs.existsSync(dataPath('servers', serverId, copyName)); i++) copyName = `${worldName}-copy${i}`;

  const sizeBytes = await dirsSize(dims);
  indexer.assertUnderQuota(server, sizeBytes);
  const { free } = await indexer.diskFree();
  if (free < sizeBytes * 1.1)
    throw httpError(507, `Not enough disk space to duplicate (~${humanBytes(sizeBytes)} needed).`);

  const running = await isRunning(serverId);
  const releaseReservation = indexer.reserveDiskSpace(sizeBytes);
  const links = [];
  try {
    await withPausedSaves(
      serverId,
      running,
      async () => {
        for (const dim of dims) {
          const suffix = path.basename(dim).slice(worldName.length);
          links.push(...(await copyTree(dim, dataPath('servers', serverId, copyName + suffix))));
        }
      },
      actor
    );
  } finally {
    releaseReservation();
  }

  recordEvent({
    serverId,
    actor,
    type: 'world-duplicated',
    summary: withNote(`World "${worldName}" duplicated as "${copyName}" (${humanBytes(sizeBytes)}).`, links),
    details: { worldName, copyName, sizeBytes },
  });
  indexer.scheduleScan();
  return { name: copyName, sizeBytes, leftOut: leftOutNote(links) };
}

// Guarded so two concurrent duplicates can't both pick the same "-copy" name
// and fsp.cp into each other, or race a restore of this server.
const duplicateWorld = guardOp('duplicate', duplicateWorldImpl);

/** Rename a world (server must be stopped); updates level-name/LEVEL when active. */
async function renameWorldImpl(serverId, worldName, newName, { actor = 'system' } = {}) {
  const server = mustServer(serverId);
  checkWorldName(worldName);
  const clean = sanitizeWorldName(newName);
  if (await isRunning(serverId)) throw httpError(409, 'Stop the server before renaming worlds.');
  const dims = serverWorldDims(serverId, worldName);
  if (!fs.existsSync(dims[0])) throw httpError(404, `No world named "${worldName}" on this server.`);
  if (fs.existsSync(dataPath('servers', serverId, clean))) {
    throw httpError(409, `A world named "${clean}" already exists on this server.`);
  }

  for (const dim of dims) {
    const suffix = path.basename(dim).slice(worldName.length);
    await moveEntry(dim, dataPath('servers', serverId, clean + suffix));
  }

  const wasActive = worldName === activeLevelName(server);
  if (wasActive) setActiveLevel(server, clean, { actor });

  recordEvent({
    serverId,
    actor,
    type: 'world-renamed',
    summary: `World "${worldName}" renamed to "${clean}"${wasActive ? ' (active world, level-name updated)' : ''}.`,
    details: { from: worldName, to: clean, wasActive },
  });
  return { name: clean, wasActive };
}

const renameWorld = guardOp('rename', renameWorldImpl);

/** Make a world the active one (sets level-name / LEVEL). Server must be stopped. */
async function activateWorldImpl(serverId, worldName, { actor = 'system' } = {}) {
  const server = mustServer(serverId);
  checkWorldName(worldName);
  if (await isRunning(serverId)) throw httpError(409, 'Stop the server before switching worlds.');
  if (!fs.existsSync(dataPath('servers', serverId, worldName, 'level.dat'))) {
    throw httpError(404, `No world named "${worldName}" on this server.`);
  }
  const previous = activeLevelName(server);
  if (previous === worldName) return { active: worldName, changed: false };
  // A world from a newer version can't be opened by this server.
  const next = { ...server, env: { ...server.env, LEVEL: worldName } };
  await require('./versionChange').assertNotOlder(next, server);
  setActiveLevel(server, worldName, { actor });
  recordEvent({
    serverId,
    actor,
    type: 'world-activated',
    summary: `Active world switched: "${previous}" → "${worldName}".`,
    details: { from: previous, to: worldName },
  });
  return { active: worldName, changed: true };
}

const activateWorld = guardOp('activate', activateWorldImpl);

const LEVEL_TYPES = new Set(['DEFAULT', 'FLAT', 'LARGEBIOMES', 'AMPLIFIED']);

/**
 * Reset (re-roll) the active world: optional auto-backup, delete its dirs, and
 * regenerate on next start with full control over the seed and world type.
 *   seedMode: 'keep'   → reuse the current seed (server.properties → level.dat)
 *             'random' → clear the seed for a fresh random world (default)
 *             'custom' → use the provided seed (numbers or text both work)
 *   levelType: '' keeps the current type, else DEFAULT/FLAT/LARGEBIOMES/AMPLIFIED
 *   backup:   take a safety backup first (default true)
 * Server must be stopped.
 */
async function resetWorldImpl(
  serverId,
  { seedMode = 'random', seed = '', levelType = '', backup = true, actor = 'system' } = {}
) {
  const server = mustServer(serverId);
  if (await isRunning(serverId)) throw httpError(409, 'Stop the server before resetting the world.');
  const level = activeLevelName(server);
  const dims = serverWorldDims(serverId, level);
  if (!fs.existsSync(dims[0])) throw httpError(404, `World "${level}" does not exist yet. Nothing to reset.`);

  // Resolve the seed to apply (null → cleared → Minecraft picks a random one).
  let newSeed = null;
  if (seedMode === 'keep') {
    newSeed = readProps(serverId).get('level-seed') || readLevelSeed(path.join(dims[0], 'level.dat')) || null;
  } else if (seedMode === 'custom') {
    newSeed = String(seed || '').trim() || null;
  }
  const applyType = LEVEL_TYPES.has(levelType) ? levelType : '';

  if (backup) {
    const { createBackupUnguarded } = require('./backups');
    // Already inside the 'reset' op lock - the guarded form would 409 against it.
    await createBackupUnguarded(serverId, {
      reason: 'pre-restore',
      actor,
      note: `Safety backup before resetting world "${level}"`,
    });
  }

  const freedBytes = await dirsSize(dims);
  for (const dim of dims) await fsp.rm(dim, { recursive: true, force: true });

  // Persist the seed in server.properties + the SEED env var (itzg applies SEED
  // to level-seed on start); world type rides on the LEVEL_TYPE env the same way.
  const env = { ...server.env };
  if (newSeed) {
    setProp(serverId, 'level-seed', String(newSeed));
    env.SEED = String(newSeed);
  } else {
    setProp(serverId, 'level-seed', '');
    delete env.SEED;
  }
  if (applyType) env.LEVEL_TYPE = applyType;
  if (JSON.stringify(env) !== JSON.stringify(server.env)) {
    require('./servers').updateServer(serverId, { env }, { actor });
  }

  const seedNote =
    seedMode === 'keep'
      ? newSeed
        ? `keeping seed ${newSeed}`
        : 'seed could not be read - a new random seed will be used'
      : newSeed
        ? `with seed ${newSeed}`
        : 'with a new random seed';
  recordEvent({
    serverId,
    actor,
    type: 'world-reset',
    summary: `World "${level}" reset ${seedNote}${applyType ? `, type ${applyType}` : ''} (${humanBytes(freedBytes)} cleared).`,
    details: {
      level,
      seedMode,
      seed: newSeed ? String(newSeed) : null,
      levelType: applyType || null,
      backup,
      freedBytes,
    },
  });
  logger.info('Reset a world.', { serverId, actor, level, seedMode, freedBytes });
  indexer.scheduleScan();
  return {
    level,
    seedMode,
    keptSeed: seedMode === 'keep' && newSeed ? String(newSeed) : null,
    seed: newSeed ? String(newSeed) : null,
    levelType: applyType || null,
    freedBytes,
  };
}

const resetWorld = guardOp('reset', resetWorldImpl);

/** Delete a non-active world from a server. Returns freed bytes. */
async function deleteServerWorldImpl(serverId, worldName, { actor = 'system' } = {}) {
  const server = mustServer(serverId);
  checkWorldName(worldName);
  if (worldName === activeLevelName(server)) {
    throw httpError(409, 'This is the active world. Activate another world first, or use Reset to regenerate it.');
  }
  const dims = serverWorldDims(serverId, worldName);
  if (!fs.existsSync(dims[0])) throw httpError(404, `No world named "${worldName}" on this server.`);
  const freedBytes = await dirsSize(dims);
  for (const dim of dims) await fsp.rm(dim, { recursive: true, force: true });
  recordEvent({
    serverId,
    actor,
    type: 'world-deleted',
    summary: `World "${worldName}" deleted (${humanBytes(freedBytes)} freed).`,
    details: { worldName, freedBytes },
  });
  logger.info('Deleted a world from a server.', { serverId, actor, worldName, freedBytes });
  indexer.scheduleScan();
  return { freedBytes };
}

// Delete can rm -rf a whole world inside the server dir tree, so it must never
// interleave with a backup/restore/install that is zipping or swapping the same
// tree - guard it like every other world mutation.
const deleteServerWorld = guardOp('delete-world', deleteServerWorldImpl);

// ---------------------------------------------------------------------------
// Downloads

/**
 * Zip a server world into ./data/tmp for a one-off download (consistent
 * snapshot while running). Caller must delete absPath when done sending.
 */
async function prepareWorldDownloadImpl(serverId, worldName, { actor = 'system' } = {}) {
  const server = mustServer(serverId);
  checkWorldName(worldName);
  const dims = serverWorldDims(serverId, worldName);
  if (!fs.existsSync(dims[0])) throw httpError(404, `No world named "${worldName}" on this server.`);

  const sizeBytes = await dirsSize(dims);
  const { free } = await indexer.diskFree();
  if (free < sizeBytes * 1.2)
    throw httpError(507, `Not enough disk space to stage the download (~${humanBytes(sizeBytes)} needed).`);

  const running = await isRunning(serverId);
  const zipAbs = dataPath('tmp', `world-dl-${nanoid(6)}.zip`);
  const links = await withPausedSaves(serverId, running, () => zipWorld(zipAbs, dims[0], dims.slice(1)), actor);
  const size = (await fsp.stat(zipAbs)).size;
  recordEvent({
    serverId,
    actor,
    type: 'world-downloaded',
    summary: withNote(`World "${worldName}" downloaded (${humanBytes(size)}).`, links),
    details: { worldName, sizeBytes: size },
  });
  return {
    absPath: zipAbs,
    filename: `${sanitizeFilename(server.display_name)}-${sanitizeFilename(worldName)}.zip`,
    size,
  };
}

// Guarded so a download's save-pause/zip can't interleave with a concurrent
// restore/duplicate of the same world.
const prepareWorldDownload = guardOp('download', prepareWorldDownloadImpl);

// ---------------------------------------------------------------------------
// Library listing / delete

/** All library worlds mapped for the UI (friendly source labels, compat info). */
/** @param {{ visibleServerIds?: Set<string> | null }} [opts] hide source-server names the caller may not see */
function libraryWorlds({ visibleServerIds = null } = {}) {
  const rows = db.all("SELECT * FROM library_files WHERE category = 'world' ORDER BY created_at DESC");
  // One lookup per extract-source server, not one per library row (batched).
  const extractSids = [
    ...new Set(
      rows
        .map((r) => r.world_source)
        .filter((s) => s && s.startsWith('extract:'))
        .map((s) => s.slice('extract:'.length))
    ),
  ];
  const names = new Map();
  if (extractSids.length > 0) {
    for (const s of db.all(
      'SELECT id, display_name FROM servers WHERE id IN (SELECT value FROM json_each(?))',
      JSON.stringify(extractSids)
    )) {
      names.set(s.id, s.display_name);
    }
  }
  return rows.map((row) => {
    let source = 'Imported';
    let sourceKind = 'import';
    if (row.world_source === 'upload') {
      source = 'Uploaded';
      sourceKind = 'upload';
    } else if (row.world_source && row.world_source.startsWith('extract:')) {
      const sid = row.world_source.slice('extract:'.length);
      const visible = !visibleServerIds || visibleServerIds.has(sid);
      source = visible ? `Extracted from ${names.get(sid) || sid}` : 'Extracted from a server';
      sourceKind = 'extract';
    }
    return {
      id: row.id,
      name: row.name,
      filename: row.filename,
      source,
      sourceKind,
      flavor: row.world_flavor ? flavorLabel(row.world_flavor) : null,
      mcVersion: row.version || null,
      size: row.size_bytes,
      created: (row.created_at || '').slice(0, 16),
      // created_at is SQLite datetime('now') - UTC without a zone marker.
      // Epoch ms lets the frontend format in the viewer's locale/timezone.
      createdMs: (() => {
        const ms = Date.parse(String(row.created_at || '').replace(' ', 'T') + 'Z');
        return Number.isFinite(ms) ? ms : null;
      })(),
      hash: row.sha256.slice(0, 10),
    };
  });
}

/** Delete a library world archive (delegates to the shared library service). */
async function deleteLibraryWorld(id, { actor = 'system' } = {}) {
  mustLibWorld(id);
  return library.deleteLibraryFile(id, { actor });
}

// ---------------------------------------------------------------------------
// server.properties + level helpers

/**
 * Active level name: LEVEL env wins, then server.properties, then 'world'.
 * A name that isn't a folder inside the server's own counts as not set.
 */
function activeLevelName(server) {
  const name = (server.env && server.env.LEVEL) || readProps(server.id).get('level-name') || 'world';
  const inside = path.posix.normalize(String(name).replaceAll('\\', '/'));
  return inside === '.' || inside === '..' || inside.startsWith('../') || path.isAbsolute(name) ? 'world' : name;
}

/** Parse server.properties into a Map (empty when missing). */
function readProps(serverId) {
  const map = new Map();
  try {
    const text = fs.readFileSync(dataPath('servers', serverId, 'server.properties'), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq > 0) map.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
    }
  } catch {
    /* fresh server */
  }
  return map;
}

/** Set one server.properties key atomically (create the file when missing). */
function setProp(serverId, key, value) {
  const file = dataPath('servers', serverId, 'server.properties');
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    /* create fresh */
  }
  const re = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=.*$`, 'm');
  // A replacer function, not a string: in a replacement STRING `$&`, `$1`, `$$`
  // are patterns, so a level name like "base$&2" would be rewritten on save.
  const line = `${key}=${value}`;
  if (re.test(text)) text = text.replace(re, () => line);
  else text += `${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`;
  const tmp = dataPath('servers', serverId, 'server.properties.tmp');
  fs.mkdirSync(dataPath('servers', serverId), { recursive: true });
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** Point the server at a new level: property always, LEVEL env when present. */
function setActiveLevel(server, levelName, { actor }) {
  setProp(server.id, 'level-name', levelName);
  if (server.env && server.env.LEVEL !== undefined) {
    require('./servers').updateServer(server.id, { env: { ...server.env, LEVEL: levelName } }, { actor });
  }
  // Keep BlueMap (if enabled) pointed at whichever world is actually active -
  // otherwise a rename/switch after enabling the map silently breaks it again.
  const mapService = require('./map');
  if (mapService.getMapConfig(server.id).enabled) mapService.writeMapConfigs(server.id);
}

/**
 * Existing dim dirs for a world: [main, main_nether?, main_the_end?] (absolute). The
 * active world's name comes from server.properties, which anyone who may edit files can
 * set, so it is confined to the server's folder: "../../backups/_panel" is not a world.
 */
function serverWorldDims(serverId, worldName) {
  const base = dataPath('servers', serverId);
  const main = safeJoin(base, worldName);
  const dims = [main];
  for (const suffix of DIM_SUFFIXES) {
    const sibling = safeJoin(base, worldName + suffix);
    if (fs.existsSync(sibling)) dims.push(sibling);
  }
  return dims;
}

function isDimName(name) {
  return DIM_SUFFIXES.some((s) => name.endsWith(s) && name.length > s.length);
}

/** 'world_nether' -> 'world', null when not a dim name. */
function dimBase(name) {
  for (const suffix of DIM_SUFFIXES) {
    if (name.endsWith(suffix) && name.length > suffix.length) return name.slice(0, -suffix.length);
  }
  return null;
}

// ---------------------------------------------------------------------------
// level.dat best-effort NBT scans (no NBT dependency - gzip + tag-pattern scan)

/** Read the MC version name ("1.21.5") out of level.dat, or null. */
function readLevelVersion(levelDatAbs) {
  const buf = readLevelBuffer(levelDatAbs);
  return buf && levelVersionIn(buf);
}

/** The same for a level.dat that is not a file here (one inside a backup). @param {Buffer} raw as stored */
function levelVersionOf(raw) {
  return levelVersionIn(unpackLevel(raw));
}

/** @param {Buffer} buf */
function levelVersionIn(buf) {
  // NBT string tag: 0x08, name length (2B BE) = 4, "Name", value length (2B BE), value
  const needle = Buffer.from('080004' + Buffer.from('Name').toString('hex'), 'hex');
  let idx = buf.indexOf(needle);
  while (idx !== -1) {
    const lenOff = idx + needle.length;
    if (lenOff + 2 <= buf.length) {
      const len = buf.readUInt16BE(lenOff);
      const value = buf.slice(lenOff + 2, lenOff + 2 + len).toString('utf8');
      if (/^\d+\.\d+|^\d{2}w\d{2}[a-z]/.test(value)) return value;
    }
    idx = buf.indexOf(needle, idx + 1);
  }
  return null;
}

/** Read the world seed out of level.dat (RandomSeed or WorldGenSettings.seed), or null. */
function readLevelSeed(levelDatAbs) {
  const buf = readLevelBuffer(levelDatAbs);
  if (!buf) return null;
  // NBT long tag: 0x04, name length (2B BE), name, 8-byte BE value
  for (const name of ['RandomSeed', 'seed']) {
    const needle = Buffer.concat([Buffer.from([0x04, 0x00, name.length]), Buffer.from(name, 'latin1')]);
    const idx = buf.indexOf(needle);
    if (idx !== -1 && idx + needle.length + 8 <= buf.length) {
      return buf.readBigInt64BE(idx + needle.length).toString();
    }
  }
  return null;
}

/** Read the world spawn (SpawnX/SpawnZ block coords) out of level.dat, or null. */
function readLevelSpawn(levelDatAbs) {
  const buf = readLevelBuffer(levelDatAbs);
  if (!buf) return null;
  // NBT int tag: 0x03, name length (2B BE), name, 4-byte BE value
  const readInt = (name) => {
    const needle = Buffer.concat([Buffer.from([0x03, 0x00, name.length]), Buffer.from(name, 'latin1')]);
    const idx = buf.indexOf(needle);
    if (idx === -1 || idx + needle.length + 4 > buf.length) return null;
    return buf.readInt32BE(idx + needle.length);
  };
  const x = readInt('SpawnX');
  const z = readInt('SpawnZ');
  if (x == null || z == null) return null;
  return { x, z };
}

const unpackLevel = (/** @type {Buffer} */ raw) => (raw[0] === 0x1f && raw[1] === 0x8b ? zlib.gunzipSync(raw) : raw);

function readLevelBuffer(levelDatAbs) {
  try {
    return unpackLevel(fs.readFileSync(levelDatAbs));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Archive plumbing

/** A history line, with what was left out behind it. */
function withNote(summary, links) {
  return links.length ? `${summary} ${leftOutNote(links)}` : summary;
}

/**
 * Zip a world: root contents at the top level, split dims as sibling dirs. Links are left
 * out: installing the zip would make a small file with the link's text of each. Resolves
 * to their names.
 */
function zipWorld(outFile, rootAbs, dimDirs = []) {
  return new Promise((resolve, reject) => {
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      fsp.rm(outFile, { force: true }).catch(() => {});
      reject(err);
    };
    const links = [];
    const output = fs.createWriteStream(outFile);
    const archive = new ZipArchive({ zlib: { level: 6 } });
    output.on('close', () => {
      done = true;
      resolve(links);
    });
    // 'error' on the write stream (ENOSPC/EACCES on the target) would otherwise
    // leave this promise unsettled forever and, with no listener, surface as an
    // uncaught exception. Clean up the partial file either way.
    output.on('error', fail);
    archive.on('error', fail);
    archive.pipe(output);
    archive.directory(rootAbs, false, withoutLinks(links, path.basename(rootAbs)));
    for (const dim of dimDirs) archive.directory(dim, path.basename(dim), withoutLinks(links, path.basename(dim)));
    archive.finalize();
  });
}

/**
 * Route an archive to the right extractor by magic bytes (zip/.mcworld, tar, tar.gz).
 * Resolves to the links that were left out.
 */
async function extractArchive(file, destDir, originalName = '') {
  const fd = await fsp.open(file, 'r');
  const head = Buffer.alloc(265);
  await fd.read(head, 0, 265, 0);
  await fd.close();

  const isZip = head[0] === 0x50 && head[1] === 0x4b;
  const isGzip = head[0] === 0x1f && head[1] === 0x8b;
  const isTar = head.slice(257, 262).toString('latin1') === 'ustar';

  const links = [];
  if (isZip) {
    await extractZip(file, destDir);
    return links;
  }
  if (isGzip || isTar || /\.tar$/i.test(originalName)) {
    // Size-check BEFORE extracting, as a separate header-only pass (tar.t
    // reads entry headers, not file content - cheap): a `filter` callback
    // that throws is NOT propagated as a rejection by node-tar (verified -
    // it escapes as an uncaught exception instead), which used to leave
    // extraction hung forever with a leaked tmp dir on an oversized archive.
    let tarTotal = 0;
    let tarEntries = 0;
    await tar.t({
      file,
      onentry: (entry) => {
        tarEntries++;
        tarTotal += entry.size || 0;
      },
    });
    if (tarEntries > MAX_EXTRACT_ENTRIES) {
      throw httpError(413, `Archive has too many entries (> ${MAX_EXTRACT_ENTRIES}).`);
    }
    if (tarTotal > MAX_EXTRACT_BYTES) {
      throw httpError(
        413,
        `Archive is too large uncompressed (> ${Math.round(MAX_EXTRACT_BYTES / 1024 ** 3)} GB), so it was not extracted (possible decompression bomb).`
      );
    }
    // node-tar sanitizes absolute paths and skips `..` entries by default;
    // this filter is defense in depth and only returns a boolean, never throws.
    await tar.x({
      file,
      cwd: destDir,
      filter: (p, entry) => {
        if (entry.type === 'SymbolicLink') links.push(p.replace(/^\.\//, ''));
        return entry.type !== 'SymbolicLink' && !p.split(/[\\/]/).includes('..');
      },
    });
    return links;
  }
  throw httpError(400, `That doesn't look like a zip or tar archive${originalName ? ` (${originalName})` : ''}.`);
}

// ---------------------------------------------------------------------------
// Small utilities

async function isRunning(serverId) {
  const info = await inspectStatus(serverId).catch(() => ({ exists: false }));
  return info.exists && ['running', 'starting', 'unhealthy'].includes(info.status);
}

async function dirsSize(absDirs) {
  let total = 0;
  // One walk at a time: each dirSize() already runs its own bounded pool.
  for (const dir of absDirs) total += await dirSize(dir);
  return total;
}

function sha256File(abs) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(abs)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

/** rename with cross-device fallback (tmp and servers share ./data, but be safe). */
async function moveFile(from, to) {
  try {
    await fsp.rename(from, to);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await fsp.copyFile(from, to);
    await fsp.rm(from, { force: true });
  }
}

async function moveEntry(from, to) {
  try {
    await fsp.rename(from, to);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await fsp.cp(from, to, { recursive: true });
    await fsp.rm(from, { recursive: true, force: true });
  }
}

/** Sum of every entry's uncompressed size: the real disk cost of installing a
 *  world archive, which the compressed zip size badly underestimates. */
function zipUncompressedBytes(zipPath, { maxBytes = MAX_EXTRACT_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (openErr, zip) => {
      if (openErr) return reject(openErr);
      let total = 0;
      const fail = (e) => {
        zip.close();
        reject(e);
      };
      zip.on('error', fail);
      zip.on('end', () => resolve(total));
      zip.on('entry', (entry) => {
        total += entry.uncompressedSize;
        if (total > maxBytes) return fail(new Error(`World archive expands past ${maxBytes} bytes`));
        zip.readEntry();
      });
      zip.readEntry();
    });
  });
}

/** World dir names: strip path separators & control chars, keep it friendly. */
function sanitizeWorldName(name) {
  const clean = String(name || '')
    .replace(/[\\/:*?"<>|\0]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 64);
  if (!clean) throw httpError(400, 'World name cannot be empty.');
  return clean;
}

/** Reject world names that could traverse paths (route params are user input). */
function checkWorldName(name) {
  if (!name || /[\\/\0]/.test(name) || name === '.' || name === '..' || name.startsWith('.')) {
    throw httpError(400, 'Invalid world name.');
  }
}

function sanitizeFilename(name) {
  return String(name)
    .replace(/[\\/:*?"<>|\0]/g, '_')
    .slice(0, 120);
}

function mustServer(serverId) {
  const server = require('./servers').getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  return server;
}

function mustLibWorld(libraryId) {
  const lib = db.get("SELECT * FROM library_files WHERE id = ? AND category = 'world'", libraryId);
  if (!lib) throw httpError(404, 'World not found in the library.');
  return lib;
}

/** Compare dotted versions: >0 when a is newer than b. Non-numeric parts compare as strings. */
function compareVersions(a, b) {
  const pa = String(a).split('.');
  const pb = String(b).split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = Number(pa[i] || 0);
    const nb = Number(pb[i] || 0);
    if (Number.isNaN(na) || Number.isNaN(nb)) {
      const cmp = String(pa[i] || '').localeCompare(String(pb[i] || ''));
      if (cmp !== 0) return cmp;
      continue;
    }
    if (na !== nb) return na - nb;
  }
  return 0;
}

function humanBytes(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms).unref());
}

module.exports = {
  worldToReplace,
  mustServerWorld,
  isDimName,
  readLevelSpawn,
  detectWorldRoot,
  importArchive,
  extractFromServer,
  listServerWorlds,
  installWarnings,
  installToServer,
  copyWarnings,
  copyBetweenServers,
  duplicateWorld,
  renameWorld,
  activateWorld,
  resetWorld,
  deleteServerWorld,
  prepareWorldDownload,
  libraryWorlds,
  deleteLibraryWorld,
  activeLevelName,
  serverWorldDims,
  compatWarnings,
  readLevelVersion,
  levelVersionOf,
  compareVersions,
};
