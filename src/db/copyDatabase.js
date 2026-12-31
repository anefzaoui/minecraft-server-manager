'use strict';

const { DatabaseSync } = require('node:sqlite');

/**
 * Write a self-contained copy of the open database `conn` to `destPath` and check it.
 * VACUUM INTO reads one consistent state, committed WAL frames included, so no
 * checkpoint is needed; trying to TRUNCATE the WAL from a second connection while the
 * panel's connection holds it open is what breaks the copy. `destPath` may exist when
 * it is empty: the caller can create it first, with the permissions it wants.
 * @param {DatabaseSync} conn
 * @param {string} destPath
 */
function copyDatabase(conn, destPath) {
  conn.exec(`VACUUM INTO '${String(destPath).replace(/'/g, "''")}'`);
  const copy = new DatabaseSync(destPath, { readOnly: true });
  try {
    const verdict = Object.values(copy.prepare('PRAGMA quick_check(1)').get() || {})[0];
    if (verdict !== 'ok') throw new Error(`The copy of the panel database is damaged (${verdict})`);
  } finally {
    copy.close();
  }
}

module.exports = { copyDatabase };
