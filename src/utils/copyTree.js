'use strict';

// Copies of a server's files leave links out (symlinks, and junctions on Windows). A
// link can lead out of the server's folder, a copied one makes two worlds share the
// same files, and on Windows making one fails. The caller says what was left out.

const fsp = require('node:fs/promises');
const path = require('node:path');
const httpError = require('./httpError');

const NAMED = 5;
const posix = (/** @type {string} */ p) => p.split(path.sep).join('/');

/**
 * Copy a file or folder without the links in it.
 * @param {string} from
 * @param {string} to
 * @returns {Promise<string[]>} the links left out, relative to the folder `from` is in
 */
async function copyTree(from, to) {
  /** @type {string[]} */
  const links = [];
  if ((await fsp.lstat(from)).isSymbolicLink()) {
    throw httpError(400, `"${path.basename(from)}" is a link, and links are not copied.`);
  }
  await fsp.cp(from, to, {
    recursive: true,
    filter: async (src) => {
      const st = await fsp.lstat(src).catch(() => null); // gone by now: the copy itself says so
      if (!st?.isSymbolicLink()) return true;
      links.push(posix(path.relative(path.dirname(from), src)));
      return false;
    },
  });
  return links;
}

/**
 * For `archive.directory(dir, name, withoutLinks(links, name))`: keeps links out of a zip.
 * @param {string[]} links collects what was left out
 * @param {string} name the folder's name in that list
 */
function withoutLinks(links, name) {
  return (/** @type {{ name: string, stats?: import('node:fs').Stats }} */ entry) => {
    if (!entry.stats?.isSymbolicLink()) return entry;
    links.push(`${name}/${posix(entry.name)}`);
    return false;
  };
}

/** One sentence for people about what is missing, or null when nothing is. @param {string[]} links */
function leftOutNote(links) {
  if (!links.length) return null;
  const more = links.length > NAMED ? `, and ${links.length - NAMED} more` : '';
  const [what, they] = links.length === 1 ? ['1 link was', 'it'] : [`${links.length} links were`, 'they'];
  return `${what} left out, because ${they} could lead anywhere on this machine: ${links.slice(0, NAMED).join(', ')}${more}.`;
}

module.exports = { copyTree, withoutLinks, leftOutNote };
