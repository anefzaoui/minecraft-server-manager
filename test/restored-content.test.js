'use strict';

// After a restore the mod list says what is in the folder: real backups, real files,
// the real list. Only Docker is stood in for.

require('./helpers/env');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const app = require('./helpers/app');
const db = require('../src/db');

const containers = require('../src/docker/containers');
containers.inspectStatus = async () => ({ exists: false });
const servers = require('../src/services/servers');
servers.stopServerUnguarded = async () => {};
const indexer = require('../src/storage/indexer');
indexer.diskFree = async () => ({ free: 1e15 });
indexer.scheduleScan = () => {};

const { dataPath } = require('../src/storage/pathGuard');
const { recordEvent } = require('../src/events');
const backups = require('../src/services/backups');
const mods = require('../src/services/mods');
const { followRestoredFiles } = require('../src/services/restoredContent');

const ID = 'srv_back';
const at = (file) => dataPath('servers', ID, 'mods', file);
const onDisk = () =>
  Object.fromEntries(
    fs
      .readdirSync(at(''))
      .sort()
      .map((f) => [f, fs.readFileSync(at(f), 'utf8')])
  );

/** A build in the library. Its bytes are its id, so every build has its own hash. */
function library(name, version, filename = `${name.toLowerCase()}-${version}.jar`) {
  const id = `${name}@${version}`;
  const rel = `library/mods/${id}.jar`;
  fs.mkdirSync(path.dirname(dataPath(rel)), { recursive: true });
  fs.writeFileSync(dataPath(rel), id);
  db.run(
    `INSERT INTO library_files (id, category, name, filename, rel_path, sha256, size_bytes, platform, project_id, version)
     VALUES (?, 'mod', ?, ?, ?, ?, ?, 'modrinth', ?, ?)`,
    ...[id, name, filename, rel, crypto.createHash('sha256').update(id).digest('hex'), id.length, `p-${name}`, version]
  );
  return { id, filename };
}
/** Installed by hand: its file, and its entry in the list. */
function install(name, version, { filename, off = false } = {}) {
  const lib = library(name, version, filename);
  fs.writeFileSync(at(lib.filename + (off ? '.disabled' : '')), lib.id);
  db.run(
    `INSERT INTO server_content (id, server_id, library_id, kind, managed_by, name, filename, version, enabled)
     VALUES (?, ?, ?, 'mod', 'overlay', ?, ?, ?, ?)`,
    ...[`c_${name}`, ID, lib.id, name, lib.filename, version, off ? 0 : 1]
  );
  return lib;
}
function remove(name) {
  const { filename } = db.get('SELECT filename FROM server_content WHERE id = ?', `c_${name}`);
  fs.rmSync(at(filename), { force: true });
  fs.rmSync(at(`${filename}.disabled`), { force: true });
  db.run('DELETE FROM server_content WHERE id = ?', `c_${name}`);
}
const history = () => db.all("SELECT summary FROM events WHERE type = 'mods-restored'").map((e) => e.summary);
const listed = async () =>
  (await mods.listContent(ID)).map((m) =>
    [m.name, m.version, m.source, m.missing ? 'missing' : m.enabled ? 'on' : 'off'].filter(Boolean).join(' ')
  );
const restore = (b) => backups.restoreBackup(ID, b.id, { skipSafety: true });

beforeEach(() => {
  for (const t of ['events', 'update_checks', 'server_content', 'library_files', 'backups', 'servers']) {
    db.run(`DELETE FROM ${t}`);
  }
  app.seedServer(ID);
  db.run("UPDATE servers SET type = 'FABRIC', mc_version = '1.21.8' WHERE id = ?", ID);
  fs.rmSync(dataPath('servers', ID), { recursive: true, force: true });
  fs.mkdirSync(at(''), { recursive: true });
});

test('mods added, removed and updated since the backup', async () => {
  install('Kept', '1');
  install('Removed', '1');
  install('Sleeping', '1', { off: true });
  install('Updated', '1');
  install('Samename', '1', { filename: 'samename.jar' });
  db.run("UPDATE server_content SET update_pinned = 1 WHERE id = 'c_Kept'");
  const files = onDisk();
  const backup = await backups.createBackup(ID);

  for (const name of ['Removed', 'Sleeping', 'Updated', 'Samename']) remove(name);
  install('Updated', '2');
  install('Samename', '2', { filename: 'samename.jar' });
  install('Added', '1');
  db.run(
    "INSERT INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name) VALUES ('content', 'c_Added', '1', 'x', '2')"
  );
  await restore(backup);

  const now = [
    'Kept 1 overlay on',
    'Removed 1 overlay on',
    'Samename 1 overlay on',
    'Sleeping 1 overlay off',
    'Updated 1 overlay on',
  ];
  assert.equal(
    db.get('SELECT COUNT(*) AS n FROM server_content WHERE server_id = ?', ID).n,
    now.length,
    'before anybody opens the Mods tab'
  );
  assert.deepEqual(await listed(), now);
  assert.deepEqual(onDisk(), files, 'the folder is as the backup had it');
  assert.equal(db.get("SELECT update_pinned AS p FROM server_content WHERE id = 'c_Kept'").p, 1);
  assert.equal(db.get("SELECT enabled AS e FROM server_content WHERE name = 'Sleeping'").e, 0);
  assert.equal(db.get("SELECT 1 FROM update_checks WHERE subject_id = 'c_Added'"), undefined);
  assert.deepEqual(history(), [
    'The mod list follows the restored files. Not in the backup: Added. Back again: Removed, Sleeping. Back on the build from then: Samename 1, Updated 1.',
  ]);

  await mods.reapplyOverlay(ID); // the end of every pack update
  assert.deepEqual(onDisk(), files, 'nothing from later comes back');
});

test('a restore that changes nothing in the list says nothing', async () => {
  install('Kept', '1');
  const backup = await backups.createBackup(ID);
  await restore(backup);
  assert.deepEqual(await listed(), ['Kept 1 overlay on']);
  assert.deepEqual(history(), []);
});

test("a pack's own mods stay the pack's, also when the library has the same file", async () => {
  db.run("UPDATE servers SET type = 'MODRINTH' WHERE id = ?", ID);
  const jei = library('Jei', '1');
  fs.writeFileSync(at(jei.filename), jei.id);
  fs.writeFileSync(
    dataPath('servers', ID, '.modrinth-modpack-manifest.json'),
    JSON.stringify({ files: [`mods/${jei.filename}`] })
  );
  install('Mine', '1');
  const backup = await backups.createBackup(ID);
  remove('Mine');
  await restore(backup);
  assert.deepEqual(await listed(), ['jei 1 pack on', 'Mine 1 overlay on']);
  assert.deepEqual(history(), ['The mod list follows the restored files. Back again: Mine.']);
});

test('a pack that keeps no list of its files: the history tells which mod was added by hand', async () => {
  db.run("UPDATE servers SET type = 'GTNH' WHERE id = ?", ID);
  const pack = library('Packmod', '1');
  fs.writeFileSync(at(pack.filename), pack.id);
  const mine = install('Mine', '1');
  recordEvent({
    serverId: ID,
    type: 'mod-installed',
    summary: 'Installed Mine.',
    details: { filename: mine.filename },
  });
  const backup = await backups.createBackup(ID);
  remove('Mine');
  await restore(backup);
  assert.deepEqual(await listed(), ['Mine 1 overlay on', 'packmod 1 pack on']);
});

/** The list, as the database has it. */
const entries = () => db.all('SELECT * FROM server_content WHERE server_id = ? ORDER BY id', ID).map((r) => ({ ...r }));

/** A restore that would change every kind of entry. */
async function changedSince() {
  install('Removed', '1');
  install('Updated', '1');
  const backup = await backups.createBackup(ID);
  remove('Removed');
  remove('Updated');
  install('Updated', '2');
  install('Added', '1');
  return backup;
}

test('a mods folder that cannot be read is not an empty one: the list stays', async (t) => {
  const backup = await changedSince();
  const before = entries();
  const real = fsp.readdir;
  t.mock.method(fsp, 'readdir', async (dir, ...rest) => {
    if (path.resolve(String(dir)) === path.resolve(at('')))
      throw Object.assign(new Error('not allowed'), { code: 'EACCES' });
    return real(dir, ...rest);
  });
  await assert.rejects(followRestoredFiles(ID), { code: 'EACCES' });
  assert.deepEqual(await restore(backup), { ok: true });
  assert.deepEqual(entries(), before);
  assert.deepEqual(history(), []);
});

test('no mods folder at all is an empty one', async () => {
  install('Added', '1');
  fs.rmSync(at(''), { recursive: true });
  assert.deepEqual((await followRestoredFiles(ID)).gone, ['Added']);
  assert.deepEqual(entries(), []);
});

test('a file that cannot be read halfway leaves the list as it was', async (t) => {
  const backup = await changedSince();
  const before = entries();
  const real = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (file, ...rest) => {
    if (String(file) === at('updated-1.jar')) return real(at('vanished.jar'), ...rest);
    return real(file, ...rest);
  });
  assert.deepEqual(await restore(backup), { ok: true });
  assert.deepEqual(entries(), before);
  assert.deepEqual(history(), []);
  t.mock.restoreAll();
  await followRestoredFiles(ID);
  assert.equal(history().length, 1, 'the same files are fine once they can be read');
});

test('an error halfway through writing leaves the list as it was', async (t) => {
  const backup = await changedSince();
  const before = entries();
  const real = db.run;
  let writes = 0;
  t.mock.method(db, 'run', (sql, ...params) => {
    if (sql.includes('INSERT INTO server_content')) throw new Error('disk full');
    if (/(UPDATE|DELETE FROM) server_content/.test(sql)) writes += 1;
    return real(sql, ...params);
  });
  assert.deepEqual(await restore(backup), { ok: true });
  assert.ok(writes >= 2, 'entries were changed before the error');
  assert.deepEqual(entries(), before);
  assert.deepEqual(history(), []);
});

test('trouble with the list does not make a restore fail that is done', async (t) => {
  install('Kept', '1');
  const backup = await backups.createBackup(ID);
  t.mock.method(mods, 'contentKindOf', () => {
    throw new Error('no');
  });
  assert.deepEqual(await restore(backup), { ok: true });
});
