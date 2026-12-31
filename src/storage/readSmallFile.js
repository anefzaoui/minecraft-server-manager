'use strict';

// For files a game server or its owner put there and the panel reads by itself: only
// a plain file inside the data folder, and only up to a size. Never a link, a device,
// or something that never ends.

const fs = require('node:fs');
const { dataPath } = require('./pathGuard');

// Neither exists on Windows. NONBLOCK: opening a named pipe would wait for its other end.
const FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);

/**
 * @param {string[]} parts what dataPath takes
 * @param {number} maxBytes
 * @returns {Buffer | null} null when it isn't there, isn't a plain file, or is too big
 */
function readSmallFile(parts, maxBytes) {
  let fd;
  try {
    const file = dataPath(...parts);
    if (!fs.lstatSync(file).isFile()) return null;
    fd = fs.openSync(file, FLAGS);
    const stat = fs.fstatSync(fd); // what was opened, not what was there a moment ago
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buf = Buffer.alloc(stat.size);
    return buf.subarray(0, fs.readSync(fd, buf, 0, stat.size, 0));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { readSmallFile };
