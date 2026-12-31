'use strict';

// Automatic updates of the mods a server's owner added (#160): which builds may
// go in by themselves, and what happens around them - a backup, one restart, and
// the way back when the server doesn't come up. Docker, the registries and the
// backups are stood in for; the files, the rows and the history are real.

require('./helpers/env');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { migrate } = require('../src/db/migrate');
migrate();
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');

// Patched before contentUpgrade.js takes them apart.
const containers = require('../src/docker/containers');
const logs = require('../src/docker/logs');
const LOADING = 'Loading 3 mods:\n\t- jade';
const UP = `${LOADING}\nPreparing level "world"\nDone (9.1s)! For help, type "help"`;
const never = () => {};
const world = { calls: [], backups: new Map() };
const BOOTED_AT = '2026-01-20T03:00:00Z';
containers.inspectStatus = async () => {
  world.onLook();
  if (world.status === 'stopped') return { exists: true, status: 'stopped', lastStartedAt: BOOTED_AT };
  if (world.slow) return { exists: true, status: 'starting', health: 'starting', startedAt: BOOTED_AT };
  if (world.up) return { exists: true, status: 'running', health: 'healthy', startedAt: BOOTED_AT };
  return { exists: true, status: 'crashed', exitCode: 1, health: null, startedAt: null, lastStartedAt: BOOTED_AT };
};
logs.fetchLogs = async () => world.log(onDisk());

const servers = require('../src/services/servers');
const backups = require('../src/services/backups');
const mods = require('../src/services/mods');
const library = require('../src/services/library');
const modrinth = require('../src/services/modrinthApi');
const curseforge = require('../src/services/curseforgeApi');
const { runAutoContentUpdates } = require('../src/updates/contentUpgrade');
const { resumeInterrupted } = require('../src/updates/resume');
const { recordEvent } = require('../src/events');
const wake = require('../src/services/wake');
const { heldBy } = require('../src/services/opLock');
const checker = require('../src/updates/checker');
const { modPolicyOf } = require('../src/updates/policies');

const realSetTimeout = global.setTimeout;
// Waiting takes no time, but the clock says it did.
const realNow = Date.now;
let waited = 0;
Date.now = () => realNow() + waited;
global.setTimeout = (fn, ms = 0, ...rest) => {
  waited += ms;
  return realSetTimeout(fn, 0, ...rest);
};

const ID = 'srv_auto';
const dir = () => dataPath('servers', ID, servers.getServer(ID).type === 'FABRIC' ? 'mods' : 'plugins');
const onDisk = () => fs.readdirSync(dir()).sort();
const events = () =>
  db
    .all(
      "SELECT type, summary FROM events WHERE server_id = ? AND type NOT IN ('stop-requested', 'started') ORDER BY id",
      ID
    )
    .map(({ type, summary }) => ({ type, summary }));
const eventTypes = () => events().map((e) => e.type);
const rowOf = (name) => db.get('SELECT * FROM server_content WHERE server_id = ? AND name = ?', ID, name);

// Like the real ones, they write the history that tells the update's own steps from other people's.
servers.stopServer = async (id, { actor = 'system' } = {}) => {
  world.calls.push('stop');
  recordEvent({ serverId: id, actor, type: 'stop-requested', summary: 'Graceful stop requested.' });
  world.status = 'stopped';
  world.onStop();
};
servers.startServer = async (id, { actor = 'system' } = {}) => {
  world.calls.push('start');
  recordEvent({ serverId: id, actor, type: 'started', summary: 'Server start requested.' });
  world.status = 'running';
  world.up = world.bootsWith(onDisk());
  world.onStart();
};
/** What the Stop button does. */
const pressStop = () => {
  recordEvent({ serverId: ID, actor: 'steve', type: 'stop-requested', summary: 'Graceful stop requested.' });
  world.status = 'stopped';
};
servers.ensureOwnership = async () => {};
backups.createBackup = async (id, { reason, forMods }) => {
  assert.equal(forMods, true, 'counted apart from the backups before pack updates');
  world.calls.push(`backup ${reason}`);
  const files = new Map(onDisk().map((f) => [f, fs.readFileSync(path.join(dir(), f))]));
  world.backups.set('bkp_1', files);
  world.onBackup();
  return { id: 'bkp_1' };
};
const restore = async () => {
  world.calls.push('restore');
  fs.rmSync(dir(), { recursive: true });
  fs.mkdirSync(dir());
  for (const [f, body] of world.backups.get('bkp_1')) fs.writeFileSync(path.join(dir(), f), body);
};

/** Registry: project id → builds, newest first, as Modrinth lists them. */
const registry = new Map();
const build = (id, version, day, extra = {}) => ({
  id,
  version_number: version,
  version_type: 'release',
  date_published: `2026-01-${String(day).padStart(2, '0')}T00:00:00Z`,
  loaders: ['fabric'],
  game_versions: ['1.21.8'],
  dependencies: [],
  files: [{ url: 'https://cdn.modrinth.com/x.jar', filename: 'x.jar', primary: true }],
  ...extra,
});
modrinth.getVersions = async (id, { mcVersion } = {}) =>
  (registry.get(id) || []).filter((v) => !mcVersion || v.game_versions.includes(mcVersion));
modrinth.getVersion = async (id) => [...registry.values()].flat().find((v) => v.id === id);
modrinth.getProject = async (id) => ({ id, title: `Mod ${id}` });

function addLibrary(name, version, project, fileId, platform = 'modrinth') {
  const filename = `${name.toLowerCase()}-${version}.jar`;
  const existing = db.get('SELECT * FROM library_files WHERE filename = ?', filename);
  if (existing) return existing;
  const rel = `library/mods/${filename}`;
  fs.mkdirSync(path.dirname(dataPath(rel)), { recursive: true });
  fs.writeFileSync(dataPath(rel), filename);
  db.run(
    `INSERT INTO library_files (id, category, name, filename, rel_path, sha256, size_bytes, platform, project_id, file_id, version, meta_checked_at)
     VALUES (?, 'mod', ?, ?, ?, ?, 10, ?, ?, ?, ?, datetime('now'))`,
    `lib_${filename}`,
    name,
    filename,
    rel,
    crypto.createHash('sha256').update(filename).digest('hex'),
    platform,
    project,
    fileId,
    version
  );
  return db.get('SELECT * FROM library_files WHERE filename = ?', filename);
}

// The download itself is covered elsewhere: hand back the build that was asked for.
mods.resolveDownload = async (_id, ref) => ({ downloadUrl: ref, meta: { ref } });
let failDownload = () => false;
library.downloadToLibrary = async (ref) => {
  const [, project, fileId] = /mod\/([^/]+)\/version\/(.+)$/.exec(ref);
  if (failDownload(project)) throw new Error('Connection reset.');
  world.calls.push(`download ${project}`);
  const version = registry.get(project).find((v) => v.id === fileId).version_number;
  const { name } = db.get(
    'SELECT sc.name FROM server_content sc JOIN library_files lf ON lf.id = sc.library_id WHERE lf.project_id = ?',
    project
  );
  return addLibrary(name, version, project, fileId);
};

/** An installed mod on 1.0 (published on the 5th), with 1.1 found by the last check. */
function seedMod(name, { builds, latest = '1.1', platform = 'modrinth', kind = 'mod' } = {}) {
  const project = `p-${name.toLowerCase()}`;
  registry.set(project, builds || [build(`${name}2`, '1.1', 9), build(`${name}1`, '1.0', 5)]);
  const lib = addLibrary(name, '1.0', project, `${name}1`, platform);
  fs.writeFileSync(path.join(dir(), lib.filename), lib.filename);
  db.run(
    `INSERT INTO server_content (id, server_id, library_id, kind, managed_by, name, filename, version)
     VALUES (?, ?, ?, ?, 'overlay', ?, ?, '1.0')`,
    `c_${name}`,
    ID,
    lib.id,
    kind,
    name,
    lib.filename
  );
  db.run(
    `INSERT INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name)
     VALUES ('content', ?, '1.0', ?, ?)`,
    `c_${name}`,
    `${name}2`,
    latest
  );
}
const setServer = (sql) => db.run(`UPDATE servers SET ${sql} WHERE id = ?`, ID);

beforeEach(() => {
  for (const t of [
    'running_updates',
    'server_content',
    'library_files',
    'update_checks',
    'events',
    'server_packs',
    'servers',
  ]) {
    db.run(`DELETE FROM ${t}`);
  }
  registry.clear();
  db.run(
    `INSERT INTO servers (id, display_name, type, mc_version, port_game, port_rcon, rcon_password_cipher, heap_mb,
       container_memory_mb, status, update_policy, mod_update_policy, env_json)
     VALUES (?, 'Auto', 'FABRIC', '1.21.8', 25900, 25901, 'x', 1024, 1536, 'running', 'notify', 'auto', '{}')`,
    ID
  );
  fs.rmSync(dir(), { recursive: true, force: true });
  fs.mkdirSync(dir(), { recursive: true });
  Object.assign(world, { status: 'running', up: true, slow: false, bootsWith: () => true, calls: [] });
  Object.assign(world, { onBackup: never, onStop: never, onStart: never, onLook: never });
  world.log = () => (world.up ? UP : LOADING);
  world.backups.clear();
  backups.restoreBackup = restore;
  failDownload = () => false;
});

const NOTHING = { applied: 0, skipped: 0, failed: 0 };

test('a server nobody chose a mod policy for is left alone, whatever its old policy says', async () => {
  seedMod('Jade');
  for (const [old, now] of [
    ['manual', 'manual'],
    ['notify', 'notify'],
    ['auto', 'notify'],
  ]) {
    setServer(`update_policy = '${old}', mod_update_policy = NULL`);
    assert.equal(modPolicyOf(servers.getServer(ID)), now);
    assert.deepEqual(await runAutoContentUpdates(), NOTHING);
    assert.equal(checker.countOutdated(), old === 'manual' ? 0 : 1, `the badge under ${old} is what it was`);
  }
  assert.deepEqual(world.calls, []);
});

test('the mod policy decides about mods, and the other one about the pack', async () => {
  seedMod('Jade');
  db.run(
    `INSERT INTO server_packs (server_id, platform, project_ref, project_name, pinned_version_id, pinned_version_name)
     VALUES (?, 'modrinth', 'pack', 'Pack', 'v1', '1')`,
    ID
  );
  db.run(
    `INSERT INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name) VALUES ('pack', ?, '1', 'v2', '2')`,
    ID
  );
  const kinds = () => checker.listOutdated().map((r) => r.subjectType);
  setServer("update_policy = 'manual', mod_update_policy = 'notify'");
  assert.deepEqual(kinds(), ['content']);
  assert.equal(checker.countOutdated(), 1);
  setServer("update_policy = 'notify', mod_update_policy = 'manual'");
  assert.deepEqual(kinds(), ['pack']);
  assert.equal(checker.countOutdated(), 1);
});

test('all updates go in together: downloads first, one backup, one restart, and a line in the history', async () => {
  seedMod('Jade');
  seedMod('Waystones');
  assert.deepEqual(await runAutoContentUpdates(), { applied: 1, skipped: 0, failed: 0 });
  assert.deepEqual(world.calls, ['download p-jade', 'download p-waystones', 'backup pre-update', 'stop', 'start']);
  assert.deepEqual(onDisk(), ['jade-1.1.jar', 'waystones-1.1.jar']);
  const row = rowOf('Jade');
  assert.equal(row.version, '1.1');
  assert.equal(row.previous_version, '1.0', 'Revert has the old build');
  assert.equal(row.id, 'c_Jade');
  assert.deepEqual(events(), [
    { type: 'update-applied', summary: 'Updated automatically: Jade 1.0 → 1.1, Waystones 1.0 → 1.1.' },
  ]);
  world.calls.length = 0;
  assert.deepEqual(await runAutoContentUpdates(), NOTHING);
  assert.deepEqual(world.calls, [], 'and nothing is left for the next night');
});

test('one of several breaks the server: all go back, and later nights find out which', async () => {
  seedMod('Jade');
  seedMod('Waystones');
  world.bootsWith = (files) => !files.includes('waystones-1.1.jar');
  assert.deepEqual(await runAutoContentUpdates(), { applied: 0, skipped: 0, failed: 1 });
  assert.deepEqual(onDisk(), ['jade-1.0.jar', 'waystones-1.0.jar']);
  assert.equal(world.status, 'running');
  assert.deepEqual(eventTypes(), ['update-failed', 'update-rolled-back']);
  assert.ok(!world.calls.includes('restore'), 'the server never got to the world, so it stays as it is');
  assert.equal(events()[1].summary, 'Put 2 mods back on the builds they had, and the server is up again.');
  assert.equal(rowOf('Jade').version, '1.0');
  assert.equal(rowOf('Jade').filename, 'jade-1.0.jar');
  assert.equal(rowOf('Jade').previous_version, null);
  assert.equal(rowOf('Jade').auto_state, 'put-back-together');

  await runAutoContentUpdates(); // the second night: Jade alone, which is fine
  assert.deepEqual(onDisk(), ['jade-1.1.jar', 'waystones-1.0.jar']);
  await runAutoContentUpdates(); // the third: Waystones alone, which is not
  assert.deepEqual(onDisk(), ['jade-1.1.jar', 'waystones-1.0.jar']);
  assert.equal(rowOf('Waystones').auto_state, 'put-back');

  world.calls.length = 0;
  assert.deepEqual(await runAutoContentUpdates(), NOTHING);
  assert.deepEqual(world.calls, [], 'a build known to break the server is not tried again');

  registry.get('p-waystones').unshift(build('Waystones3', '1.2', 12));
  db.run("UPDATE update_checks SET latest_name = '1.2' WHERE subject_id = 'c_Waystones'");
  await runAutoContentUpdates();
  assert.deepEqual(onDisk(), ['jade-1.1.jar', 'waystones-1.2.jar'], 'a newer one is');
  assert.equal(rowOf('Waystones').auto_state, null);
});

test('down after the world was opened: the backup goes back too, and the history says what that undoes', async () => {
  seedMod('Jade');
  world.bootsWith = (files) => files.includes('jade-1.0.jar');
  world.log = () => UP; // up, and then down again
  await runAutoContentUpdates();
  assert.equal(world.calls.filter((c) => c === 'restore').length, 1);
  assert.deepEqual(onDisk(), ['jade-1.0.jar']);
  assert.match(
    events()[1].summary,
    /and the server is up again\. The backup .* was restored too.* played since that backup is undone\.$/
  );
});

test('the backup cannot be restored: the old mod files go back from the library', async () => {
  seedMod('Jade');
  world.bootsWith = (files) => files.includes('jade-1.0.jar');
  world.log = () => UP;
  backups.restoreBackup = async () => {
    throw new Error('No space left.');
  };
  await runAutoContentUpdates();
  assert.deepEqual(onDisk(), ['jade-1.0.jar']);
  assert.equal(world.status, 'running');
  assert.deepEqual(eventTypes(), ['update-failed', 'update-rolled-back']);
  assert.match(events()[1].summary, /its backup could not be restored/);
});

test('still down with the old files: a person has to act before anything goes in again', async () => {
  seedMod('Jade');
  world.bootsWith = () => false;
  assert.deepEqual(await runAutoContentUpdates(), { applied: 0, skipped: 0, failed: 1 });
  assert.deepEqual(eventTypes(), ['update-failed', 'auto-update-failed']);
  assert.equal(rowOf('Jade').auto_state, 'put-back-unsure');
  assert.deepEqual(onDisk(), ['jade-1.0.jar']);

  // It comes up by itself later, and even a newer build has to wait.
  Object.assign(world, { up: true, bootsWith: () => true, calls: [] });
  registry.get('p-jade').unshift(build('Jade3', '1.2', 12));
  db.run("UPDATE update_checks SET latest_name = '1.2'");
  assert.deepEqual(await runAutoContentUpdates(), { applied: 0, skipped: 1, failed: 0 });
  recordEvent({ serverId: ID, actor: 'scheduler', type: 'started', summary: 'Server start requested.' });
  assert.deepEqual(await runAutoContentUpdates(), { applied: 0, skipped: 1, failed: 0 });
  assert.deepEqual(world.calls, []);
  recordEvent({ serverId: ID, actor: 'steve', type: 'started', summary: 'Server start requested.' });
  assert.equal((await runAutoContentUpdates()).applied, 1);
  assert.equal(rowOf('Jade').version, '1.2');
});

test('somebody stops the server while the update waits for it: it stays off, and nothing is undone or blamed', async () => {
  seedMod('Jade');
  world.onStart = () => {
    world.onLook = pressStop;
  };
  assert.deepEqual(await runAutoContentUpdates(), { applied: 1, skipped: 0, failed: 0 });
  assert.equal(world.status, 'stopped');
  assert.deepEqual(world.calls, ['download p-jade', 'backup pre-update', 'stop', 'start']);
  assert.deepEqual(onDisk(), ['jade-1.1.jar']);
  assert.equal(rowOf('Jade').auto_state, null);
  assert.deepEqual(eventTypes(), ['update-applied']);
  assert.match(events()[0].summary, /Somebody stopped or restarted the server before it was up/);
});

test('a stop pressed while the files are swapped, or after they went back, leaves the server off as well', async () => {
  seedMod('Jade');
  const realSwap = mods.swapOverlayBuild;
  mods.swapOverlayBuild = async (...args) => {
    pressStop();
    return realSwap(...args);
  };
  try {
    await runAutoContentUpdates();
  } finally {
    mods.swapOverlayBuild = realSwap;
  }
  assert.equal(world.status, 'stopped');
  assert.ok(!world.calls.includes('start'));

  seedMod('Waystones');
  Object.assign(world, { status: 'running', up: true, calls: [] });
  world.bootsWith = (files) => !files.includes('waystones-1.1.jar');
  world.onStart = () => {
    if (world.up) world.onLook = pressStop;
  };
  await runAutoContentUpdates();
  assert.equal(world.status, 'stopped');
  assert.deepEqual(onDisk(), ['jade-1.1.jar', 'waystones-1.0.jar']);
  assert.equal(events().at(-1).type, 'update-rolled-back');
  assert.match(events().at(-1).summary, /Somebody stopped or restarted/);
});

test('the automatic restart after a crash is not somebody: the new build is still to blame', async () => {
  seedMod('Jade');
  world.bootsWith = (files) => files.includes('jade-1.0.jar');
  world.onStart = () => {
    recordEvent({ serverId: ID, actor: 'watcher', type: 'started', summary: 'Server start requested.' });
  };
  assert.equal((await runAutoContentUpdates()).failed, 1);
  assert.equal(rowOf('Jade').auto_state, 'put-back');
});

test('a server that is still loading when the time is up is left alone, the next night too', async () => {
  seedMod('Jade');
  world.onStart = () => {
    world.slow = true;
  };
  world.log = () => LOADING;
  assert.deepEqual(await runAutoContentUpdates(), { applied: 1, skipped: 0, failed: 0 });
  assert.deepEqual(eventTypes(), ['update-applied', 'auto-update-failed']);
  assert.match(events()[1].summary, /still not up 10 minutes after .* nothing was put back/);
  assert.deepEqual(world.calls, ['download p-jade', 'backup pre-update', 'stop', 'start']);
  assert.deepEqual(onDisk(), ['jade-1.1.jar']);
  world.calls.length = 0;
  await runAutoContentUpdates();
  assert.deepEqual(world.calls, []);
});

test('mods somebody removes, disables, pins or changes while the update prepares stay as they made them', async () => {
  for (const name of ['Changed', 'Gone', 'Jade', 'Off', 'Pinned']) seedMod(name);
  world.onBackup = () => {
    db.run("DELETE FROM server_content WHERE id = 'c_Gone'");
    fs.rmSync(path.join(dir(), 'gone-1.0.jar'));
    db.run("UPDATE server_content SET enabled = 0 WHERE id = 'c_Off'");
    fs.renameSync(path.join(dir(), 'off-1.0.jar'), path.join(dir(), 'off-1.0.jar.disabled'));
  };
  world.onStop = () => {
    db.run("UPDATE server_content SET update_pinned = 1 WHERE id = 'c_Pinned'");
    const other = addLibrary('Changed', '1.0.5', 'p-changed', 'Changed15');
    db.run("UPDATE server_content SET library_id = ?, version = '1.0.5' WHERE id = 'c_Changed'", other.id);
  };
  assert.equal((await runAutoContentUpdates()).applied, 1);
  assert.deepEqual(onDisk(), ['changed-1.0.jar', 'jade-1.1.jar', 'off-1.0.jar.disabled', 'pinned-1.0.jar']);
  assert.equal(events()[0].summary, 'Updated automatically: Jade 1.0 → 1.1.');
});

test('nothing left to do after the backup: the server is not even stopped; after the stop it starts again', async () => {
  seedMod('Jade');
  world.onBackup = () => db.run('UPDATE server_content SET update_pinned = 1');
  assert.deepEqual(await runAutoContentUpdates(), { applied: 0, skipped: 1, failed: 0 });
  assert.deepEqual(world.calls, ['download p-jade', 'backup pre-update']);
  db.run('UPDATE server_content SET update_pinned = 0');
  Object.assign(world, { calls: [], onBackup: never });
  world.onStop = () => setServer("mod_update_policy = 'notify'");
  await runAutoContentUpdates();
  assert.deepEqual(world.calls.slice(-2), ['stop', 'start']);
  assert.deepEqual(onDisk(), ['jade-1.0.jar']);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM running_updates').n, 0);
});

test('a server somebody turned off during the backup is not started again', async () => {
  seedMod('Jade');
  world.onBackup = pressStop;
  assert.deepEqual(await runAutoContentUpdates(), { applied: 0, skipped: 1, failed: 0 });
  assert.equal(world.status, 'stopped');
  assert.deepEqual(onDisk(), ['jade-1.0.jar']);
});

/** The server sleeps: its container is off, and a join would start it. */
function fallAsleep() {
  world.status = 'stopped';
  setServer(
    `status = 'sleeping', wake_on_join = 1, sleeping_since = datetime('now'), env_json = '{"ENABLE_AUTOSTOP":"true"}'`
  );
}
const sleeps = () => wake.isAsleep(ID);

test('a sleeping server is updated too: no join from the backup on, no stop, one start', async () => {
  seedMod('Jade');
  fallAsleep();
  world.onBackup = () =>
    assert.deepEqual([sleeps(), heldBy(ID)], [true, 'mod update'], 'a panel restart now loses nothing');
  world.onStart = () => assert.deepEqual([sleeps(), heldBy(ID)], [false, 'mod update']);
  assert.deepEqual(await runAutoContentUpdates(), { applied: 1, skipped: 0, failed: 0 });
  assert.deepEqual(world.calls, ['download p-jade', 'backup pre-update', 'start']);
  assert.deepEqual(onDisk(), ['jade-1.1.jar']);
  assert.equal(heldBy(ID), null);
});

test('an update that breaks a sleeping server goes back, and the server is up on its old files', async () => {
  seedMod('Jade');
  fallAsleep();
  world.bootsWith = (files) => files.includes('jade-1.0.jar');
  assert.deepEqual(await runAutoContentUpdates(), { applied: 0, skipped: 0, failed: 1 });
  assert.deepEqual(onDisk(), ['jade-1.0.jar']);
  assert.equal(world.status, 'running');
});

test('nothing changed after all: the server sleeps on, unless somebody pressed a button meanwhile', async (t) => {
  t.after(() => wake.shutdown());
  seedMod('Jade');
  fallAsleep();
  world.onBackup = () => db.run('UPDATE server_content SET update_pinned = 1');
  await runAutoContentUpdates();
  assert.equal(sleeps(), true, 'pinned during the backup');

  db.run('UPDATE server_content SET update_pinned = 0');
  world.onBackup = never;
  const letGo = wake.letGoForWork;
  let press = () => db.run('UPDATE server_content SET update_pinned = 1');
  t.mock.method(wake, 'letGoForWork', async (id) => {
    const sleep = await letGo(id);
    press();
    return sleep;
  });
  await runAutoContentUpdates();
  assert.equal(sleeps(), true, 'pinned a moment later');

  db.run('UPDATE server_content SET update_pinned = 0');
  press = pressStop;
  await runAutoContentUpdates();
  assert.equal(sleeps(), false, 'stopped by somebody');
  assert.ok(!world.calls.includes('start'));
  assert.deepEqual(onDisk(), ['jade-1.0.jar']);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM running_updates').n, 0);
});

test('a mod removed while the update waits does not come back with the old files', async () => {
  seedMod('Jade');
  seedMod('Waystones');
  world.bootsWith = (files) => files.includes('waystones-1.0.jar');
  world.onStart = () => {
    db.run("DELETE FROM server_content WHERE id = 'c_Jade'");
    fs.rmSync(path.join(dir(), 'jade-1.1.jar'), { force: true });
  };
  await runAutoContentUpdates();
  assert.deepEqual(onDisk(), ['waystones-1.0.jar']);
});

// ---- Plugins: a server starts without a broken one -------------------------------

const onSoftware = (type) => {
  setServer(`type = '${type}'`);
  fs.rmSync(dir(), { recursive: true, force: true });
  fs.mkdirSync(dir(), { recursive: true });
};
const plugins = () => {
  onSoftware('PAPER');
  for (const name of ['Homes', 'Shops']) {
    seedMod(name, {
      kind: 'plugin',
      builds: [
        build(`${name}2`, '1.1', 9, { loaders: ['paper', 'spigot'] }),
        build(`${name}1`, '1.0', 5, { loaders: ['paper'] }),
      ],
    });
  }
};

test('a plugin the log reports as broken goes back alone, and the world is left as it is', async () => {
  for (const line of [
    "[03:00:01 ERROR]: Could not load 'plugins/shops-1.1.jar' in 'plugins'",
    "[03:00:01 ERROR]: Could not load plugin 'shops-1.1.jar' in folder 'plugins'",
    '[03:00:01 ERROR]: Error occurred while enabling Shops v1.1 (Is it up to date?)',
  ]) {
    for (const t of ['server_content', 'library_files', 'update_checks', 'events']) db.run(`DELETE FROM ${t}`);
    world.calls = [];
    plugins();
    world.log = (files) => (files.includes('shops-1.1.jar') ? `${line}\n${UP}` : UP);
    assert.equal((await runAutoContentUpdates()).failed, 1, line);
    assert.deepEqual(onDisk(), ['homes-1.1.jar', 'shops-1.0.jar'], line);
    assert.ok(!world.calls.includes('restore'));
    assert.equal(rowOf('Shops').auto_state, 'put-back');
    assert.equal(rowOf('Homes').auto_state, null);
    assert.match(events()[0].summary, /reports an error for Shops 1\.0 → 1\.1\./);
    assert.equal(events()[1].summary, 'Put Shops back on 1.0, and the server is up again. The other update stays.');
  }
});

test('a plugin that is broken with its old file too is not blamed on the update', async () => {
  plugins();
  world.log = () => `Error occurred while enabling Shops v1 (Is it up to date?)\n${UP}`;
  await runAutoContentUpdates();
  assert.equal(events().at(-1).type, 'auto-update-failed');
  assert.match(events().at(-1).summary, /reports an error for Shops with the old file too/);
  assert.equal(rowOf('Shops').auto_state, 'put-back-unsure');
});

test('what the log cannot settle is said in the history', async () => {
  plugins();
  world.log = () => `Could not load 'plugins/ShopsAddon.jar' in folder 'plugins'\n${UP}`;
  assert.equal((await runAutoContentUpdates()).applied, 1);
  assert.match(events()[0].summary, /The log also has errors from other plugins\./);
});

test('without a log of this boot nobody can say whether the plugins work', async () => {
  plugins();
  world.log = () => '';
  assert.equal((await runAutoContentUpdates()).applied, 1);
  assert.match(events()[0].summary, /could not read the server's log/);
});

test('a build made for other server software only is not an update', async () => {
  const folia = { loaders: ['folia'] };
  const paper = { loaders: ['paper', 'folia'] };
  const offered = async (type, installed) => {
    db.run('DELETE FROM server_content');
    db.run('DELETE FROM library_files');
    db.run('DELETE FROM update_checks');
    onSoftware(type);
    seedMod('Homes', {
      kind: 'plugin',
      builds: [build('Homes2', '1.1', 9, folia), build('Homes1', '1.0', 5, installed)],
    });
    await runAutoContentUpdates();
    return rowOf('Homes').version;
  };
  assert.equal(await offered('PAPER', paper), '1.0');
  assert.equal(await offered('PURPUR', paper), '1.0');
  assert.equal(await offered('FOLIA', paper), '1.1');
});

// ---- A panel that is restarted in the middle -------------------------------------

/** Everything a restart of the panel leaves behind, as it is right now. */
function freeze() {
  const rows = Object.fromEntries(['server_content', 'running_updates'].map((t) => [t, db.all(`SELECT * FROM ${t}`)]));
  const files = new Map(onDisk().map((f) => [f, fs.readFileSync(path.join(dir(), f))]));
  const { status } = world;
  return () => {
    for (const [table, all] of Object.entries(rows)) {
      db.run(`DELETE FROM ${table}`);
      for (const row of all) {
        const keys = Object.keys(row);
        db.run(`INSERT INTO ${table} (${keys}) VALUES (${keys.map(() => '?')})`, ...Object.values(row));
      }
    }
    fs.rmSync(dir(), { recursive: true });
    fs.mkdirSync(dir());
    for (const [f, body] of files) fs.writeFileSync(path.join(dir(), f), body);
    db.run("DELETE FROM events WHERE type NOT IN ('stop-requested', 'started')");
    Object.assign(world, { status, calls: [], onStop: never, onStart: never, onLook: never, onBackup: never });
  };
}

test('a panel restarted in the middle of a swap puts the old files back and starts the server', async () => {
  seedMod('Jade');
  seedMod('Waystones');
  const realSwap = mods.swapOverlayBuild;
  let thaw;
  mods.swapOverlayBuild = async (...args) => {
    const out = await realSwap(...args);
    thaw ??= freeze(); // one of the two is in
    return out;
  };
  try {
    await runAutoContentUpdates();
  } finally {
    mods.swapOverlayBuild = realSwap;
  }
  thaw();
  assert.deepEqual(onDisk(), ['jade-1.1.jar', 'waystones-1.0.jar']);
  assert.deepEqual(await runAutoContentUpdates(), { applied: 0, skipped: 1, failed: 0 }, 'not before that is finished');

  const { servers: taken, done } = resumeInterrupted();
  assert.deepEqual([...taken], [ID], 'nothing else may start it meanwhile');
  await done;
  assert.deepEqual(onDisk(), ['jade-1.0.jar', 'waystones-1.0.jar']);
  assert.equal(rowOf('Jade').version, '1.0');
  assert.equal(world.status, 'running');
  assert.deepEqual(eventTypes(), ['update-failed', 'update-rolled-back']);
  assert.match(events()[1].summary, /The panel was restarted in the middle of this\.$/);
  assert.equal(rowOf('Jade').auto_state, null, 'the build did nothing wrong, so it gets another try');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM running_updates').n, 0);
});

test('a panel restarted before the swap starts the server again, and one restarted while waiting goes on waiting', async () => {
  seedMod('Jade');
  let thaw;
  world.onStop = () => {
    thaw ??= freeze();
  };
  await runAutoContentUpdates();
  thaw();
  await resumeInterrupted().done;
  assert.deepEqual(world.calls, ['start']);
  assert.deepEqual(onDisk(), ['jade-1.0.jar']);
  assert.deepEqual(eventTypes(), ['auto-update-skipped']);

  thaw = null;
  let looks = 0;
  world.onStart = () => {
    world.onLook = () => {
      looks += 1;
      if (looks === 1) thaw = freeze();
    };
  };
  await runAutoContentUpdates();
  thaw();
  await resumeInterrupted().done;
  assert.deepEqual(world.calls, [], 'it is up, so there is nothing to start');
  assert.deepEqual(onDisk(), ['jade-1.1.jar']);
  assert.deepEqual(eventTypes(), ['update-applied']);

  // The same moment, but the server went down meanwhile. People may have played for days: no backup goes back.
  thaw();
  Object.assign(world, { up: false, log: () => UP, bootsWith: (files) => files.includes('jade-1.0.jar') });
  await resumeInterrupted().done;
  assert.deepEqual(world.calls, ['stop', 'start']);
  assert.deepEqual(onDisk(), ['jade-1.0.jar']);
  assert.equal(rowOf('Jade').auto_state, 'put-back');
});

test('a panel restarted while it was undoing an update finishes that', async () => {
  seedMod('Jade');
  world.bootsWith = (files) => files.includes('jade-1.0.jar');
  let thaw;
  let stops = 0;
  world.onStop = () => {
    stops += 1;
    if (stops === 2) thaw = freeze();
  };
  await runAutoContentUpdates();
  thaw();
  assert.deepEqual(onDisk(), ['jade-1.1.jar']);
  await resumeInterrupted().done;
  assert.deepEqual(onDisk(), ['jade-1.0.jar']);
  assert.equal(world.status, 'running');
  assert.equal(rowOf('Jade').auto_state, 'put-back');
});

test('how the server ended before its old files were back says nothing about them', async () => {
  seedMod('Jade');
  world.bootsWith = (files) => files.includes('jade-1.0.jar');
  let thaw;
  const realStart = servers.startServer;
  servers.startServer = async (...args) => {
    if (world.calls.includes('start')) thaw ??= freeze(); // the old file is in, and it is about to start
    return realStart(...args);
  };
  try {
    await runAutoContentUpdates();
    thaw();
    Object.assign(world, { status: 'crashed', up: false }); // Docker had to end it: it didn't stop by itself
    await resumeInterrupted().done;
  } finally {
    servers.startServer = realStart;
  }
  assert.deepEqual(world.calls, ['start']);
  assert.equal(world.status, 'running');
  assert.equal(events().at(-1).type, 'update-rolled-back');
});

test('an interrupted update that cannot be finished asks for a person', async () => {
  seedMod('Jade');
  let thaw;
  const realStart = servers.startServer;
  servers.startServer = async (...args) => {
    thaw ??= freeze();
    return realStart(...args);
  };
  await runAutoContentUpdates();
  thaw();
  servers.startServer = async () => {
    throw new Error('Docker is gone.');
  };
  try {
    await resumeInterrupted().done;
  } finally {
    servers.startServer = realStart;
  }
  assert.equal(events().at(-1).type, 'auto-update-failed');
  assert.deepEqual(onDisk(), ['jade-1.0.jar']);
  assert.deepEqual(await runAutoContentUpdates(), { applied: 0, skipped: 1, failed: 0 });
});

test('a backup that fails stops everything before the server is touched', async () => {
  seedMod('Jade');
  const real = backups.createBackup;
  backups.createBackup = async () => {
    throw Object.assign(new Error('There is not enough free disk space for a backup.'), { status: 507 });
  };
  try {
    assert.deepEqual(await runAutoContentUpdates(), { applied: 0, skipped: 0, failed: 1 });
  } finally {
    backups.createBackup = real;
  }
  assert.deepEqual(world.calls, ['download p-jade']);
  assert.deepEqual(onDisk(), ['jade-1.0.jar']);
  assert.equal(
    events()[0].summary,
    'Automatic mod updates did not run: There is not enough free disk space for a backup. No mod was changed.'
  );
});

test('a build that cannot be downloaded stays out, and the others go in', async () => {
  seedMod('Jade');
  seedMod('Waystones');
  failDownload = (project) => project === 'p-jade';
  assert.deepEqual(await runAutoContentUpdates(), { applied: 1, skipped: 0, failed: 0 });
  assert.deepEqual(onDisk(), ['jade-1.0.jar', 'waystones-1.1.jar']);
});

test('a server that is off, in trouble, waiting for a rebuild, or on the newest Minecraft is left as it is', async () => {
  seedMod('Jade');
  world.status = 'stopped';
  assert.deepEqual(await runAutoContentUpdates(), { applied: 0, skipped: 1, failed: 0 });
  world.status = 'running';
  world.up = false;
  assert.deepEqual(await runAutoContentUpdates(), { applied: 0, skipped: 1, failed: 0 });
  world.up = true;
  setServer('pending_recreate = 1');
  assert.deepEqual(await runAutoContentUpdates(), { applied: 0, skipped: 1, failed: 0 });
  setServer("pending_recreate = 0, mc_version = 'LATEST'");
  assert.deepEqual(await runAutoContentUpdates(), { applied: 0, skipped: 1, failed: 0 });
  assert.deepEqual(world.calls, []);
});

test('pinned, ignored, switched off, datapacks: not touched', async () => {
  seedMod('Pinned');
  mods.setUpdatePinned(ID, { contentId: 'c_Pinned' }, { pinned: true });
  seedMod('Ignored');
  mods.setIgnoredUpdate(ID, { contentId: 'c_Ignored' }, { ignore: true });
  seedMod('Off');
  db.run("UPDATE server_content SET enabled = 0 WHERE id = 'c_Off'");
  seedMod('Terrain', { kind: 'datapack' });
  world.calls.length = 0;
  assert.deepEqual(await runAutoContentUpdates(), NOTHING);
  assert.deepEqual(world.calls, []);
  mods.setUpdatePinned(ID, { contentId: 'c_Pinned' }, { pinned: false });
  assert.equal((await runAutoContentUpdates()).applied, 1);
  assert.equal(rowOf('Pinned').version, '1.1');
});

test('builds that may not go in by themselves', async (t) => {
  const cases = [
    [
      'for another Minecraft version',
      [build('X2', '1.1', 9, { game_versions: ['1.21.9'] }), build('X1', '1.0', 5)],
      null,
    ],
    ['older than the installed one', [build('X2', '1.1', 3), build('X1', '1.0', 5)], null],
    ['a beta over a release', [build('X2', '1.1', 9, { version_type: 'beta' }), build('X1', '1.0', 5)], null],
    [
      'one that needs a mod which is not there',
      [
        build('X2', '1.1', 9, { dependencies: [{ dependency_type: 'required', project_id: 'lib' }] }),
        build('X1', '1.0', 5),
      ],
      'needs-mod',
    ],
    ['one whose installed build is unknown to the site', [build('X9', '1.1', 9)], 'installed-gone', '2026-01-06'],
    ['one from before the installed build, which the site took down', [build('X9', '1.1', 9)], null, '2026-01-12'],
  ];
  for (const [what, builds, state, downloaded] of cases) {
    await t.test(what, async () => {
      db.run('DELETE FROM server_content');
      db.run('DELETE FROM library_files');
      db.run('DELETE FROM update_checks');
      seedMod('X', { builds });
      if (downloaded) db.run('UPDATE library_files SET created_at = ?', `${downloaded} 12:00:00`);
      assert.equal((await runAutoContentUpdates()).applied, 0);
      assert.deepEqual(world.calls, []);
      assert.equal(rowOf('X').auto_state, state);
      if (state === 'needs-mod') assert.equal(rowOf('X').auto_detail, 'Mod lib');
    });
  }
});

test('a release behind a newer beta goes in, and a new dependency that is there already is fine', async () => {
  seedMod('Beta', {
    latest: '1.2-beta',
    builds: [
      build('Beta3', '1.2-beta', 12, { version_type: 'beta' }),
      build('Beta2', '1.1', 9),
      build('Beta1', '1.0', 5),
    ],
  });
  const needs = { dependencies: [{ dependency_type: 'required', project_id: 'p-beta' }] };
  seedMod('Addon', { builds: [build('Addon2', '1.1', 9, needs), build('Addon1', '1.0', 5)] });
  await runAutoContentUpdates();
  assert.equal(rowOf('Beta').version, '1.1');
  assert.equal(rowOf('Addon').version, '1.1');
});

test('GitHub and SpigotMC name no Minecraft version, so their updates wait for a person', async () => {
  seedMod('Hub', { platform: 'github' });
  const github = require('../src/services/githubApi');
  const real = github.getReleases;
  github.getReleases = async () => [
    { tag: '1.1', publishedAt: '2026-01-09T00:00:00Z', assets: [{}] },
    { tag: '1.0', publishedAt: '2026-01-05T00:00:00Z', assets: [{}] },
  ];
  try {
    assert.deepEqual(await runAutoContentUpdates(), NOTHING);
  } finally {
    github.getReleases = real;
  }
  assert.equal(rowOf('Hub').auto_state, 'unknown-minecraft');
});

test('CurseForge: the file goes by its own Minecraft versions, and one without a download waits', async () => {
  seedMod('Curse', { platform: 'curseforge' });
  db.run("UPDATE library_files SET project_id = '77', file_id = '1' WHERE name = 'Curse'");
  const file = (fileId, name, day, extra) => ({
    fileId,
    name,
    releaseType: 'release',
    fileDate: `2026-01-0${day}T00:00:00Z`,
    gameVersions: ['1.21.8', 'Fabric'],
    downloadUrl: null,
    dependencies: [],
    ...extra,
  });
  const real = curseforge.getFiles;
  curseforge.getFiles = async () => [
    file(3, '1.2', 9, { gameVersions: ['1.21.9'] }),
    file(2, '1.1', 7),
    file(1, '1.0', 5),
  ];
  try {
    await runAutoContentUpdates();
  } finally {
    curseforge.getFiles = real;
  }
  assert.equal(rowOf('Curse').auto_state, 'by-hand');
  assert.equal(rowOf('Curse').auto_version, '1.1');
  assert.deepEqual(world.calls, []);
});
