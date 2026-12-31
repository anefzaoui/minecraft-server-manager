'use strict';

// Puts a snapshot (panelSnapshots.js) in the place of the panel's database. Only for a
// moment when no panel runs on this data folder: before the database is opened at boot, or
// from the helper that replaces the panel (src/services/selfUpdate/).

const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const db = require('../db');
const { dataPath } = require('./pathGuard');
const { SNAPSHOT_DIR } = require('./panelFiles');

const DATABASE = 'panel.db';
const INCOMING = 'panel-incoming.db'; // panelFiles.js hides panel*.db from every page

/**
 * Open a database only to read it, and leave nothing behind. Even a read-only connection makes
 * a -wal file when there is none, dated now, and lastUsed() would take that for use. Nobody
 * writes to the file meanwhile, so SQLite may treat it as one that can't change.
 * @param {string} file
 */
function openToRead(file) {
  const url = pathToFileURL(file);
  if (!fs.existsSync(`${file}-wal`)) url.searchParams.set('immutable', '1');
  return new DatabaseSync(url, { readOnly: true });
}

/** The migrations a database has been through. @param {string} file */
function migrations(file) {
  const conn = openToRead(file);
  try {
    return conn
      .prepare('SELECT version FROM schema_migrations ORDER BY version')
      .all()
      .map((row) => row.version)
      .join();
  } finally {
    conn.close();
  }
}

/** Whether the panel's database still has the layout of `snapshot`. Unreadable counts as no. */
function sameLayoutAs(/** @type {string} */ snapshot) {
  db.close();
  try {
    return migrations(dataPath(DATABASE)) === migrations(dataPath(SNAPSHOT_DIR, snapshot));
  } catch {
    return false;
  }
}

/**
 * The servers as a snapshot has them; none when it can't be read.
 * @param {string} snapshot
 * @returns {any[]}
 */
function readServers(snapshot) {
  try {
    const conn = new DatabaseSync(dataPath(SNAPSHOT_DIR, snapshot), { readOnly: true });
    try {
      return conn.prepare('SELECT id, mc_version FROM servers').all();
    } finally {
      conn.close();
    }
  } catch {
    return [];
  }
}

/**
 * When the panel's database was last written to, in milliseconds: the newest line in its
 * history, or the file's own time. Copying the data folder changes the second, not the first.
 */
function lastUsed() {
  db.close();
  // Before anything opens it: that alone can change them.
  const written = ['', '-wal'].map(
    (end) => fs.statSync(dataPath(`${DATABASE}${end}`), { throwIfNoEntry: false })?.mtimeMs ?? 0
  );
  let newest = 0;
  try {
    const conn = openToRead(dataPath(DATABASE));
    try {
      const row = conn.prepare('SELECT max(created_at) AS at FROM events').get();
      newest = Date.parse(`${String(row?.at).replace(' ', 'T')}Z`) || 0;
    } finally {
      conn.close();
    }
  } catch {
    /* the file's time has to do */
  }
  return Math.max(newest, ...written);
}

/**
 * The copy is made and checked first, next to the database, so until the last step the old
 * one is whole. Cut off in between, doing it again gives the same result.
 * @param {string} snapshot a file name in backups/_panel
 * @param {{ orMoveIt?: boolean }} [o] orMoveIt: when the disk has no room for a copy, use the
 *   snapshot itself
 * @returns {boolean} false: there is no such snapshot anymore, and nothing was changed
 */
function replaceWith(snapshot, { orMoveIt = false } = {}) {
  db.close();
  const source = dataPath(SNAPSHOT_DIR, snapshot);
  const incoming = dataPath(INCOMING);
  if (!orMoveIt || fs.existsSync(source)) {
    try {
      fs.copyFileSync(source, incoming);
    } catch (err) {
      fs.rmSync(incoming, { force: true });
      if (!orMoveIt || /** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOSPC') throw err;
      fs.renameSync(source, incoming);
    }
  } else if (!fs.existsSync(incoming)) {
    return false;
  }
  const conn = new DatabaseSync(incoming, { readOnly: true });
  try {
    const verdict = Object.values(conn.prepare('PRAGMA quick_check(1)').get() || {})[0];
    if (verdict !== 'ok') throw new Error(`The snapshot is damaged (${verdict}).`);
  } finally {
    conn.close();
  }
  const fd = fs.openSync(incoming, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  // They belong to the database that goes, and would damage the one that comes.
  fs.rmSync(dataPath(`${DATABASE}-wal`), { force: true });
  fs.rmSync(dataPath(`${DATABASE}-shm`), { force: true });
  fs.renameSync(incoming, dataPath(DATABASE));
  return true;
}

module.exports = { sameLayoutAs, readServers, lastUsed, replaceWith };
