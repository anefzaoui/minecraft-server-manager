'use strict';

// Text files that somebody opens in the panel and saves again: whether their bytes
// survive that, and whether they are still the ones that were opened.

const crypto = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const httpError = require('./httpError');

/** Which state of a file somebody has open. @param {Buffer} bytes */
const versionOf = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/** What an editor needs to know about a file. @param {Buffer} bytes */
function forEditor(bytes) {
  const readOnly = !isUtf8(bytes);
  // With its BOM, if it has one. What isn't UTF-8 is mostly Latin-1, and only shown.
  return { content: bytes.toString(readOnly ? 'latin1' : 'utf8'), version: versionOf(bytes), readOnly };
}

/**
 * Whether new content may take the place of what is on disk.
 * @param {Buffer} onDisk
 * @param {string} content
 * @param {string} [version] of the file that was opened
 * @returns {boolean} false when it is the same, so there is nothing to write
 * @throws 409 FILE_CHANGED when the file isn't the one that was opened, 415 when it isn't UTF-8
 */
function mayReplace(onDisk, content, version) {
  if (Buffer.from(content, 'utf8').equals(onDisk)) return false;
  if (version && version !== versionOf(onDisk)) {
    throw Object.assign(httpError(409, 'This file changed since you opened it, so it was not saved.'), {
      code: 'FILE_CHANGED',
    });
  }
  if (!isUtf8(onDisk)) {
    throw httpError(415, 'This file is not saved as UTF-8, and saving it here would damage its special characters.');
  }
  return true;
}

module.exports = { forEditor, mayReplace };
