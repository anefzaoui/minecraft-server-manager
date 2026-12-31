'use strict';

// SQLite via Node's built-in node:sqlite (synchronous, zero native deps).
// This thin wrapper is the only module that touches the driver, so swapping
// to libsql/better-sqlite3 later means changing this file alone.

const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const config = require('../config');
const logger = require('../logger')('db');

let db = null;

// Prepared statements are reusable across calls in node:sqlite, so cache them
// keyed on the SQL text instead of re-parsing on every run/get/all. Keep that text
// the same from call to call: pass a list as one parameter,
// `IN (SELECT value FROM json_each(?))` with JSON.stringify(list), because
// `IN (?, ?, …)` is a new statement for every list length. The panel has under 400
// distinct texts; the cap only matters for ones that vary (an UPDATE of whichever
// columns changed). It drops the least recently used statement, which is safe:
// run/get/all finish with a statement before they return, so none is in use.
const STMT_CACHE_MAX = 500;
const stmtCache = new Map(); // least recently used first

function open() {
  if (db) return db;
  db = new DatabaseSync(path.join(config.dataDir, 'panel.db'));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  logger.debug('Opened the panel database.');
  return db;
}

function prepare(sql) {
  let stmt = stmtCache.get(sql);
  if (stmt) {
    stmtCache.delete(sql); // set() below moves it to the recently used end
  } else {
    stmt = open().prepare(sql);
    if (stmtCache.size >= STMT_CACHE_MAX) stmtCache.delete(stmtCache.keys().next().value);
  }
  stmtCache.set(sql, stmt);
  return stmt;
}

/** Prepared-statement helpers. All synchronous - node:sqlite mirrors better-sqlite3. */
function run(sql, ...params) {
  return prepare(sql).run(...params);
}
function get(sql, ...params) {
  return prepare(sql).get(...params);
}
function all(sql, ...params) {
  return prepare(sql).all(...params);
}
function exec(sql) {
  return open().exec(sql);
}

/** Run `fn` inside a transaction; rolls back on throw. */
function transaction(fn) {
  const d = open();
  d.exec('BEGIN');
  try {
    const result = fn();
    d.exec('COMMIT');
    return result;
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  }
}

function close() {
  if (db) {
    stmtCache.clear();
    db.close();
    db = null;
  }
}

/**
 * Checked copy of the whole database to `destPath`, as one self-contained file. The
 * rewrite runs in a worker thread, so the event loop is never blocked by it.
 * Resolves with the elapsed milliseconds.
 */
function backupTo(destPath) {
  return new Promise((resolve, reject) => {
    const { Worker } = require('node:worker_threads');
    const worker = new Worker(path.join(__dirname, 'vacuum-worker.js'), {
      workerData: { dbPath: path.join(config.dataDir, 'panel.db'), destPath },
    });
    const onMessage = (msg) => {
      // Under `node --watch` (pnpm run dev), Node itself posts the files the
      // worker loaded on this same channel, before the worker's answer.
      if (!msg || typeof msg.ok !== 'boolean') return;
      worker.off('message', onMessage);
      try {
        worker.terminate();
      } catch {}
      if (msg.ok) resolve(msg.blockedMs);
      else reject(new Error(msg.error || 'Panel DB backup failed'));
    };
    worker.on('message', onMessage);
    worker.once('error', (err) => reject(err));
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error(`Panel DB backup worker exited with code ${code}`));
    });
  });
}

/** The same copy, made at once. Only for boot, before migrations, when nothing else runs yet. */
function backupToSync(destPath) {
  require('./copyDatabase').copyDatabase(open(), destPath);
}

module.exports = { open, run, get, all, exec, transaction, close, backupTo, backupToSync };
