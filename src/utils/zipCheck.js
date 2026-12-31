'use strict';

// Whether a .jar or .zip can be opened, from its last part alone: the list of
// what is inside stands at the end, so a file that was cut off, or a web page
// saved under the name of a mod, has none. Reads that list and nothing else,
// which is quick for a file of any size.
//
// It takes what Java takes (java.util.zip.ZipFile, which is what a server opens
// mods with), and yauzl does not take all of that: something before the archive
// (jars that run by themselves), something after it, odd names inside. A jar the
// server can load must never be refused here.

const fsp = require('node:fs/promises');
const httpError = require('./httpError');
const { MAX_EXTRACT_ENTRIES } = require('./zip');

const END = 0x06054b50; // "PK\5\6", end of the central directory
const END_SIZE = 22;
const END64 = 0x06064b50;
const END64_SIZE = 56;
const LOCATOR64 = 0x07064b50;
const LOCATOR64_SIZE = 20;
const ENTRY = 0x02014b50; // one file in the central directory
const ENTRY_SIZE = 46;
const FILE = 0x04034b50; // the same file's own header, before its data
const CHUNK = 1024 * 1024;

/** @typedef {{ at: number, size: number, offset: number }} Directory where the end record stands, and what it says of the list */

/**
 * @param {string} file
 * @returns {Promise<'' | 'damaged' | 'too-many'>} '' when it can be opened
 */
async function zipProblem(file) {
  const handle = await fsp.open(file, 'r');
  try {
    const { size } = await handle.stat();
    /** @param {number} at @param {number} length @returns {Promise<Buffer>} shorter at the end of the file */
    const read = async (at, length) => {
      const buffer = Buffer.alloc(Math.max(0, Math.min(length, size - at)));
      let got = 0;
      while (at >= 0 && got < buffer.length) {
        const { bytesRead } = await handle.read(buffer, got, buffer.length - got, at + got);
        if (!bytesRead) break;
        got += bytesRead;
      }
      return buffer.subarray(0, got);
    };
    const found = await findDirectory(read, size);
    if (!found) return 'damaged';
    return await walk(read, found);
  } finally {
    await handle.close();
  }
}

/** @param {(at: number, length: number) => Promise<Buffer>} read @param {number} size */
async function findDirectory(read, size) {
  // A comment of up to 65535 bytes may follow the record.
  const start = Math.max(0, size - END_SIZE - 0xffff);
  const tail = await read(start, size - start);
  /** @param {number} at @param {number} signature */
  const isAt = async (at, signature) => {
    const four = at < 0 ? Buffer.alloc(0) : await read(at, 4);
    return four.length === 4 && four.readUInt32LE(0) === signature;
  };
  for (let i = tail.length - END_SIZE; i >= 0; i -= 1) {
    if (tail[i] !== 0x50 || tail.readUInt32LE(i) !== END) continue;
    const at = start + i;
    /** @type {Directory} */
    let found = { at, size: tail.readUInt32LE(i + 12), offset: tail.readUInt32LE(i + 16) };
    const full = await zip64(read, at);
    if (full) found = full;
    const first = found.at - found.size;
    if (at + END_SIZE + tail.readUInt16LE(i + 20) !== size) {
      // More or less follows than the record says: these four bytes may stand here by
      // chance, unless a list and a file are where it says.
      if (!(await isAt(first, ENTRY)) || !(await isAt(first - found.offset, FILE))) continue;
    }
    // Something before the archive moves everything back, never forward: then its start is missing.
    if (first < 0 || first - found.offset < 0) return null;
    return found;
  }
  return null;
}

/** The larger record that archives over 4 GB or 65535 files have as well. */
async function zip64(read, endAt) {
  const locatorAt = endAt - LOCATOR64_SIZE;
  if (locatorAt < 0) return null;
  const locator = await read(locatorAt, LOCATOR64_SIZE);
  if (locator.readUInt32LE(0) !== LOCATOR64) return null;
  // Where it says, or right before the locator when something stands before the archive.
  for (const at of [Number(locator.readBigUInt64LE(8)), locatorAt - END64_SIZE]) {
    if (at < 0) continue;
    const record = await read(at, END64_SIZE);
    if (record.length === END64_SIZE && record.readUInt32LE(0) === END64) {
      return { at, size: Number(record.readBigUInt64LE(40)), offset: Number(record.readBigUInt64LE(48)) };
    }
  }
  return null;
}

/** Every file in the list has to be a whole record, up to the end of the list. */
async function walk(read, { at: end, size }) {
  let at = end - size;
  let part = Buffer.alloc(0);
  let pos = 0;
  let files = 0;
  while (at + ENTRY_SIZE <= end) {
    if (pos + ENTRY_SIZE > part.length) {
      part = await read(at, Math.min(CHUNK, end - at));
      pos = 0;
      if (part.length < ENTRY_SIZE) return 'damaged';
    }
    if (part.readUInt32LE(pos) !== ENTRY) return 'damaged';
    const length = ENTRY_SIZE + part.readUInt16LE(pos + 28) + part.readUInt16LE(pos + 30) + part.readUInt16LE(pos + 32);
    at += length;
    pos += length;
    if (at > end) return 'damaged';
    files += 1;
    if (files > MAX_EXTRACT_ENTRIES) return 'too-many';
  }
  return '';
}

const TOO_MANY = `There are too many files inside (more than ${MAX_EXTRACT_ENTRIES}).`;

/**
 * Throws when this file can't be opened as a .jar or .zip.
 * @param {string} file
 * @param {string} [message] what to say, and what to do about it
 */
async function assertReadableZip(file, message = 'The file is damaged or was cut off. Download it again.') {
  const problem = await zipProblem(file);
  if (problem) throw httpError(400, problem === 'too-many' ? TOO_MANY : message);
}

module.exports = { zipProblem, assertReadableZip };
