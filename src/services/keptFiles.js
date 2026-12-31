'use strict';

// Files of a modpack that somebody changed on their server, and that a pack update
// must not put back. The file stays where it is; two things keep it:
//   - its path in the image's "overrides exclusions" setting, so the installer
//     doesn't write the pack's version over it, and
//   - its path taken out of the installer's own list of installed files, because
//     the next update deletes everything on that list which the new version no
//     longer installs, and an excluded file is never "installed".
// Modrinth and CurseForge packs have both. The GT New Horizons and FTB installers
// have neither: they replace whole folders.
//
// Before an update this also tells which of those files the new version changes
// too, by comparing the pack archives of the two versions.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { nanoid } = require('nanoid');
const db = require('../db');
const httpError = require('../utils/httpError');
const { dataPath } = require('../storage/pathGuard');
const { readZipIndex, readEntryBuffers } = require('../utils/zip');
const { recordEvent } = require('../events');
const logger = require('../logger')(path.basename(__filename));

const MAX_ARCHIVE_BYTES = 2 * 1024 ** 3;
const MAX_FILE_BYTES = 64 * 1024 * 1024;

const INSTALLERS = {
  MODRINTH: {
    platform: 'modrinth',
    name: 'Modrinth',
    env: 'MODRINTH_OVERRIDES_EXCLUSIONS',
    manifest: '.modrinth-modpack-manifest.json',
  },
  AUTO_CURSEFORGE: {
    platform: 'curseforge',
    name: 'CurseForge',
    env: 'CF_OVERRIDES_EXCLUSIONS',
    manifest: '.curseforge-manifest.json',
  },
};
// Installers that replace folders, whatever was changed in them.
const REPLACES = {
  GTNH: 'A GT New Horizons update replaces the config folder, so changes to files in it are lost. The old folder stays in the server files as a copy whose name starts with gtnh-upgrade.',
  FTBA: "An FTB update writes the pack's own files over yours, so changes to its config files can be lost. Copy them back from the backup afterwards.",
};

/** The pack installer of a server that can keep files, or null. */
function installerOf(server) {
  if (!server || (server.type === 'MODRINTH' && !server.env?.MODRINTH_MODPACK)) return null;
  return INSTALLERS[server.type] || null;
}

const normalize = (relPath) =>
  String(relPath)
    .replace(/\\/g, '/')
    .replace(/^\.?\/+/, '');

const entriesOf = (server, installer) =>
  String(server.env?.[installer.env] || '')
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);

/**
 * A path as the installer's exclusion pattern. It splits the setting at commas and
 * turns each entry into a regular expression, escaping only some characters, so the
 * others go in as "?" (any one character), which still names this file.
 */
const exclusionFor = (relPath) => relPath.replace(/[,{}\])+^$|*?]/g, '?');

/** The file an exclusion entry stands for: itself, or the one its "?" match on the disk. */
function pathOf(serverId, entry) {
  if (!entry.includes('?')) return entry;
  const found = [];
  for (const part of entry.split('/')) {
    if (!part.includes('?')) {
      found.push(part);
      continue;
    }
    let names = [];
    try {
      names = fs.readdirSync(dataPath('servers', serverId, ...found));
    } catch {
      /* the folder is gone, and with it the file */
    }
    const name = names.find((n) => exclusionFor(n) === part);
    if (!name) return entry;
    found.push(name);
  }
  return found.join('/');
}

/**
 * What a pack update leaves alone on this server. Entries with a "*" are patterns
 * somebody wrote in the settings, not files, and stay out of the list.
 * @param {string} serverId
 * @returns {{ supported: boolean, platform: string | null, reason: string | null, files: { path: string, missing: boolean }[] }}
 */
function list(serverId) {
  const server = require('./servers').getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  const installer = installerOf(server);
  if (!installer) return { supported: false, platform: null, reason: REPLACES[server.type] || null, files: [] };
  const files = entriesOf(server, installer)
    .filter((entry) => !entry.includes('*'))
    .map((entry) => pathOf(serverId, entry))
    .map((rel) => {
      let missing = true;
      try {
        missing = !fs.lstatSync(dataPath('servers', serverId, rel)).isFile();
      } catch {
        /* not there, or a path that leads out of the server folder */
      }
      return { path: rel, missing };
    });
  return { supported: true, platform: installer.name, reason: null, files };
}

/** The installer's own list of installed files: null when there is none it could use. */
async function readManifest(serverId, installer) {
  const manifestPath = dataPath('servers', serverId, installer.manifest);
  let stat;
  try {
    stat = await fsp.lstat(manifestPath);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  if (!stat.isFile() || stat.isSymbolicLink())
    throw httpError(409, `The ${installer.name} install manifest is not a regular file.`);
  try {
    const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
    return Array.isArray(manifest?.files) ? { manifest, mode: stat.mode & 0o777 } : null;
  } catch (err) {
    // The image treats an invalid manifest as absent, so it will not use it to
    // remove previously installed files during the next pack update.
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

/** Put files on the installer's list, or take them off it. */
async function track(serverId, installer, relPaths, tracked) {
  const read = await readManifest(serverId, installer);
  if (!read) return;
  const wanted = new Set(relPaths);
  const others = read.manifest.files.filter((file) => !wanted.has(normalize(file)));
  const files = tracked ? [...others, ...wanted] : others;
  if (!tracked && others.length === read.manifest.files.length) return;
  const tempPath = dataPath('servers', serverId, `${installer.manifest.replace(/\.json$/, '')}.${randomUUID()}.tmp`);
  try {
    await fsp.writeFile(tempPath, `${JSON.stringify({ ...read.manifest, files }, null, 2)}\n`, {
      mode: read.mode,
      flag: 'wx',
    });
    await fsp.rename(tempPath, dataPath('servers', serverId, installer.manifest));
  } finally {
    await fsp.rm(tempPath, { force: true }).catch(() => {});
  }
}

/** Write the exclusion setting. @returns whether the server has to be rebuilt for it */
function saveEntries(server, installer, entries, actor) {
  const env = { ...server.env, [installer.env]: entries.join('\n') };
  if (!entries.length) delete env[installer.env];
  return require('./servers').updateServer(server.id, { env }, { actor }).needsRecreate;
}

/**
 * Keep a file across pack updates.
 * @param {string} serverId
 * @param {string} relPath  inside the server folder
 * @param {string} [actor]
 */
async function keep(serverId, relPath, actor = 'system') {
  const server = require('./servers').getServer(serverId);
  const installer = installerOf(server);
  if (!installer)
    return { protectedFromPackOverrides: false, rebuildNeeded: false, packReplaces: REPLACES[server?.type] };
  const rel = normalize(relPath);
  const entries = entriesOf(server, installer);
  let rebuildNeeded = Boolean(server.pending_recreate);
  const entry = exclusionFor(rel);
  if (!entries.includes(entry)) {
    // An entry from before paths were rewritten for the installer makes way for the right one.
    rebuildNeeded =
      saveEntries(server, installer, [...entries.filter((e) => e !== rel), entry], actor) || rebuildNeeded;
  }
  await track(serverId, installer, [rel], false);
  return { protectedFromPackOverrides: true, rebuildNeeded, platform: installer.name };
}

/**
 * Keep a file that was just saved in the Files tab, when it is one the pack brought:
 * the rest of the server folder is no business of a pack update.
 */
async function keepIfFromPack(serverId, relPath, actor) {
  const server = require('./servers').getServer(serverId);
  const installer = installerOf(server);
  if (!installer) return {};
  const rel = normalize(relPath);
  const kept = entriesOf(server, installer).includes(exclusionFor(rel));
  const read = kept ? null : await readManifest(serverId, installer);
  if (!kept && !read?.manifest.files.some((file) => normalize(file) === rel)) return {};
  return keep(serverId, rel, actor);
}

/**
 * Take every kept file off the installer's list again. A restored backup brings back
 * the list of its day, which can name files that were changed since: the installer
 * would delete those as files the new version no longer installs.
 */
async function untrackKept(serverId) {
  const installer = installerOf(require('./servers').getServer(serverId));
  const files = installer ? list(serverId).files.map((f) => f.path) : [];
  if (files.length) await track(serverId, installer, files, false);
}

/** The asked-for files, checked to be kept ones. */
function assertKept(serverId, relPaths) {
  const kept = new Set(list(serverId).files.map((f) => f.path));
  const wanted = [...new Set(relPaths.map(normalize))];
  if (wanted.some((rel) => !kept.has(rel))) {
    throw httpError(
      400,
      'One of those files is not on the list of files you changed any more. Reload the page and try again.'
    );
  }
  return wanted;
}

/**
 * Hand files back to the pack: the installer writes and removes them again. Only for
 * files a version of the pack is known to ship, or the installer would just delete them.
 */
async function stopKeeping(serverId, relPaths, actor) {
  const server = require('./servers').getServer(serverId);
  const installer = installerOf(server);
  if (!installer || !relPaths.length) return;
  const gone = new Set(relPaths.map(exclusionFor));
  saveEntries(
    server,
    installer,
    entriesOf(server, installer).filter((entry) => !gone.has(exclusionFor(entry))),
    actor
  );
  await track(serverId, installer, relPaths, true);
}

/**
 * The files somebody wants the pack's version of, checked before an update touches
 * anything: the installed or the new version must really have each of them.
 * @returns {Promise<string[]>}
 */
async function assertReleasable(serverId, relPaths, versionId) {
  const wanted = assertKept(serverId, relPaths);
  const { compared, reason, files } = await compare(serverId, versionId);
  if (!compared) {
    throw httpError(
      409,
      `The panel can't tell whether the pack has the files you picked, so nothing was changed. ${reason} Update again and keep yours.`
    );
  }
  const shipped = new Set(files.filter((f) => f.change !== 'not-in-pack').map((f) => f.path));
  const own = wanted.filter((rel) => !shipped.has(rel));
  if (own.length) throw httpError(409, `The pack has no ${own[0]}, so there is nothing to replace yours with.`);
  return wanted;
}

/** During a pack update: these files take the new version's content. Remembered for a rollback. */
async function releaseForUpdate(serverId, relPaths, actor) {
  await stopKeeping(serverId, relPaths, actor);
  db.run(
    'UPDATE server_packs SET released_files = ? WHERE server_id = ?',
    relPaths.length ? JSON.stringify(relPaths) : null,
    serverId
  );
}

/** After a rollback put the person's files back: keep them again. */
async function keepReleased(serverId, released, actor) {
  for (const rel of released ? JSON.parse(released) : []) await keep(serverId, rel, actor);
}

// ---- The pack's side ---------------------------------------------------------

/** Where the archive of one pack version is: { url, algorithm, hash } */
async function archiveOf(pack, versionId) {
  if (pack.platform === 'modrinth') {
    const version = await require('./modrinthApi').getVersion(versionId);
    const file = (version.files || []).find((f) => f.primary) || (version.files || [])[0];
    return file && { url: file.url, algorithm: 'sha512', hash: file.hashes?.sha512 };
  }
  const curseforge = require('./curseforgeApi');
  const project = await curseforge.resolveUrl(require('./packs').normalizeCurseforgeRef(pack.project_ref));
  const file = await curseforge.getFile(project.modId, Number(versionId));
  return file && file.downloadUrl ? { url: file.downloadUrl } : null;
}

/** Download a pack version's archive, hand it to `fn`, and clean up. */
async function withArchive(pack, versionId, fn) {
  const archive = await archiveOf(pack, versionId);
  if (!archive) throw httpError(424, "The pack's author doesn't let other apps download this version.");
  const dir = dataPath('tmp', `pack-${nanoid(8)}`);
  await fsp.mkdir(dir, { recursive: true });
  try {
    const got = await require('./downloader').fetchFile(archive.url, dir, {
      maxBytes: MAX_ARCHIVE_BYTES,
      algorithms: [archive.algorithm || 'sha256'],
    });
    if (archive.hash && got.digests[archive.algorithm] !== archive.hash) {
      throw httpError(424, 'The download of that pack version was damaged. Try again.');
    }
    return await fn(got.file);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

/**
 * The config-like files a pack version writes: path → { entry, print }, where equal
 * prints mean equal files. On Modrinth, server-overrides win over overrides.
 */
async function overridesIn(zipFile) {
  const { entries, texts } = await readZipIndex(zipFile, { textEntry: (name) => name === 'manifest.json' });
  let folders = ['overrides', 'server-overrides'];
  if (texts.has('manifest.json')) {
    try {
      folders = [JSON.parse(texts.get('manifest.json')).overrides || 'overrides'];
    } catch {
      /* a hand-made manifest: the usual folder name */
    }
  }
  const files = new Map();
  for (const folder of folders) {
    const prefix = `${folder.replace(/\/+$/, '')}/`;
    for (const { name, size, crc32 } of entries) {
      if (name.startsWith(prefix) && !name.endsWith('/')) {
        files.set(name.slice(prefix.length), { entry: name, print: `${size}:${crc32}` });
      }
    }
  }
  return files;
}

// A published version never changes, so what it writes is read once.
const indexes = new Map();
async function indexOf(pack, versionId) {
  const key = `${pack.platform}:${pack.project_ref}:${versionId}`;
  if (!indexes.has(key)) {
    indexes.set(key, await withArchive(pack, versionId, overridesIn));
    if (indexes.size > 6) indexes.delete(indexes.keys().next().value);
  }
  return indexes.get(key);
}

/**
 * Which kept files another version of the pack changes too.
 *   change: 'changed' | 'added' (the pack starts shipping it) | 'removed' | 'same'
 *     | 'not-in-pack' (neither version ships it)
 *   compared: false when an archive could not be read, with the reason; every
 *   change is null then.
 * @param {string} serverId
 * @param {string} versionId
 */
async function compare(serverId, versionId) {
  const kept = list(serverId);
  const files = kept.files.filter((f) => !f.missing).map((f) => f.path);
  if (!files.length) return { compared: true, files: [] };
  const pack = require('./packs').packIdentity(serverId);
  try {
    if (!pack || !pack.pinned_version_id) throw httpError(409, 'The installed pack version is not known.');
    const before = await indexOf(pack, String(pack.pinned_version_id));
    const after = await indexOf(pack, versionId);
    const changeOf = (rel) => {
      const [a, b] = [before.get(rel), after.get(rel)];
      if (!a && !b) return 'not-in-pack';
      if (!a) return 'added';
      if (!b) return 'removed';
      return a.print === b.print ? 'same' : 'changed';
    };
    return { compared: true, files: files.map((rel) => ({ path: rel, change: changeOf(rel) })) };
  } catch (err) {
    logger.debug('Two pack versions could not be compared.', { serverId, versionId, reason: err.message });
    return {
      compared: false,
      reason: err.status && err.status < 500 ? err.message : "The pack's files could not be downloaded.",
      files: files.map((rel) => ({ path: rel, change: null })),
    };
  }
}

/**
 * Give one file back to the pack right now: the installed version's own content is
 * written over it, and pack updates manage it again.
 */
async function usePackFile(serverId, relPath, { actor = 'system' } = {}) {
  const [rel] = assertKept(serverId, [relPath]);
  const pack = require('./packs').packIdentity(serverId);
  if (!pack || !pack.pinned_version_id) {
    throw httpError(409, 'The panel does not know which pack version is installed. Pick it on the Overview tab first.');
  }
  const versionId = String(pack.pinned_version_id);
  const shipped = (await indexOf(pack, versionId)).get(rel);
  if (shipped) {
    const content = await withArchive(pack, versionId, async (zipFile) =>
      (await readEntryBuffers(zipFile, (name) => name === shipped.entry, { maxEntryBytes: MAX_FILE_BYTES })).get(
        shipped.entry
      )
    );
    await require('./servers').ensureOwnership(serverId);
    const target = dataPath('servers', serverId, rel);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.msm-${nanoid(6)}.tmp`;
    try {
      await fsp.writeFile(tmp, content);
      await fsp.rename(tmp, target);
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }
  await stopKeeping(serverId, shipped ? [rel] : [], actor);
  if (!shipped) await forget(serverId, rel, actor);
  recordEvent({
    serverId,
    actor,
    type: 'pack-file-restored',
    summary: shipped
      ? `Put the pack's own ${rel} back. Pack updates change it again.`
      : `Stopped keeping ${rel} across pack updates. The installed pack version has no such file.`,
  });
  return { path: rel, restored: Boolean(shipped) };
}

/** Off the exclusions, but not on the installer's list: the pack doesn't have it, so it must not delete it. */
async function forget(serverId, rel, actor) {
  const server = require('./servers').getServer(serverId);
  const installer = installerOf(server);
  const entries = entriesOf(server, installer).filter((entry) => exclusionFor(entry) !== exclusionFor(rel));
  saveEntries(server, installer, entries, actor);
}

/**
 * A server's settings for a copy of it that only gets the files in `carried`: a kept
 * file that doesn't come along would be missing there, since the installer skips it.
 */
function envForCopy(server, carried) {
  const installer = installerOf(server);
  if (!installer || !server.env?.[installer.env]) return server.env;
  const entries = entriesOf(server, installer).filter(
    (entry) => entry.includes('*') || carried.includes(pathOf(server.id, entry))
  );
  const env = { ...server.env, [installer.env]: entries.join('\n') };
  if (!entries.length) delete env[installer.env];
  return env;
}

module.exports = {
  envForCopy,
  list,
  keep,
  keepIfFromPack,
  assertKept,
  untrackKept,
  assertReleasable,
  releaseForUpdate,
  keepReleased,
  compare,
  usePackFile,
};
