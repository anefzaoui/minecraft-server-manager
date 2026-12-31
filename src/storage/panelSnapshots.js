'use strict';

// Copies of the panel's own database in backups/_panel. One file per snapshot, and its
// name says what it is, so it can be picked by hand while the panel doesn't start:
//
//   panel-<time>-v0.15.0.db                    nightly
//   manual-<time>-v0.15.0.db                   the Create Snapshot button
//   pre-upgrade-<time>-v0.15.0-to-v0.16.0.db   before a new version changes the database
//
// Only the nightly ones start with "panel-": versions from before there were kinds
// delete all but the newest 14 files named panel-*.db, and somebody who went back to
// such a version must not lose the others that way.
//
// The key files are left out on purpose. An upgrade never changes .secret-key, so going
// back works with the one in the data folder, and a copied or synced backups folder never
// contains it.
//
// src/storage/panelFiles.js keeps this folder out of every page and route.

const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');
const db = require('../db');
const { dataPath } = require('./pathGuard');
const { SNAPSHOT_DIR } = require('./panelFiles');
const httpError = require('../utils/httpError');
const { serializeError } = require('../utils/logSanitize');
const logger = require('../logger')(path.basename(__filename));

/** @typedef {'nightly' | 'pre-upgrade' | 'manual'} Kind */

/** How many of each kind are kept. @type {Record<Kind, number>} */
const KEEP = { nightly: 14, 'pre-upgrade': 5, manual: 10 };
/** @type {Record<Kind, string>} */
const PREFIX = { nightly: 'panel', 'pre-upgrade': 'pre-upgrade', manual: 'manual' };
const FILE =
  /^(panel|manual|pre-upgrade)-(\d{4}-\d{2}-\d{2})-(\d{2})-(\d{2})-(\d{2})(?:-v(\d[\w.+]*?))?(?:-to-v(\d[\w.+]*))?\.db$/;
const PARTIAL = '.partial';
const HOUR_MS = 3600 * 1000;
// An upgrade that stopped halfway (a container that restarts all day) keeps the copy from
// before its first try: a new one would hold a half-upgraded database, and five of those
// would push out the good one.
const REUSE_MS = 24 * HOUR_MS;

/** @returns {string} */
const appVersion = () => require('../../package.json').version;
/** For a file name: a pre-release like 1.0.0-beta.1 keeps its dots and loses its dash. */
const nameVersion = (v) => String(v).replace(/[^\w.+]/g, '.');

/** The snapshot folder, readable only by the user the panel runs as (where the OS has modes). */
function root() {
  const dir = dataPath(SNAPSHOT_DIR);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch (err) {
    logger.debug('Could not limit who may open the panel snapshot folder.', {
      err: serializeError(err, { includeStack: false }),
    });
  }
  return dir;
}

/** `file` as a list entry, or null when it isn't a snapshot. */
function parse(file) {
  const m = FILE.exec(file);
  if (!m) return null;
  const kind = /** @type {Kind} */ (Object.keys(PREFIX).find((k) => PREFIX[/** @type {Kind} */ (k)] === m[1]));
  return { file, kind, createdAt: `${m[2]} ${m[3]}:${m[4]}:${m[5]}`, version: m[6] || null, toVersion: m[7] || null };
}

/** Every snapshot, newest first. Times are UTC, like the database's own. */
function list() {
  /** @type {string[]} */
  let names;
  try {
    names = fs.readdirSync(dataPath(SNAPSHOT_DIR));
  } catch {
    return []; // none made yet
  }
  return names
    .flatMap((name) => parse(name) || [])
    .map((s) => ({
      ...s,
      sizeBytes: fs.statSync(dataPath(SNAPSHOT_DIR, s.file), { throwIfNoEntry: false })?.size ?? 0,
    }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.file.localeCompare(a.file));
}

/** A free file name. Two in one second: the later one takes the next second. */
function newName(/** @type {string} */ dir, /** @type {Kind} */ kind, versions = '') {
  for (let ms = Date.now(); ; ms += 1000) {
    const stamp = new Date(ms).toISOString().replace(/[:T]/g, '-').slice(0, 19);
    const name = `${PREFIX[kind]}-${stamp}${versions}.db`;
    if (!fs.existsSync(path.join(dir, name)) && !fs.existsSync(path.join(dir, name + PARTIAL))) return name;
  }
}

/**
 * Make the file, private before a byte of the database is in it. It gets its real name
 * only once it is complete, so a copy that was cut off is never taken for a snapshot.
 */
function begin(/** @type {Kind} */ kind, versions = '', { makeRoom = true } = {}) {
  const dir = root();
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(PARTIAL)) continue;
    const st = fs.statSync(path.join(dir, f), { throwIfNoEntry: false });
    if (st && Date.now() - st.mtimeMs > HOUR_MS) fs.rmSync(path.join(dir, f), { force: true });
  }
  const file = newName(dir, kind, versions);
  const partial = path.join(dir, file + PARTIAL);
  fs.closeSync(fs.openSync(partial, 'wx', 0o600));
  return {
    partial,
    finish() {
      putInPlace(partial, path.join(dir, file));
      if (makeRoom) prune(kind, file);
      return file;
    },
    discard: () => fs.rmSync(partial, { force: true }),
  };
}

/** Give a complete copy its real name, once it is on the disk. */
function putInPlace(/** @type {string} */ partial, /** @type {string} */ target) {
  const fd = fs.openSync(partial, 'r+');
  try {
    fs.fsyncSync(fd); // on the disk before anything relies on it
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(partial, target);
}

/** Keep the newest of one kind, and always the one just made (a clock can go backwards). */
function prune(/** @type {Kind} */ kind, /** @type {string} */ justMade) {
  const old = list().filter((s) => s.kind === kind && s.file !== justMade);
  for (const s of old.slice(KEEP[kind] - 1)) remove(s.file);
}

function remove(/** @type {string} */ file) {
  try {
    fs.rmSync(dataPath(SNAPSHOT_DIR, file), { force: true });
  } catch (err) {
    logger.warn('An old panel snapshot could not be deleted.', {
      file,
      err: serializeError(err, { includeStack: false }),
    });
  }
}

/**
 * Take a snapshot of the running panel, off the event loop.
 * @param {Kind} kind
 * @param {{ toVersion?: string, makeRoom?: boolean }} [o] toVersion: for a pre-upgrade one, the
 *   version that comes next; makeRoom: false keeps the older ones until prune() is called
 */
async function create(kind, { toVersion = '', makeRoom = true } = {}) {
  const next = toVersion ? `-to-v${nameVersion(toVersion)}` : '';
  const target = begin(kind, `-v${nameVersion(appVersion())}${next}`, { makeRoom });
  try {
    const blockedMs = await db.backupTo(target.partial);
    return { file: target.finish(), blockedMs };
  } catch (err) {
    target.discard();
    throw err;
  }
}

let manualRunning = false;

/** The Create Snapshot button. */
async function createManual({ actor = 'system' } = {}) {
  if (manualRunning) throw httpError(409, 'A snapshot is already being created.');
  manualRunning = true;
  try {
    const { file } = await create('manual');
    require('../events').recordEvent({ actor, type: 'panel-snapshot', summary: 'Panel snapshot created.' });
    logger.info('Created a panel snapshot.', { file, actor });
    return parse(file);
  } catch (err) {
    if (!/ENOSPC|disk is full/i.test(String(err && /** @type {Error} */ (err).message))) throw err;
    throw httpError(409, 'There is not enough free disk space for a snapshot. Nothing was saved.');
  } finally {
    manualRunning = false;
  }
}

// ---- Upgrades ---------------------------------------------------------------
// Two small notes in the settings table: which version last used this database, and
// which snapshot belongs to an upgrade that hasn't finished.

/** @param {string} key */
function note(key) {
  const row = db.get('SELECT value_json FROM settings WHERE key = ?', key);
  return row ? JSON.parse(String(row.value_json)) : null;
}
/** @param {string} key @param {unknown} value */
function setNote(key, value) {
  db.run('INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)', key, JSON.stringify(value));
}
const hasNotes = () => Boolean(db.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'settings'"));

/**
 * Called by migrate() when an existing database is about to be changed. Without a copy
 * there is no way back to the old version, so a failure stops the start before anything
 * has changed: the old version still runs on this database. MSM_SKIP_UPGRADE_SNAPSHOT=1
 * goes on without one.
 *
 * After an upgrade that failed, `applied` tells the two cases apart. More migrations in
 * than at its snapshot: the database is half-upgraded, and that snapshot stays the one to
 * go back to. As many as then: nothing was upgraded, and the older version may have been
 * in use since, so a new snapshot takes the place of that one. When the panel replaced
 * itself, its helper made the snapshot after the old version had stopped (refresh), and the
 * way back needs exactly that file.
 * @param {number} applied how many migrations the database has
 */
function beforeUpgrade(applied) {
  const pending = hasNotes() ? note('panel_upgrade') : null;
  const kept = Boolean(pending) && list().some((s) => s.file === pending.file);
  if (kept && (pending.byHelper || applied > pending.applied) && Date.now() - pending.at < REUSE_MS) {
    logger.info('Continuing an unfinished upgrade. The snapshot from before it is still there.', {
      file: pending.file,
    });
    return pending.file;
  }
  if (config.skipUpgradeSnapshot) {
    logger.warn('Upgrading the panel database without a snapshot, as MSM_SKIP_UPGRADE_SNAPSHOT asks.');
    return null;
  }
  const from = hasNotes() ? note('panel_version') : null;
  const versions = `${from ? `-v${nameVersion(from)}` : ''}-to-v${nameVersion(appVersion())}`;
  /** @type {ReturnType<typeof begin> | null} */
  let target = null;
  let file;
  try {
    target = begin('pre-upgrade', versions);
    db.backupToSync(target.partial);
    file = target.finish();
  } catch (err) {
    try {
      target?.discard();
    } catch {
      /* the disk is what failed; the next snapshot clears it */
    }
    throw new Error(
      `The panel could not save a snapshot of its database before upgrading it, so it did not start. Nothing was changed, and the version you had before still works. ` +
        `Free some disk space or check that the panel may write to backups/_panel in its data folder, then start it again. ` +
        `To upgrade without a snapshot, set MSM_SKIP_UPGRADE_SNAPSHOT=1. The reason: ${/** @type {Error} */ (err).message}`,
      { cause: err }
    );
  }
  if (hasNotes()) setNote('panel_upgrade', { file, at: Date.now(), applied });
  // One failed start after another must not push out the snapshots of earlier upgrades.
  if (kept && applied === pending.applied) remove(pending.file);
  logger.info('Saved a panel snapshot before upgrading the database.', { file });
  return file;
}

/** Called by migrate() once every migration is in: this version owns the database now. */
function upgradeFinished() {
  if (!hasNotes()) return;
  if (note('panel_version') !== appVersion()) setNote('panel_version', appVersion());
  db.run("DELETE FROM settings WHERE key = 'panel_upgrade'");
}

/**
 * When the panel replaces itself (src/services/selfUpdate/): `file` was made while the panel
 * still ran. Now that it has stopped, make it again under the same name, so nothing from the
 * minute in between is missing, and let the new version's beforeUpgrade() use it.
 * @param {string} file
 */
function refresh(file) {
  const target = dataPath(SNAPSHOT_DIR, file);
  const partial = target + PARTIAL;
  fs.rmSync(partial, { force: true });
  fs.closeSync(fs.openSync(partial, 'wx', 0o600));
  try {
    db.backupToSync(partial);
    putInPlace(partial, target);
  } catch (err) {
    fs.rmSync(partial, { force: true });
    throw err;
  }
  setNote('panel_upgrade', { file, at: Date.now(), byHelper: true });
}

/**
 * Save the database as it is, at once, while no panel runs. It counts as one made by hand, and
 * no other makes room for it.
 * @returns {string} its file name
 */
function keep() {
  const by = hasNotes() ? note('panel_version') : null;
  const target = begin('manual', by ? `-v${nameVersion(by)}` : '', { makeRoom: false });
  try {
    db.backupToSync(target.partial);
    return target.finish();
  } catch (err) {
    target.discard();
    throw err;
  } finally {
    db.close();
  }
}

/**
 * The snapshot to go back to `version` with: the newest one a version made that is not newer
 * than it. An older one is fine too, the version brings it up to date when it starts. One that
 * doesn't say which version made it is never picked.
 * @param {string} version
 * @param {(a: string, b: string) => number | null} compare
 */
function forVersion(version, compare) {
  return list().find((s) => s.version && /** @type {number} */ (compare(s.version, version) ?? 1) <= 0) || null;
}

module.exports = {
  list,
  create,
  createManual,
  beforeUpgrade,
  upgradeFinished,
  refresh,
  keep,
  prune,
  remove,
  forVersion,
  KEEP,
};
