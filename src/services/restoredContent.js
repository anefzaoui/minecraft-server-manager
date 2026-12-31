// @ts-nocheck - reads rows and an installer's own JSON (incremental typing).
'use strict';

// After a restore the server's folder is as it was, but the list of the mods that
// were added by hand is kept in the database. This makes the list follow the folder.
// The files are only read, never changed:
//   - a mod added since the backup has no file any more: its entry goes. Otherwise
//     the next pack update would put the file back;
//   - a mod updated since then has its old build back: its entry names that build.
//     Otherwise the next pack update would put the newer one beside it, and a loader
//     refuses to start with the same mod twice;
//   - a mod removed since then is there again: it gets an entry again;
//   - what a pack installs has no entry, before and after.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { nanoid } = require('nanoid');
const db = require('../db');
const { dataPath } = require('../storage/pathGuard');
const restoreSwap = require('../storage/restoreSwap');
const { recordEvent } = require('../events');
const mods = require('./mods');
const logger = require('../logger')(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');

const NAMES = 6;
const nameList = (names) =>
  names.length > NAMES ? `${names.slice(0, NAMES).join(', ')} and ${names.length - NAMES} more` : names.join(', ');

/**
 * The jars and zips in one content folder: name without ".disabled" -> { on, size, sha }.
 * Only a folder that isn't there is empty. One that can't be read says nothing about
 * its mods, so that is an error.
 */
async function filesIn(dir) {
  const found = new Map();
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return found;
    throw err;
  }
  for (const entry of entries) {
    const name = entry.name.replace(/\.disabled$/, '');
    if (!entry.isFile() || !/\.(jar|zip)$/.test(name)) continue;
    const on = name === entry.name;
    if (!on && found.has(name)) continue; // the one that is on counts
    const abs = path.join(dir, entry.name);
    found.set(name, { abs, on, size: (await fsp.stat(abs)).size, sha: null });
  }
  return found;
}

async function sha256(abs) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(abs), hash);
  return hash.digest('hex');
}

/**
 * Tells a mod somebody added from one the pack brings, for files without an entry.
 * The pack's installer keeps a list of its files. GTNH's and FTB's don't: there the
 * history has to say that the file was installed by hand.
 */
function addedByHand(server, serverIds) {
  if (!server.pack && !mods.isPackServer(server)) return () => true;
  for (const name of ['.modrinth-modpack-manifest.json', '.curseforge-manifest.json']) {
    try {
      const { files } = JSON.parse(fs.readFileSync(dataPath('servers', server.id, name), 'utf8'));
      const ofPack = new Set(files.map((f) => path.posix.basename(String(f).replace(/\\/g, '/'))));
      return (file) => !ofPack.has(file);
    } catch {
      // not there, or not readable: no answer
    }
  }
  return (file) =>
    Boolean(
      db.get(
        `SELECT 1 FROM events WHERE type = 'mod-installed' AND server_id IN (SELECT value FROM json_each(?))
            AND json_extract(details_json, '$.filename') = ? LIMIT 1`,
        JSON.stringify(serverIds),
        file
      )
    );
}

/**
 * Everything is read first, and the list is changed in one go: an error on the way
 * leaves it as it was.
 * @param {string} serverId
 * @param {{ actor?: string, from?: string }} [opts] from: the server the backup was made of
 * @returns {Promise<{ gone: string[], changed: string[], back: string[] }>} the mods, by name
 */
async function followRestoredFiles(serverId, { actor = 'system', from = serverId } = {}) {
  const server = require('./servers').getServer(serverId);
  if (!server) return { gone: [], changed: [], back: [] };

  const folders = new Map();
  for (const kind of [mods.contentKindOf(server), 'datapack', 'resourcepack']) {
    folders.set(kind, await filesIn(dataPath('servers', serverId, mods.contentDir(server, kind))));
  }
  const listed = new Set(
    db.all('SELECT filename FROM server_content WHERE server_id = ?', serverId).map((r) => r.filename)
  );
  const byHand = addedByHand(server, [serverId, from]);
  const sizes = new Set(db.all('SELECT size_bytes FROM library_files').map((r) => r.size_bytes));
  for (const folder of folders.values()) {
    for (const [filename, file] of folder) {
      // A pack's own files, hundreds of them, need no look.
      if (listed.has(filename) || (sizes.has(file.size) && byHand(filename))) file.sha = await sha256(file.abs);
    }
  }

  const result = db.transaction(() => matchList(server, folders));
  const parts = [
    result.gone.length && `Not in the backup: ${nameList(result.gone)}.`,
    result.back.length && `Back again: ${nameList(result.back)}.`,
    result.changed.length && `Back on the build from then: ${nameList(result.changed)}.`,
  ].filter(Boolean);
  if (parts.length) {
    recordEvent({
      serverId,
      actor,
      type: 'mods-restored',
      summary: `The mod list follows the restored files. ${parts.join(' ')}`,
      details: result,
    });
    logger.info('The mod list follows the restored files.', {
      serverId,
      gone: result.gone.length,
      back: result.back.length,
      changed: result.changed.length,
    });
  }
  return result;
}

/** Write the list from what is in the folders. A file without a hash is left alone. */
function matchList(server, folders) {
  const serverId = server.id;
  const result = { gone: [], changed: [], back: [] };
  // An entry's kind can be "mod" on a server that runs plugins; the folder is the same.
  const folderOf = (kind) => folders.get(kind) || [...folders.values()][0];
  const buildIn = (file, kind) =>
    file.sha &&
    db
      .all('SELECT * FROM library_files WHERE sha256 = ?', file.sha)
      .find((lib) => lib.category === kind || (mods.isZipOnlyKind(kind) && lib.category === 'mod'));

  const rows = db.all(
    `SELECT sc.*, lf.platform, lf.project_id, lf.sha256 FROM server_content sc
       LEFT JOIN library_files lf ON lf.id = sc.library_id
      WHERE sc.server_id = ? ORDER BY sc.name COLLATE NOCASE`,
    serverId
  );
  const taken = new Set(rows.map((r) => r.filename));
  const pointAt = (row, lib, filename, file) => {
    db.run(
      `UPDATE server_content SET library_id = ?, filename = ?, version = ?, enabled = ?,
         previous_library_id = NULL, previous_version = NULL, previous_at = NULL,
         auto_state = NULL, auto_version = NULL, auto_detail = NULL
        WHERE id = ?`,
      lib.id,
      filename,
      lib.version,
      file.on ? 1 : 0,
      row.id
    );
    taken.add(filename);
    result.changed.push(lib.version ? `${row.name} ${lib.version}` : row.name);
  };

  for (const row of rows.filter((r) => r.managed_by === 'overlay')) {
    const folder = folderOf(row.kind);
    const file = folder.get(row.filename);
    if (file) {
      // Some mods keep one file name for every build, so the name alone doesn't tell.
      const lib = row.sha256 && file.sha !== row.sha256 ? buildIn(file, row.kind) : null;
      if (lib) pointAt(row, lib, row.filename, file);
      else db.run('UPDATE server_content SET enabled = ? WHERE id = ?', file.on ? 1 : 0, row.id);
      continue;
    }
    const there =
      row.project_id &&
      db
        .all(
          'SELECT * FROM library_files WHERE platform = ? AND project_id = ? ORDER BY created_at DESC',
          row.platform,
          row.project_id
        )
        .find((lib) => !taken.has(lib.filename) && folder.has(lib.filename));
    if (there) {
      pointAt(row, there, there.filename, folder.get(there.filename));
      continue;
    }
    // Somebody can have installed it since the folder was read.
    const abs = dataPath('servers', serverId, mods.contentDir(server, row.kind), row.filename);
    if (fs.existsSync(abs) || fs.existsSync(`${abs}.disabled`)) continue;
    db.run("DELETE FROM update_checks WHERE subject_type = 'content' AND subject_id = ?", row.id);
    db.run('DELETE FROM server_content WHERE id = ?', row.id);
    result.gone.push(row.name);
  }

  for (const [kind, folder] of folders) {
    for (const [filename, file] of folder) {
      const lib = taken.has(filename) ? null : buildIn(file, kind);
      if (!lib) continue;
      db.run(
        `INSERT INTO server_content (id, server_id, library_id, kind, managed_by, name, filename, version, icon_url, enabled)
         VALUES (?, ?, ?, ?, 'overlay', ?, ?, ?, ?, ?)`,
        `sc_${nanoid(8)}`,
        serverId,
        lib.id,
        kind,
        lib.name,
        filename,
        lib.version,
        lib.icon_url,
        file.on ? 1 : 0
      );
      taken.add(filename);
      result.back.push(lib.name);
    }
  }
  return result;
}

/**
 * At a start: do the above for every restore that was cut off after its files were in
 * place. What fails is tried again at the next start. Never throws.
 */
async function matchAfterRestart() {
  try {
    // An automatic mod update that went back to its backup puts its entries back itself.
    const ownWork = new Set(
      require('../updates/runningUpdates')
        .interrupted()
        .filter((run) => run.kind === 'mods')
        .map((run) => run.server_id)
    );
    for (const serverId of restoreSwap.restoredServers()) {
      try {
        if (!ownWork.has(serverId)) await followRestoredFiles(serverId);
        await restoreSwap.clearMarker(dataPath('servers', serverId));
      } catch (err) {
        logger.warn('The mod list could not be matched to the restored files; the next panel start tries again.', {
          serverId,
          err: serializeError(err),
        });
      }
    }
  } catch (err) {
    logger.error('Looking for restores that were cut off failed.', { err: serializeError(err) });
  }
}

module.exports = { followRestoredFiles, matchAfterRestart };
