'use strict';

// Hot copy of the panel database, run off the main event loop so the (potentially
// slow) rewrite can't stall the panel. Opens its own connection to the same file.

const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { copyDatabase } = require('./copyDatabase');

const { dbPath, destPath } = workerData || {};
const started = Date.now();
try {
  const d = new DatabaseSync(dbPath);
  d.exec('PRAGMA busy_timeout = 10000');
  try {
    copyDatabase(d, destPath);
  } finally {
    d.close();
  }
  parentPort.postMessage({ ok: true, blockedMs: Date.now() - started });
} catch (err) {
  parentPort.postMessage({ ok: false, blockedMs: Date.now() - started, error: String((err && err.message) || err) });
}
