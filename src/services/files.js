// @ts-nocheck - dynamic Docker/NBT/HTTP-JSON interop; not yet under checkJs (incremental typing).
'use strict';

// Scoped file manager. serverId scopes every operation to
// ./data/servers/<id>; serverId = null is the global (admin) manager rooted at
// DATA_DIR itself. Every path resolves through the path guard - nothing can
// escape ./data, and server-scoped calls can't escape their server dir.

const httpError = require('../utils/httpError');
const orNone = require('../utils/orNone');
const { forEditor, mayReplace } = require('../utils/textBytes');
const { dirSize, STAT_BATCH } = require('../utils/statSizes');
const { copyTree, leftOutNote } = require('../utils/copyTree');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const config = require('../config');
const db = require('../db');
const { safeJoin } = require('../storage/pathGuard');
const { isPanelFile, isPanelPath, holdsPanelFiles } = require('../storage/panelFiles');
const { recordEvent } = require('../events');
const indexer = require('../storage/indexer');
const servers = require('./servers');

const MAX_TEXT_BYTES = 8 * 1024 * 1024; // editor cap
const MAX_TEXT_MB_LABEL = '8 MB';
// "find in files" limits - keep a search over a big modpack dir bounded.
const SEARCH_MAX_MATCHES = 300;
const SEARCH_MAX_FILE_BYTES = 2 * 1024 * 1024;
const SEARCH_MAX_FILES_SCANNED = 8000;
const SEARCH_SKIP_DIRS = new Set(['.git', 'node_modules', 'cache', '.cache', 'libraries', 'versions', 'crash-reports']);

/** Resolve a scope-relative path to {base, abs, rel}. Throws 400 on escape. */
function resolvePath(serverId, relPath = '') {
  const base = serverId ? safeJoin(config.dataDir, 'servers', serverId) : config.dataDir;
  const abs = safeJoin(base, String(relPath || '') || '.');
  const rel = path.relative(base, abs).split(path.sep).join('/');
  return { base, abs, rel };
}

/**
 * Refuse the panel's own files in the global manager, for reading and for writing.
 * `whole` is for actions that take a folder with everything in it (move, copy, delete,
 * rename, zip): those also refuse a folder the panel's files are in.
 */
function guardProtected(serverId, rel, { whole = false } = {}) {
  if (serverId) return;
  if (isPanelFile(rel)) throw httpError(403, 'That panel file is not accessible from the file manager.');
  if (whole && rel && holdsPanelFiles(rel)) {
    throw httpError(403, "This folder also holds the panel's own snapshots. Open it and pick what is inside instead.");
  }
}

/** List a directory: entries {name, dir, size, mtime, mtimeMs, path}, dirs first. */
async function list(serverId, relPath = '') {
  const { abs, rel } = resolvePath(serverId, relPath);
  guardProtected(serverId, rel);
  const st = await fsp.stat(abs).catch(() => null);
  if (!st) throw httpError(404, 'Folder not found.');
  if (!st.isDirectory()) throw httpError(400, 'Not a folder.');

  const dirents = await fsp.readdir(abs, { withFileTypes: true });
  // Batch the indexer lookups: one SELECT for every subdirectory, not a sizeOf()
  // query per entry (opening a world folder with many dimension trees used to
  // fan out a query per dir on every listing). mtime still needs a stat per dir.
  const dirSizes = indexer.sizeOfMany(
    dirents
      .filter((e) => e.isDirectory())
      .filter((e) => !(!serverId && isPanelPath(rel ? `${rel}/${e.name}` : e.name)))
      .map((e) => path.relative(config.dataDir, path.join(abs, e.name)).split(path.sep).join('/'))
  );
  // Stat the visible entries in bounded parallel batches instead of one
  // awaited round-trip each: a mods/ or plugins/ folder with hundreds of jars
  // used to cost hundreds of sequential stat calls per listing.
  const visible = dirents.filter((e) => serverId || !isPanelPath(rel ? `${rel}/${e.name}` : e.name));
  const entries = [];
  for (let i = 0; i < visible.length; i += STAT_BATCH) {
    const batch = visible.slice(i, i + STAT_BATCH);
    const stats = await Promise.all(batch.map((e) => fsp.stat(path.join(abs, e.name)).catch(() => null)));
    batch.forEach((e, k) => {
      const isDir = e.isDirectory();
      const st = stats[k];
      // Directories use the background indexer's cached size instead of a
      // live recursive walk per folder on every listing (a multi-GB world used
      // to stat tens of thousands of files). Deep or not-yet-indexed dirs read
      // 0 until the next scan; that's the instant-lookup trade-off.
      const dataRel = path.relative(config.dataDir, path.join(abs, e.name)).split(path.sep).join('/');
      const size = isDir ? dirSizes.get(dataRel) || 0 : st ? st.size : 0;
      const mtimeMs = st ? st.mtimeMs : 0;
      entries.push({
        name: e.name,
        dir: isDir,
        size,
        mtimeMs,
        mtime: formatWhen(mtimeMs),
        path: rel ? `${rel}/${e.name}` : e.name,
      });
    });
  }
  entries.sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return { path: rel, entries };
}

/** Read a text file (≤ MAX_TEXT_BYTES; binary rejected by null-byte sniff). */
async function readText(serverId, relPath) {
  const { abs, rel } = resolvePath(serverId, relPath);
  guardProtected(serverId, rel);
  const st = await fsp.stat(abs).catch(() => null);
  if (!st || !st.isFile()) throw httpError(404, 'File not found.');
  if (st.size > MAX_TEXT_BYTES) {
    throw httpError(
      413,
      `File is too large for the editor (${humanBytes(st.size)}, limit ${MAX_TEXT_MB_LABEL}). Download it instead.`
    );
  }
  const buf = await fsp.readFile(abs);
  if (buf.subarray(0, 8192).includes(0)) {
    throw httpError(415, 'This looks like a binary file. Download it instead of editing.');
  }
  return { ...forEditor(buf), size: st.size, maxBytes: MAX_TEXT_BYTES };
}

/**
 * Write a text file atomically (tmp + rename). Creates the file when missing. The same
 * content as on disk isn't written at all; what else is refused: see mayReplace.
 * @param {string | null} serverId @param {string} relPath @param {string} content
 * @param {{ actor?: string, version?: string }} [options] version: from readText, of the file that was opened
 */
async function writeText(serverId, relPath, content, { actor = 'system', version } = {}) {
  const { abs, rel } = resolvePath(serverId, relPath);
  guardProtected(serverId, rel);
  if (!rel) throw httpError(400, 'Cannot write the root.');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_TEXT_BYTES) throw httpError(413, `Content exceeds the ${MAX_TEXT_MB_LABEL} editor limit.`);

  const parent = path.dirname(abs);
  const pst = await fsp.stat(parent).catch(() => null);
  if (!pst || !pst.isDirectory()) throw httpError(404, 'Parent folder not found.');
  const existing = await fsp.stat(abs).catch((err) => orNone(err, 'that file'));
  if (existing && existing.isDirectory()) throw httpError(400, 'That path is a folder.');
  if (existing) {
    if (existing.size > MAX_TEXT_BYTES) {
      throw httpError(413, `The file there is too large for the editor (limit ${MAX_TEXT_MB_LABEL}).`);
    }
    const onDisk = await fsp.readFile(abs).catch((err) => orNone(err, 'that file'));
    if (onDisk && !mayReplace(onDisk, content, version)) return { path: rel, size: bytes, unchanged: true };
  }
  assertRoom(serverId, bytes);

  // server.properties is the one file whose values the itzg image re-asserts
  // from env on every start. Route those writes through the server.properties
  // choke point so the matching env vars are un-set and the edit sticks - a
  // plain write would silently revert on the next restart.
  if (serverId && rel === 'server.properties' && servers.getServer(serverId)) {
    const result = servers.writeServerProperties(serverId, content, { actor });
    recordEvent({
      serverId,
      actor,
      type: 'file-written',
      summary: `File ${existing ? 'saved' : 'created'}: server.properties (${humanBytes(bytes)}).`,
      details: {
        path: rel,
        sizeBytes: bytes,
        created: !existing,
        rebuildNeeded: result.rebuildNeeded,
        unlocked: result.unlocked,
      },
    });
    return { path: rel, size: bytes, rebuildNeeded: result.rebuildNeeded, unlocked: result.unlocked };
  }

  // Random suffix: two saves in the same millisecond (two tabs, a double
  // click) must not share one temp file. Clean it up if the write or the
  // rename fails, or it lingers in the user's folder.
  const tmp = path.join(parent, `.msm-write-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    await fsp.writeFile(tmp, content, 'utf8');
    await replaceFile(tmp, abs);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }

  recordEvent({
    serverId: serverId || null,
    actor,
    type: 'file-written',
    summary: `File ${existing ? 'saved' : 'created'}: ${rel} (${humanBytes(bytes)}).`,
    details: { path: rel, sizeBytes: bytes, created: !existing },
  });
  return { path: rel, size: bytes };
}

/**
 * Move `from` over `to`. Windows refuses that for the moment another program (a virus
 * scanner, a second save) has the target open, so there it waits up to a second.
 * @param {string} from
 * @param {string} to
 */
async function replaceFile(from, to) {
  for (let left = 10; ; left--) {
    try {
      return await fsp.rename(from, to);
    } catch (err) {
      const held = process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code);
      if (!held || left === 0) throw err;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

async function mkdir(serverId, relPath, { actor = 'system' } = {}) {
  const { abs, rel } = resolvePath(serverId, relPath);
  if (!rel) throw httpError(400, 'Folder name cannot be empty.');
  guardProtected(serverId, rel);
  if (fs.existsSync(abs)) throw httpError(409, 'That name already exists.');
  await fsp.mkdir(abs, { recursive: true });
  recordEvent({
    serverId: serverId || null,
    actor,
    type: 'file-mkdir',
    summary: `Folder created: ${rel}.`,
    details: { path: rel },
  });
  return { path: rel };
}

/** Rename in place (newName must not contain path separators). */
async function rename(serverId, relPath, newName, { actor = 'system' } = {}) {
  const { abs, rel } = resolvePath(serverId, relPath);
  guardProtected(serverId, rel, { whole: true });
  if (!rel) throw httpError(400, 'Cannot rename the root.');
  const clean = sanitizeName(newName);
  if (!fs.existsSync(abs)) throw httpError(404, 'Not found');
  const target = path.join(path.dirname(abs), clean);
  // Re-check containment (sanitizeName guarantees it, but stay paranoid), and
  // refuse to rename anything onto a protected panel file name either.
  guardProtected(serverId, resolvePath(serverId, path.posix.join(path.posix.dirname(rel), clean)).rel);
  if (fs.existsSync(target) && path.resolve(target) !== path.resolve(abs)) {
    throw httpError(409, `"${clean}" already exists here.`);
  }
  await fsp.rename(abs, target);
  recordEvent({
    serverId: serverId || null,
    actor,
    type: 'file-renamed',
    summary: `Renamed: ${rel} → ${clean}.`,
    details: { from: rel, to: clean },
  });
  return { path: rel.includes('/') ? `${rel.slice(0, rel.lastIndexOf('/'))}/${clean}` : clean };
}

/** Move into a destination directory (keeps the base name). */
async function move(serverId, relPath, destRel, { actor = 'system', quiet = false } = {}) {
  const { abs, rel } = resolvePath(serverId, relPath);
  guardProtected(serverId, rel, { whole: true });
  if (!rel) throw httpError(400, 'Cannot move the root.');
  const dest = resolvePath(serverId, destRel);
  const dst = await fsp.stat(dest.abs).catch(() => null);
  if (!fs.existsSync(abs)) throw httpError(404, 'Not found');
  if (!dst || !dst.isDirectory()) throw httpError(400, 'Destination folder not found.');
  if ((dest.abs + path.sep).startsWith(abs + path.sep)) throw httpError(400, 'Cannot move a folder into itself.');

  const target = path.join(dest.abs, path.basename(abs));
  guardProtected(serverId, dest.rel ? `${dest.rel}/${path.basename(abs)}` : path.basename(abs));
  if (fs.existsSync(target)) throw httpError(409, `"${path.basename(abs)}" already exists in the destination.`);
  await moveEntry(abs, target);
  const toRel = dest.rel ? `${dest.rel}/${path.basename(abs)}` : path.basename(abs);
  if (!quiet) {
    recordEvent({
      serverId: serverId || null,
      actor,
      type: 'file-moved',
      summary: `Moved: ${rel} → ${toRel}.`,
      details: { from: rel, to: toRel },
    });
  }
  return { path: toRel };
}

/**
 * Copy into a destination directory (recursive; quota-checked). `alreadyAdded` is what
 * the same action copied before this item: the quota works from the last size scan, which
 * hasn't seen those bytes yet.
 */
async function copy(
  serverId,
  relPath,
  destRel,
  { actor = 'system', quiet = false, alreadyAdded = 0, links = [] } = {}
) {
  const { abs, rel } = resolvePath(serverId, relPath);
  // A copy of panel.db or .session-secret in any folder could be downloaded from there.
  guardProtected(serverId, rel, { whole: true });
  if (!rel) throw httpError(400, 'Cannot copy the root.');
  const dest = resolvePath(serverId, destRel);
  const st = await fsp.stat(abs).catch(() => null);
  const dst = await fsp.stat(dest.abs).catch(() => null);
  if (!st) throw httpError(404, 'Not found');
  if (!dst || !dst.isDirectory()) throw httpError(400, 'Destination folder not found.');
  if ((dest.abs + path.sep).startsWith(abs + path.sep)) throw httpError(400, 'Cannot copy a folder into itself.');

  const bytes = st.isDirectory() ? await dirSize(abs) : st.size;
  assertRoom(serverId, alreadyAdded + bytes);
  await assertDiskFree(bytes);

  const target = path.join(dest.abs, path.basename(abs));
  guardProtected(serverId, dest.rel ? `${dest.rel}/${path.basename(abs)}` : path.basename(abs));
  if (fs.existsSync(target)) throw httpError(409, `"${path.basename(abs)}" already exists in the destination.`);
  try {
    links.push(...(await copyTree(abs, target)));
  } catch (err) {
    // Half a folder under the full name would pass for a copy that worked.
    await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  const toRel = dest.rel ? `${dest.rel}/${path.basename(abs)}` : path.basename(abs);
  const leftOut = leftOutNote(links);
  if (!quiet) {
    recordEvent({
      serverId: serverId || null,
      actor,
      type: 'file-copied',
      summary: `Copied: ${rel} → ${toRel} (${humanBytes(bytes)}).${leftOut ? ` ${leftOut}` : ''}`,
      details: { from: rel, to: toRel, sizeBytes: bytes },
    });
  }
  indexer.scheduleScan();
  return { path: toRel, sizeBytes: bytes, leftOut };
}

/** Delete a file or folder (recursive). Returns freed bytes. */
async function remove(serverId, relPath, { actor = 'system', quiet = false } = {}) {
  const { abs, rel } = resolvePath(serverId, relPath);
  guardProtected(serverId, rel, { whole: true });
  if (!rel) throw httpError(400, 'Cannot delete the root folder.');
  const st = await fsp.stat(abs).catch(() => null);
  if (!st) throw httpError(404, 'Not found');
  const freedBytes = st.isDirectory() ? await dirSize(abs) : st.size;
  await fsp.rm(abs, { recursive: true, force: true });
  if (!quiet) {
    recordEvent({
      serverId: serverId || null,
      actor,
      type: 'file-deleted',
      summary: `Deleted: ${rel} (${humanBytes(freedBytes)} freed).`,
      details: { path: rel, freedBytes },
    });
  }
  indexer.scheduleScan();
  return { freedBytes };
}

/** Move an uploaded tmp file into a target directory (used by the upload routes). */
async function acceptUpload(serverId, destRel, tmpAbs, originalName, { actor = 'system' } = {}) {
  const dest = resolvePath(serverId, destRel);
  const dst = await fsp.stat(dest.abs).catch(() => null);
  if (!dst || !dst.isDirectory()) throw httpError(400, 'Destination folder not found.');
  const filename = sanitizeName(originalName || 'upload.bin');
  // An upload overwrites: one named panel.db-wal or .session-secret at the data root
  // would corrupt the database or replace the secrets key.
  guardProtected(serverId, dest.rel ? `${dest.rel}/${filename}` : filename);
  const size = (await fsp.stat(tmpAbs)).size;
  assertRoom(serverId, size);

  const target = path.join(dest.abs, filename);
  await moveEntry(tmpAbs, target);
  const rel = dest.rel ? `${dest.rel}/${filename}` : filename;
  recordEvent({
    serverId: serverId || null,
    actor,
    type: 'file-uploaded',
    summary: `Uploaded: ${rel} (${humanBytes(size)}).`,
    details: { path: rel, sizeBytes: size },
  });
  indexer.scheduleScan();
  return { path: rel, name: filename, size };
}

/** Absolute path + stat for downloads (files only). */
async function statFile(serverId, relPath) {
  const { abs, rel } = resolvePath(serverId, relPath);
  guardProtected(serverId, rel); // no downloading panel.db either
  const st = await fsp.stat(abs).catch(() => null);
  if (!st || !st.isFile()) throw httpError(404, 'File not found.');
  return { abs, rel, size: st.size, name: path.basename(abs) };
}

// ---------------------------------------------------------------------------

function assertRoom(serverId, aboutToAddBytes) {
  if (!serverId) return;
  const server = db.get('SELECT * FROM servers WHERE id = ? AND deleted_at IS NULL', serverId);
  if (server) indexer.assertUnderQuota(server, aboutToAddBytes);
}

async function assertDiskFree(bytes) {
  const { free } = await indexer.diskFree().catch(() => ({ free: Infinity }));
  if (free < bytes * 1.1) throw httpError(507, `Not enough disk space (~${humanBytes(bytes)} needed).`);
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

function sanitizeName(name) {
  const clean = String(name || '')
    .replace(/[\\/:*?"<>|\0]/g, '_')
    .replace(/^\.+$/, '')
    .trim()
    .slice(0, 180);
  if (!clean || clean === '.' || clean === '..') throw httpError(400, 'Invalid name');
  return clean;
}

function formatWhen(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function humanBytes(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

/**
 * Grep for a plain substring across text files under the scope. Bounded on every
 * axis (files scanned, per-file size, total matches) so a search over a big
 * modpack tree can't run away. Returns { query, matches:[{path,line,col,text}],
 * truncated, filesScanned }.
 */
async function searchFiles(serverId, query, { caseSensitive = false, subdir = '' } = {}) {
  const needle = String(query || '');
  if (needle.length < 2) throw httpError(400, 'Enter at least 2 characters to search for.');
  if (needle.length > 200) throw httpError(400, 'Search text is too long.');
  const { abs: rootAbs, rel: rootRel } = resolvePath(serverId, subdir);
  guardProtected(serverId, rootRel);
  const rootStat = await fsp.stat(rootAbs).catch(() => null);
  if (!rootStat || !rootStat.isDirectory()) throw httpError(404, 'Folder not found.');

  const hay = caseSensitive ? null : needle.toLowerCase();
  const matches = [];
  let filesScanned = 0;
  let truncated = false;

  const walk = async (dirAbs, dirRel) => {
    if (truncated) return;
    let dirents;
    try {
      dirents = await fsp.readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of dirents) {
      if (truncated) return;
      const childRel = dirRel ? `${dirRel}/${e.name}` : e.name;
      if (!serverId && isPanelPath(rootRel ? `${rootRel}/${childRel}` : childRel)) continue;
      const childAbs = path.join(dirAbs, e.name);
      if (e.isDirectory()) {
        if (SEARCH_SKIP_DIRS.has(e.name)) continue;
        await walk(childAbs, childRel);
        continue;
      }
      if (!e.isFile()) continue;
      if (++filesScanned > SEARCH_MAX_FILES_SCANNED) {
        truncated = true;
        return;
      }
      let st;
      try {
        st = await fsp.stat(childAbs);
      } catch {
        continue;
      }
      if (st.size === 0 || st.size > SEARCH_MAX_FILE_BYTES) continue;
      let buf;
      try {
        buf = await fsp.readFile(childAbs);
      } catch {
        continue;
      }
      if (buf.subarray(0, 8192).includes(0)) continue; // binary
      const text = buf.toString('utf8');
      // Most scanned files hold no match. One whole-file check skips the
      // per-line split and lower-casing for them, which was most of the cost.
      if (!(caseSensitive ? text.includes(needle) : text.toLowerCase().includes(hay))) continue;
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const idx = caseSensitive ? line.indexOf(needle) : line.toLowerCase().indexOf(hay);
        if (idx === -1) continue;
        matches.push({
          // path is relative to the manager's root, so the client can open it directly
          path: rootRel ? `${rootRel}/${childRel}`.replace(/^\/+/, '') : childRel,
          line: i + 1,
          col: idx + 1,
          text: line.length > 300 ? `${line.slice(0, 300)}…` : line,
        });
        if (matches.length >= SEARCH_MAX_MATCHES) {
          truncated = true;
          return;
        }
        break; // one hit per line is enough for a results list
      }
    }
  };

  await walk(rootAbs, '');
  return { query: needle, matches, truncated, filesScanned };
}

module.exports = {
  list,
  readText,
  writeText,
  searchFiles,
  mkdir,
  rename,
  move,
  copy,
  remove,
  acceptUpload,
  statFile,
  resolvePath,
  guardProtected,
  humanBytes,
  assertRoom,
  assertDiskFree,
};
