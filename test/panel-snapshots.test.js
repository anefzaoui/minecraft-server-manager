'use strict';

// Snapshots of the panel's own database: one before every upgrade that changes it, one a
// night, and by hand. Going back to an older version depends on them.

const env = require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const config = require('../src/config');
const db = require('../src/db');
const { migrate } = require('../src/db/migrate');
const snapshots = require('../src/storage/panelSnapshots');

const { version } = require('../package.json');
const ROOT = path.join(config.dataDir, 'backups', '_panel');
const ofKind = (kind) => snapshots.list().filter((s) => s.kind === kind);
const setting = (key) => db.get('SELECT value_json FROM settings WHERE key = ?', key)?.value_json;
const inCopy = (file, sql) => {
  const copy = new DatabaseSync(path.join(ROOT, file), { readOnly: true });
  try {
    return copy.prepare(sql).get();
  } finally {
    copy.close();
  }
};

let n = 900;
/** A migrations folder with one new migration in it. */
function upgradeWith(body) {
  const dir = fs.mkdtempSync(path.join(env.dir, 'mig-'));
  n += 1;
  fs.writeFileSync(path.join(dir, `${n}_probe.js`), `exports.up = (db) => { ${body} };\n`);
  return dir;
}
const clear = () => {
  for (const f of fs.existsSync(ROOT) ? fs.readdirSync(ROOT) : []) fs.rmSync(path.join(ROOT, f));
};

test('a new panel has nothing to save, and notes which version it runs', () => {
  migrate();
  assert.deepEqual(snapshots.list(), []);
  assert.equal(setting('panel_version'), JSON.stringify(version));
  assert.equal(migrate(), 0);
  assert.deepEqual(snapshots.list(), [], 'a start without anything to upgrade saves nothing either');
});

test('an upgrade saves the database as it was, named after both versions', () => {
  db.run("INSERT OR REPLACE INTO settings (key, value_json) VALUES ('probe', '\"before\"')");
  db.run("UPDATE settings SET value_json = '\"0.1.0\"' WHERE key = 'panel_version'");
  migrate({ dir: upgradeWith(`db.run("UPDATE settings SET value_json = '\\"after\\"' WHERE key = 'probe'")`) });
  const [s, ...more] = ofKind('pre-upgrade');
  assert.equal(more.length, 0);
  assert.match(s.file, /^pre-upgrade-\d{4}(-\d\d){5}-v0\.1\.0-to-v\d.*\.db$/);
  assert.equal(s.version, '0.1.0');
  assert.equal(s.toVersion, version);
  assert.ok(s.sizeBytes > 0);
  assert.equal(inCopy(s.file, "SELECT value_json AS v FROM settings WHERE key = 'probe'").v, '"before"');
  assert.equal(setting('probe'), '"after"');
  assert.equal(inCopy(s.file, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version LIKE '9%'").n, 0);
  assert.equal(setting('panel_version'), JSON.stringify(version));
  assert.equal(setting('panel_upgrade'), undefined, 'the upgrade is finished');
  assert.deepEqual(
    fs.readdirSync(ROOT).filter((f) => !f.endsWith('.db')),
    [],
    'no keys, no leftovers'
  );
});

test('coming from a version that left no note, the name says only where it went', () => {
  clear();
  db.run("DELETE FROM settings WHERE key = 'panel_version'");
  migrate({ dir: upgradeWith('') });
  const [s] = ofKind('pre-upgrade');
  assert.match(s.file, /^pre-upgrade-\d{4}(-\d\d){5}-to-v\d/);
  assert.equal(s.version, null);
});

test('an upgrade that stopped halfway keeps the one copy from before it', () => {
  clear();
  const dir = upgradeWith("db.exec('CREATE TABLE probe_half (id INTEGER)')");
  fs.writeFileSync(path.join(dir, '999_broken.js'), "exports.up = () => { throw new Error('nope'); };\n");
  assert.throws(() => migrate({ dir }), /nope/);
  const [first] = ofKind('pre-upgrade');
  for (let i = 0; i < 3; i++) assert.throws(() => migrate({ dir }), /nope/);
  assert.deepEqual(
    ofKind('pre-upgrade').map((s) => s.file),
    [first.file]
  );
  assert.equal(inCopy(first.file, "SELECT 1 AS x FROM sqlite_master WHERE name = 'probe_half'"), undefined);
  // Fixed the next day by a newer version: the first copy is a day old, so that one gets its own.
  const old = { ...JSON.parse(setting('panel_upgrade')), at: Date.now() - 25 * 3600 * 1000 };
  db.run("UPDATE settings SET value_json = ? WHERE key = 'panel_upgrade'", JSON.stringify(old));
  fs.renameSync(path.join(dir, '999_broken.js'), path.join(dir, 'was_broken.js'));
  migrate({ dir: upgradeWith('') });
  assert.equal(ofKind('pre-upgrade').length, 2);
});

test('an upgrade that changed nothing gets a new copy at the next try, in place of the old one', () => {
  clear();
  fs.mkdirSync(ROOT, { recursive: true });
  const earlier = 'pre-upgrade-2026-01-01-00-00-00-v0.1.0-to-v0.2.0.db';
  fs.writeFileSync(path.join(ROOT, earlier), 'x');
  db.run("DELETE FROM settings WHERE key = 'panel_upgrade'");
  const broken = upgradeWith("throw new Error('nope')");
  assert.throws(() => migrate({ dir: broken }), /nope/);
  const [first] = ofKind('pre-upgrade');
  // The older version runs again, and somebody works with it.
  db.run("INSERT OR REPLACE INTO settings (key, value_json) VALUES ('probe', '\"in between\"')");
  for (let i = 0; i < 6; i++) assert.throws(() => migrate({ dir: broken }), /nope/);
  migrate({ dir: upgradeWith('') });
  const [now, ...rest] = ofKind('pre-upgrade');
  assert.notEqual(now.file, first.file);
  assert.equal(inCopy(now.file, "SELECT value_json AS v FROM settings WHERE key = 'probe'").v, '"in between"');
  assert.deepEqual(
    rest.map((s) => s.file),
    [earlier],
    'the copy of an earlier upgrade is still there'
  );
});

test('a renumbered migration does not count as an upgrade that began', () => {
  clear();
  const recorded = db.get("SELECT 1 AS x FROM schema_migrations WHERE version = '012_player_notes'");
  assert.ok(recorded);
  db.run("UPDATE schema_migrations SET version = '011_player_notes' WHERE version = '012_player_notes'");
  const dir = upgradeWith("throw new Error('nope')");
  fs.writeFileSync(path.join(dir, '012_player_notes.js'), 'exports.up = () => {};\n');
  assert.throws(() => migrate({ dir }), /nope/);
  const [first] = ofKind('pre-upgrade');
  assert.ok(db.get("SELECT 1 AS x FROM schema_migrations WHERE version = '012_player_notes'"));
  assert.throws(() => migrate({ dir }), /nope/);
  const all = ofKind('pre-upgrade');
  assert.equal(all.length, 1);
  assert.notEqual(all[0].file, first.file);
});

test('without a snapshot the upgrade does not run, unless it is told to', (t) => {
  clear();
  const dir = upgradeWith("db.exec('CREATE TABLE probe_unsafe (id INTEGER)')");
  const upgraded = () => Boolean(db.get("SELECT 1 AS x FROM sqlite_master WHERE name = 'probe_unsafe'"));
  const broken = t.mock.method(db, 'backupToSync', () => {
    throw new Error('database or disk is full');
  });
  assert.throws(
    () => migrate({ dir }),
    (err) => /Nothing was changed/.test(err.message) && /disk is full/.test(err.message)
  );
  assert.equal(upgraded(), false);
  assert.deepEqual(fs.readdirSync(ROOT), [], 'nothing half-written stays behind');
  config.skipUpgradeSnapshot = true;
  t.after(() => (config.skipUpgradeSnapshot = false));
  assert.equal(migrate({ dir }), 1);
  assert.equal(upgraded(), true);
  assert.equal(broken.mock.callCount(), 1);
});

test('each kind is trimmed on its own, the copies of older versions count as nightly', async () => {
  clear();
  for (const [prefix, count] of [
    ['panel', snapshots.KEEP.nightly + 3],
    ['manual', snapshots.KEEP.manual],
    ['pre-upgrade', 2],
  ])
    for (let i = 0; i < count; i++)
      fs.writeFileSync(path.join(ROOT, `${prefix}-2026-01-${String(i + 1).padStart(2, '0')}-00-00-00.db`), 'x');
  fs.writeFileSync(path.join(ROOT, 'notes.txt'), 'mine');

  const { file } = await snapshots.create('nightly');
  assert.match(file, /^panel-.*\.db$/, 'the name older versions know');
  assert.equal(ofKind('nightly').length, snapshots.KEEP.nightly);
  assert.equal(ofKind('nightly')[0].file, file);
  assert.equal(ofKind('manual').length, snapshots.KEEP.manual);

  const made = await snapshots.createManual({ actor: 'tester' });
  assert.equal(made.kind, 'manual');
  assert.equal(made.version, version);
  assert.equal(ofKind('manual').length, snapshots.KEEP.manual);
  assert.ok(!ofKind('manual').some((s) => s.createdAt.startsWith('2026-01-01')), 'the oldest went');
  assert.equal(ofKind('pre-upgrade').length, 2);
  assert.ok(fs.existsSync(path.join(ROOT, 'notes.txt')), 'a file it does not know stays');
  assert.equal(inCopy(made.file, 'PRAGMA integrity_check').integrity_check, 'ok');
  const event = db.get('SELECT * FROM events ORDER BY id DESC LIMIT 1');
  assert.equal(event.type, 'panel-snapshot');
  assert.equal(event.actor, 'tester');
});

test('a snapshot that fails leaves the others alone, and two at once are refused', async (t) => {
  clear();
  await snapshots.create('nightly');
  const before = fs.readdirSync(ROOT);
  t.mock.method(db, 'backupTo', async () => {
    throw new Error('database or disk is full');
  });
  await assert.rejects(snapshots.create('nightly'), /full/);
  const first = snapshots.createManual();
  await assert.rejects(snapshots.createManual(), { status: 409, message: /already being created/ });
  await assert.rejects(first, { status: 409, message: /not enough free disk space/ });
  assert.deepEqual(fs.readdirSync(ROOT), before);
});

test('only the panel may open the snapshots', { skip: process.platform === 'win32' && 'no POSIX modes' }, async () => {
  clear();
  fs.chmodSync(ROOT, 0o755); // as older versions made it
  const { file } = await snapshots.create('manual');
  assert.equal(fs.statSync(ROOT).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(ROOT, file)).mode & 0o777, 0o600);
});
