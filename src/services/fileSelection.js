// @ts-nocheck - dynamic archiver stream interop; not yet under checkJs (incremental typing).
'use strict';

// Several files and folders at once, for both file managers. Every item goes through the
// same function as the single action (services/files.js), so the path guard, the
// protected files and the quota hold for each one, and one that fails doesn't stop the
// others: the answer says per item whether it worked and why not.

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const httpError = require('../utils/httpError');
const { recordEvent } = require('../events');
const { isPanelPath } = require('../storage/panelFiles');
const { serializeError } = require('../utils/logSanitize');
const { leftOutNote } = require('../utils/copyTree');
const logger = require('../logger')(path.basename(__filename));
const { guardOp } = require('./opLock');
const files = require('./files');

const MAX_ITEMS = 2000;
const MAX_ZIP_BYTES = 2 * 1024 ** 3;
const MAX_ZIP_FILES = 20_000;
const ZIP_TTL_MS = 2 * 60 * 1000;
const MAX_ZIPS_WAITING = 20;
/** Read whole before it goes into the zip, so one that can't be read is left out instead of breaking the download. */
const SMALL_FILE_BYTES = 1024 * 1024;
/** Paths kept with the history entry. */
const MAX_LISTED = 50;

const count = (n) => `${n} ${n === 1 ? 'item' : 'items'}`;

/** What went wrong with one item, in words for the person. Unknown faults are logged, not shown. */
function reason(err, serverId) {
  if (err && err.name === 'PathEscapeError') return 'That path leads out of this folder.';
  if (err && err.status === 404) return 'It is not there anymore.';
  if (err && err.status) return err.message;
  switch (err && err.code) {
    case 'ENOENT':
      return 'It is not there anymore.';
    case 'EACCES':
    case 'EPERM':
    case 'EBUSY':
    case 'EROFS':
      return 'The panel is not allowed to change it, or another program is using it.';
    case 'ENOTEMPTY':
      return 'Something was added to the folder while it was being deleted.';
    case 'ENOSPC':
      return 'The disk is full.';
    case 'ENAMETOOLONG':
      return 'The path would be too long.';
  }
  logger.warn('A file action failed for one of several items.', {
    serverId,
    err: serializeError(err, { includeStack: false }),
  });
  return 'Something went wrong with it. Check the panel logs for details.';
}

/**
 * The chosen paths, each once, and without what is inside another chosen folder (it goes
 * with that folder). One that leads out of the scope stays in the list, to fail by itself.
 */
function normalize(serverId, paths) {
  if (!Array.isArray(paths) || !paths.length) throw httpError(400, 'Select at least one file or folder.');
  if (paths.length > MAX_ITEMS) throw httpError(400, `Select at most ${MAX_ITEMS} items at a time.`);
  const items = new Set();
  for (const raw of paths) {
    try {
      items.add(files.resolvePath(serverId, String(raw)).rel);
    } catch {
      items.add(String(raw));
    }
  }
  const insideAnother = (item) => {
    for (let at = item.lastIndexOf('/'); at > 0; at = item.lastIndexOf('/', at - 1)) {
      if (items.has(item.slice(0, at))) return true;
    }
    return false;
  };
  return [...items].filter((item) => !insideAnother(item));
}

/** Run `fn` for one item after another. */
async function each(serverId, items, fn) {
  const results = [];
  for (const item of items) {
    try {
      results.push({ path: item, ok: true, ...(await fn(item)) });
    } catch (err) {
      results.push({ path: item, ok: false, error: reason(err, serverId) });
    }
  }
  const failed = results.filter((r) => !r.ok).length;
  return { results, done: results.length - failed, failed };
}

function record(serverId, actor, type, done, verb, outcome, details = {}) {
  if (!outcome.done) return;
  const failed = outcome.failed ? ` ${count(outcome.failed)} could not be ${verb}.` : '';
  recordEvent({
    serverId: serverId || null,
    actor,
    type,
    summary: `${done}.${failed}`,
    details: {
      ...details,
      items: outcome.done,
      failed: outcome.failed,
      paths: outcome.results
        .filter((r) => r.ok)
        .slice(0, MAX_LISTED)
        .map((r) => r.path),
    },
  });
}

/** The destination's name for the history. One that can't be used is refused once, not per item. */
async function destName(serverId, dest) {
  const { abs, rel } = files.resolvePath(serverId, dest);
  files.guardProtected(serverId, rel);
  const st = await fsp.stat(abs).catch(() => null);
  if (!st || !st.isDirectory()) throw httpError(400, 'Destination folder not found.');
  return rel || 'the top folder';
}

/** While files of a server move or go, a start, backup or restore of it has to wait (and the other way round). */
const locked = (label, fn) => {
  const guarded = guardOp(label, fn);
  return (serverId, ...args) => (serverId ? guarded(serverId, ...args) : fn(serverId, ...args));
};

const removeMany = locked('delete files', async (serverId, paths, { actor = 'system' } = {}) => {
  const outcome = await each(serverId, normalize(serverId, paths), (item) =>
    files.remove(serverId, item, { actor, quiet: true })
  );
  const freedBytes = outcome.results.reduce((n, r) => n + (r.freedBytes || 0), 0);
  const done = `Deleted ${count(outcome.done)} (${files.humanBytes(freedBytes)} freed)`;
  record(serverId, actor, 'files-deleted', done, 'deleted', outcome, { freedBytes });
  return { ...outcome, freedBytes };
});

const moveMany = locked('move files', async (serverId, paths, dest, { actor = 'system' } = {}) => {
  const to = await destName(serverId, dest);
  const outcome = await each(serverId, normalize(serverId, paths), async (item) => ({
    to: (await files.move(serverId, item, dest, { actor, quiet: true })).path,
  }));
  record(serverId, actor, 'files-moved', `Moved ${count(outcome.done)} to ${to}`, 'moved', outcome, { to });
  return outcome;
});

const copyMany = locked('copy files', async (serverId, paths, dest, { actor = 'system' } = {}) => {
  const to = await destName(serverId, dest);
  let sizeBytes = 0;
  const links = []; // left out of the copies
  const outcome = await each(serverId, normalize(serverId, paths), async (item) => {
    const made = await files.copy(serverId, item, dest, { actor, quiet: true, alreadyAdded: sizeBytes, links });
    sizeBytes += made.sizeBytes;
    return { to: made.path };
  });
  const done = `Copied ${count(outcome.done)} to ${to} (${files.humanBytes(sizeBytes)})`;
  record(serverId, actor, 'files-copied', done, 'copied', outcome, {
    to,
    sizeBytes,
    ...(links.length ? { linksLeftOut: links.length } : {}),
  });
  return { ...outcome, leftOut: leftOutNote(links) };
});

// ---- Download as one zip ----------------------------------------------------
// Two steps: prepareZip checks everything and answers like any other action, then a plain
// link fetches the zip. A download that starts can't say anymore what is missing from it.

const waiting = new Map(); // token -> { serverId, userId, filename, entries, expires }

function dropExpired() {
  for (const [token, zip] of waiting) if (zip.expires < Date.now()) waiting.delete(token);
  while (waiting.size >= MAX_ZIPS_WAITING) waiting.delete(waiting.keys().next().value);
}

/**
 * Check a selection and list what goes into its zip. Links are left out, never followed.
 * @param {string|null} serverId
 * @param {string[]} paths
 * @param {{ userId?: number, maxBytes?: number, maxFiles?: number, serverName?: string }} [opts]
 * @returns {Promise<{token: string, files: number, bytes: number, results: object[], done: number, failed: number}>}
 */
async function prepareZip(
  serverId,
  paths,
  { userId, maxBytes = MAX_ZIP_BYTES, maxFiles = MAX_ZIP_FILES, serverName = '' } = {}
) {
  const items = normalize(serverId, paths);
  const parents = new Set(items.map((item) => path.posix.dirname(item)));
  const parent = parents.size === 1 ? [...parents][0] : '.';
  const nameOf = (rel) => (parent === '.' ? rel : rel.slice(parent.length + 1));
  const entries = [];
  let bytes = 0;
  let fileCount = 0;

  const addFile = (rel, size) => {
    bytes += size;
    fileCount += 1;
    if (bytes > maxBytes || fileCount > maxFiles) {
      const limit = `${files.humanBytes(maxBytes)} and ${maxFiles.toLocaleString('en-US')} files`;
      throw Object.assign(
        httpError(413, `That is too much for one zip (the limit is ${limit}). Select fewer items, or make a backup.`),
        { tooMuch: true }
      );
    }
    entries.push({ rel, name: nameOf(rel) });
  };
  const addFolder = async (abs, rel) => {
    const inside = await fsp.readdir(abs, { withFileTypes: true });
    const before = entries.length;
    for (const e of inside) {
      const childRel = `${rel}/${e.name}`;
      if (!serverId && isPanelPath(childRel)) continue;
      const childAbs = path.join(abs, e.name);
      if (e.isDirectory()) await addFolder(childAbs, childRel);
      else if (e.isFile()) addFile(childRel, (await fsp.stat(childAbs)).size);
    }
    if (entries.length === before) entries.push({ rel, name: `${nameOf(rel)}/`, folder: true });
  };

  const results = [];
  for (const item of items) {
    const before = { entries: entries.length, bytes, fileCount };
    try {
      const { abs, rel } = files.resolvePath(serverId, item);
      files.guardProtected(serverId, rel, { whole: true });
      if (!rel) throw httpError(400, 'Cannot download the root folder. Open it and select what is inside.');
      const st = await fsp.lstat(abs);
      if (st.isDirectory()) await addFolder(abs, rel);
      else if (st.isFile()) addFile(rel, st.size);
      else throw httpError(400, 'It is a link or a special file, and those are not put in a zip.');
      results.push({ path: item, ok: true });
    } catch (err) {
      if (err.tooMuch) throw err;
      // A folder that could only be read in part is left out as a whole, as the answer says.
      entries.length = before.entries;
      ({ bytes, fileCount } = before);
      results.push({ path: item, ok: false, error: reason(err, serverId) });
    }
  }
  const failed = results.filter((r) => !r.ok).length;
  const answer = { results, done: results.length - failed, failed, files: fileCount, bytes, token: null };
  if (!answer.done) return answer;

  const only = items.length === 1 ? path.posix.basename(items[0]) : '';
  const folder = parent === '.' ? serverName || 'files' : path.posix.basename(parent);
  dropExpired();
  answer.token = crypto.randomBytes(18).toString('base64url');
  waiting.set(answer.token, {
    serverId: serverId || null,
    userId,
    filename: `${only || `${folder}-${count(items.length).replace(' ', '-')}`}.zip`,
    entries,
    expires: Date.now() + ZIP_TTL_MS,
  });
  return answer;
}

/** The prepared zip behind a link: only for who prepared it, in the same place, for two minutes. */
function preparedZip(serverId, token, { userId } = {}) {
  const zip = waiting.get(token);
  if (!zip || zip.expires < Date.now() || zip.serverId !== (serverId || null) || zip.userId !== userId) {
    throw httpError(404, 'That download has expired. Select the files again.');
  }
  return zip;
}

/** Open one file for the zip. Its path is checked again here, because a running server changes its folder. */
async function openEntry(serverId, rel) {
  const { abs } = files.resolvePath(serverId, rel);
  files.guardProtected(serverId, rel);
  const handle = await fsp.open(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw httpError(400, 'It is not a file anymore.');
    if (st.size > SMALL_FILE_BYTES) {
      // Only what was there when it was opened, or a growing log never ends.
      return { source: handle.createReadStream({ start: 0, end: st.size - 1 }), date: st.mtime };
    }
    const source = await handle.readFile();
    await handle.close();
    return { source, date: st.mtime };
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

/**
 * Stream a prepared zip into `res`. A file that is gone or can't be read by now is left
 * out and named in a text file inside the zip, so an incomplete one says so. Anything
 * worse cuts the connection: the browser then shows a failed download, not a small one.
 */
async function sendZip(zip, res) {
  const { ZipArchive } = require('archiver');
  const archive = new ZipArchive({ zlib: { level: 6 } });
  let stopped = false;
  let stop;
  const ended = new Promise((resolve) => {
    stop = () => {
      stopped = true;
      resolve();
    };
  });
  archive.on('error', (err) => {
    logger.error('A zip download failed.', { serverId: zip.serverId, err: serializeError(err) });
    res.destroy();
    stop();
  });
  res.on('close', () => {
    if (!res.writableFinished) archive.abort();
    stop();
  });
  archive.pipe(res);

  const add = async (source, data) => {
    const written = new Promise((resolve) => {
      archive.once('entry', resolve);
    });
    archive.append(source, data);
    await Promise.race([written, ended]);
  };
  const leftOut = [];
  for (const entry of zip.entries) {
    if (stopped) return;
    if (entry.folder) {
      await add(Buffer.alloc(0), { name: entry.name, type: 'directory' });
      continue;
    }
    let opened;
    try {
      opened = await openEntry(zip.serverId, entry.rel);
    } catch (err) {
      leftOut.push(`${entry.name}: ${reason(err, zip.serverId)}`);
      continue;
    }
    await add(opened.source, { name: entry.name, date: opened.date });
    if (stopped && typeof opened.source.destroy === 'function') opened.source.destroy();
  }
  if (stopped) return;
  if (leftOut.length) {
    logger.warn('A zip download is missing files that could not be read.', {
      serverId: zip.serverId,
      missing: leftOut.length,
    });
    const text = `These files could not be read and are not in this zip:\n\n${leftOut.join('\n')}\n`;
    await add(Buffer.from(text), { name: 'NOT-INCLUDED.txt' });
  }
  await Promise.race([archive.finalize(), ended]);
}

module.exports = { removeMany, moveMany, copyMany, prepareZip, preparedZip, sendZip, MAX_ITEMS };
