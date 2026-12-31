// @ts-nocheck - node-tar's entries are only loosely typed.
'use strict';

// Unpack a tar stream (Docker's archive of a folder) into a folder, with the
// limits and path rules the other imports have. Only files and folders are
// written: a link could point anywhere on this machine.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const tar = require('tar');
const httpError = require('./httpError');
const { safeJoin } = require('../storage/pathGuard');
const { MAX_EXTRACT_BYTES, MAX_EXTRACT_ENTRIES } = require('./zip');

const FILES = new Set(['File', 'OldFile', 'ContiguousFile']);
const BLOCK = 512;

/** Why a name was left out. The words a person reads are the caller's. */
const SKIP = {
  LINK: 'link',
  SPECIAL: 'special', // a device, a pipe
  OUTSIDE: 'outside', // it leads out of the folder
  NAME: 'name', // the path guard or this machine's disk has no such name
  CASE: 'case', // the disk can't tell it from a name that is there already
};

/** Whether the disk under `dir` takes "World" and "world" for the same name. */
function ignoresCase(dir) {
  const name = path.basename(dir);
  const flipped = name === name.toUpperCase() ? name.toLowerCase() : name.toUpperCase();
  if (flipped === name) return process.platform === 'win32' || process.platform === 'darwin';
  try {
    return (
      fs.statSync(path.join(path.dirname(dir), flipped), { bigint: true }).ino ===
      fs.statSync(dir, { bigint: true }).ino
    );
  } catch {
    return false;
  }
}

/** The chunks of a stream. node-tar takes an archive that stops between two files for a complete one. */
async function* untilTheEnd(stream) {
  let tail = Buffer.alloc(0);
  for await (const chunk of stream) {
    tail = (chunk.length >= BLOCK ? chunk : Buffer.concat([tail, chunk])).subarray(-BLOCK);
    yield chunk;
  }
  if (tail.length < BLOCK || tail.some((b) => b !== 0)) throw new Error('The archive ended too early.');
}

/**
 * The first folder of every name (the archived folder itself) is dropped.
 * Rejects on a cut-off stream, a write that failed, a limit, or an abort; what
 * was written until then is the caller's to delete. A folder that is left out
 * is named once, not again for everything in it.
 * @returns {Promise<{ files: number, bytes: number, skipped: { name: string, reason: string }[] }>}
 */
async function extractTarStream(
  stream,
  dest,
  {
    maxBytes = MAX_EXTRACT_BYTES,
    maxEntries = MAX_EXTRACT_ENTRIES,
    signal,
    onProgress = () => {},
    caseInsensitive = ignoresCase(dest),
  } = {}
) {
  let entries = 0;
  let files = 0;
  let bytes = 0;
  const skipped = [];
  const leftOut = new Set();
  const seen = new Map(); // a name in small letters -> the name that has it
  const hardLinks = []; // [name, the name of the file it is another name of]
  const inner = (name) => String(name).split('/').slice(1).join('/').replace(/\/+$/, '');
  const skip = (name, reason) => {
    if (leftOut.has(name)) return;
    leftOut.add(name);
    skipped.push({ name, reason });
  };

  /** Why this name can't be written, with the first part of it that is to blame, or null. */
  const refused = (rel) => {
    const parts = rel.split('/');
    if (rel.split(/[\\/]/).includes('..')) return [rel, SKIP.OUTSIDE];
    let at = '';
    for (const part of parts) {
      at = at ? `${at}/${part}` : part;
      if (leftOut.has(at)) return [at, null];
      // Windows reads "\" as the start of a folder, and has no names with these at all.
      if (process.platform === 'win32' && /[\\*"\x01-\x1f]/.test(part)) return [at, SKIP.NAME];
      if (part.includes(':')) return [at, SKIP.NAME]; // the path guard refuses it on every system
      if (caseInsensitive) {
        const folded = at.toLowerCase();
        const has = seen.get(folded);
        if (has !== undefined && has !== at) return [at, SKIP.CASE];
        seen.set(folded, at);
      }
    }
    try {
      safeJoin(dest, rel);
      return null;
    } catch {
      return [rel, SKIP.OUTSIDE];
    }
  };

  // A throw in here ends the copy.
  const filter = (_name, entry) => {
    entries += 1;
    const rel = inner(entry.header.path?.includes('\\') ? entry.header.path : entry.path);
    if (!rel) return true; // the folder itself
    if (entries > maxEntries) {
      throw httpError(413, `The server has too many files (more than ${maxEntries.toLocaleString('en-US')}).`);
    }
    const no = refused(rel);
    if (no) {
      skip(...no);
      return false;
    }
    if (entry.type === 'Directory') {
      entry.mode = (entry.mode & 0o777) | 0o700;
      return true;
    }
    if (entry.type === 'Link') {
      hardLinks.push([rel, inner(entry.linkpath)]);
      return false;
    }
    if (!FILES.has(entry.type)) {
      seen.delete(rel.toLowerCase()); // it isn't written, so the name stays free
      skip(rel, entry.type === 'SymbolicLink' ? SKIP.LINK : SKIP.SPECIAL);
      return false;
    }
    bytes += entry.size || 0;
    if (bytes > maxBytes) throw httpError(413, `The server is larger than ${Math.round(maxBytes / 1024 ** 3)} GB.`);
    entry.mode = (entry.mode & 0o777) | 0o600;
    files += 1;
    onProgress(bytes);
    return true;
  };

  signal?.throwIfAborted();
  const onAbort = () => stream.destroy(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await tar.extract({
      input: untilTheEnd(stream),
      cwd: dest,
      strip: 1,
      preserveOwner: false,
      filter,
      // Without this a file that could not be written is only a warning, and the copy would look complete.
      strict: true,
    });
  } catch (err) {
    signal?.throwIfAborted();
    throw err.code === 'ENOSPC' ? httpError(507, 'The disk is full.') : err;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    stream.destroy();
  }

  for (const [name, target] of hardLinks) {
    signal?.throwIfAborted();
    try {
      const to = safeJoin(dest, name);
      await fsp.mkdir(path.dirname(to), { recursive: true });
      const from = safeJoin(dest, target);
      bytes += (await fsp.stat(from)).size;
      if (bytes > maxBytes) throw new Error('over the limit');
      await fsp.copyFile(from, to);
      files += 1;
    } catch (err) {
      if (err.code === 'ENOSPC') throw httpError(507, 'The disk is full.');
      skip(name, SKIP.LINK);
    }
  }
  return { files, bytes, skipped };
}

module.exports = { extractTarStream, SKIP };
