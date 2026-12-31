'use strict';

// Which paths under the data folder belong to the panel itself. Pages and API routes
// don't list, read, download, search or change them:
//   - the database
//   - every hidden file at the top (.secret-key, .session-secret)
//   - backups/_panel, the copies of that database

const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');

/**
 * panel.db with its -wal, -shm and -journal, and a copy somebody set aside next to it:
 * a panel-new.db from going back to an older version (docs/backups.md), or a panel.db.bak.
 */
const DATABASE_FILE = /^panel.*\.db/;

/** The folder of the panel's own snapshots, relative to the data folder. */
const SNAPSHOT_DIR = 'backups/_panel';

/** The name as the system reads it: letter case and trailing dots don't matter everywhere. */
const canonical = (rel) =>
  String(rel)
    .split(/[\\/]/)
    .filter((part) => part && part !== '.')
    .map((part) => part.replace(/(?<=[^. ])[. ]+$/, '').toLowerCase());

function isPanelPath(rel) {
  const parts = canonical(rel);
  if (!parts.length) return false;
  if (parts[0].startsWith('.') || DATABASE_FILE.test(parts[0])) return true;
  return `${parts.join('/')}/`.startsWith(`${SNAPSHOT_DIR}/`);
}

/**
 * Where `rel` really is: a link or a short Windows name ("BACKUP~1") counts as the file
 * it stands for.
 */
function realRel(rel) {
  let dir = path.resolve(config.dataDir, rel);
  const tail = [];
  for (;;) {
    try {
      const real = path.join(fs.realpathSync.native(dir), ...tail);
      return path.relative(fs.realpathSync.native(config.dataDir), real);
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return rel;
      tail.unshift(path.basename(dir));
      dir = parent;
    }
  }
}

/** True when `rel` (relative to the data folder) is one of the panel's own files, or inside its folders. */
function isPanelFile(rel) {
  return isPanelPath(rel) || isPanelPath(realRel(rel));
}

/** True for a folder that has panel files somewhere inside it: the data folder itself, and backups/. */
function holdsPanelFiles(rel) {
  return [rel, realRel(rel)].some((r) => `${SNAPSHOT_DIR}/`.startsWith(canonical(r).concat('').join('/')));
}

module.exports = { isPanelPath, isPanelFile, holdsPanelFiles, SNAPSHOT_DIR };
