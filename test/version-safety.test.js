'use strict';

// Minecraft can't open a world on an older version, and it converts an older
// world without asking. So whatever decides the version of a server (the
// setting, LATEST, a channel, a build, another world, a backup) is compared
// with its world first (#132). Here Docker is a stand-in that only remembers
// what it was asked, and the registries are seeded into the API cache.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const zlib = require('node:zlib');
const app = require('./helpers/app');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const authService = require('../src/services/auth');
const tasks = require('../src/services/tasks');
const backups = require('../src/services/backups');
const containers = require('../src/docker/containers');
const images = require('../src/docker/images');
const servers = require('../src/services/servers');
const installed = require('../src/services/installedVersion');
const loaderVersions = require('../src/services/loaderVersions');

const release = (id) => ({ id, type: 'release', releaseTime: '2026-01-01T00:00:00Z' });
const snapshot = (id) => ({ ...release(id), type: 'snapshot' });
const MANIFEST = {
  latest: { release: '26.4.1', snapshot: '26.4.1' },
  versions: [
    release('26.4.1'),
    release('26.4'),
    snapshot('26.4-rc-2'),
    snapshot('26.4-snapshot-2'),
    release('26.3'),
    release('26.2'),
    release('1.21.4'),
    snapshot('1.21.1-rc1'),
    release('1.21.1'),
    snapshot('25w14a'),
  ],
};
const build = (channel) => [{ id: 7, time: '2026-08-05T00:00:00Z', channel }];

function cache(key, value) {
  db.run(
    `INSERT INTO api_cache (key, value_json, fetched_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, fetched_at = excluded.fetched_at`,
    key,
    JSON.stringify(value)
  );
}

/** level.dat with the one tag the panel reads the version from. */
function levelDat(version) {
  const tag = Buffer.alloc(9 + version.length);
  tag[0] = 8;
  tag.writeUInt16BE(4, 1);
  tag.write('Name', 3);
  tag.writeUInt16BE(version.length, 7);
  tag.write(version, 9);
  return zlib.gzipSync(tag);
}

function saveWorld(id, version, world = 'world') {
  fs.mkdirSync(dataPath('servers', id, world), { recursive: true });
  fs.writeFileSync(dataPath('servers', id, world, 'level.dat'), levelDat(version));
}

let port = 28900;
/** `mc` is the setting, `has` what was installed, `world` what the world was saved with. */
function seed(id, { type = 'PAPER', mc = 'LATEST', has = null, world = has, env = {} } = {}) {
  port += 2;
  db.run(
    `INSERT INTO servers (id, display_name, type, mc_version, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status, update_policy, env_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1024, 1536, 'stopped', 'notify', ?)`,
    ...[id, id, type, mc, port, port + 1, require('../src/services/secrets').encrypt('x'), JSON.stringify(env)]
  );
  fs.mkdirSync(dataPath('servers', id), { recursive: true });
  const manifest = { PAPER: 'papermc', VANILLA: 'vanilla', NEOFORGE: 'neoforge', PURPUR: 'purpur' }[type];
  if (has && manifest)
    fs.writeFileSync(dataPath('servers', id, `.${manifest}-manifest.json`), JSON.stringify({ minecraftVersion: has }));
  if (world) saveWorld(id, world);
  return id;
}

const row = (id) => servers.getServer(id);
const history = (id, type) =>
  db.all('SELECT summary FROM events WHERE server_id = ? AND type = ? ORDER BY id', id, type).map((e) => e.summary);

async function settle(taskId) {
  for (let i = 0; i < 500; i++) {
    const t = tasks.getTask(taskId);
    if (t && t.state !== 'running') return t;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('task did not finish');
}

// ---- the Docker stand-in -------------------------------------------------------
let status = 'stopped';
/** @type {string[]} */
let calls = [];
/** @type {Record<string, string>[]} */
let built = [];
let onStop = () => {};
let onBackup = async () => {};

/** @type {Record<string, string>} */
const cookies = {};
const patch = (id, body, who = 'admin') => app.req('PATCH', `/api/servers/${id}`, { cookie: cookies[who], body });
const upgrade = (id, body) =>
  app.req('POST', `/api/servers/${id}/mcversion/upgrade`, { cookie: cookies.admin, body: { force: true, ...body } });
const check = async (id, targetVersion) => {
  const r = await app.req('POST', `/api/servers/${id}/mcversion/check`, {
    cookie: cookies.admin,
    body: { targetVersion },
  });
  assert.equal(r.status, 202, r.text);
  return (await settle(r.json.taskId)).result;
};

test.before(async () => {
  await app.start();
  cookies.admin = await app.adminCookie();
  for (const role of ['operator', 'viewer']) {
    await authService.createUser({ username: `${role}_s`, password: `${role}pass123`, role }, { actor: 'test' });
    const r = await app.req('POST', '/login', { body: { username: `${role}_s`, password: `${role}pass123` } });
    cookies[role] = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  }
  const mock = (target, name, fn) => test.mock.method(target, name, fn);
  mock(containers, 'inspectStatus', async () => ({ exists: true, status }));
  mock(containers, 'stopContainer', async () => {
    calls.push('stop');
    onStop();
    status = 'stopped';
  });
  mock(containers, 'startContainer', async () => {
    calls.push('start');
    status = 'running';
  });
  mock(containers, 'removeContainer', async () => {});
  mock(containers, 'removeStaleNameConflict', async () => false);
  mock(containers, 'createContainer', async (spec) => {
    calls.push('build');
    built.push(spec.env);
    return 'cid';
  });
  mock(images, 'ensureImage', async () => {});
  mock(images, 'ensureRecentImage', async () => {});
  mock(backups, 'createBackup', async () => {
    calls.push(`backup while ${status}`);
    await onBackup();
    return { id: 'bkp_test' };
  });
});
test.after(() => app.stop());
test.beforeEach(() => {
  status = 'stopped';
  calls = [];
  built = [];
  onStop = () => {};
  onBackup = async () => {};
  cache('mojang-version-manifest', MANIFEST);
  cache('loader:paper3-versions', { versions: ['26.4.1', '26.4', '26.3', '26.2', '1.21.1'] });
  cache('loader:paper3:26.4.1', build('BETA'));
  cache('loader:paper3:26.4', build('ALPHA'));
  for (const mc of ['26.3', '26.2', '1.21.1']) cache(`loader:paper3:${mc}`, build('STABLE'));
  cache('loader:neoforge', { versions: ['21.1.200', '26.3.0.5', '26.4.1.7-beta'] });
  cache('loader:purpur-versions', {
    project: 'purpur',
    metadata: { current: '26.3' },
    versions: ['26.2', '26.3', '26.4', '26.4.1'],
  });
});

// ---- the change itself -----------------------------------------------------------

test('a world that is converted while the backup runs stops the change, with nothing written', async () => {
  const id = seed('srv_vs_race', { type: 'VANILLA', has: '26.3' });
  onBackup = async () => saveWorld(id, '26.4.1');
  const task = await settle((await upgrade(id, { targetVersion: '26.4' })).json.taskId);
  assert.equal(task.state, 'failed');
  assert.match(task.error, /This world is on Minecraft 26\.4\.1/);
  assert.equal(row(id).mc_version, 'LATEST');
  assert.deepEqual(calls, ['backup while stopped']);
});

test('a running server is stopped before the last look at its world, and started again when that says no', async () => {
  const id = seed('srv_vs_run', { type: 'VANILLA', has: '26.3' });
  status = 'running';
  onStop = () => saveWorld(id, '26.4.1');
  const task = await settle((await upgrade(id, { targetVersion: '26.4' })).json.taskId);
  assert.equal(task.state, 'failed');
  assert.equal(row(id).mc_version, 'LATEST');
  assert.deepEqual(calls, ['backup while running', 'stop', 'start']);

  const fine = seed('srv_vs_run2', { type: 'VANILLA', mc: '26.2', has: '26.2' });
  calls = [];
  onStop = () => {};
  const done = await settle((await upgrade(fine, { targetVersion: '26.3' })).json.taskId);
  assert.equal(done.state, 'done', done.error);
  assert.deepEqual(calls, ['backup while running', 'stop', 'build', 'start']);
  assert.equal(built.at(-1)?.VERSION, '26.3');
});

test('a server that is still starting is stopped before its backup, and one started meanwhile is left alone', async () => {
  const id = seed('srv_vs_boot', { type: 'VANILLA', mc: '26.2', has: '26.2' });
  status = 'starting';
  const task = await settle((await upgrade(id, { targetVersion: '26.3' })).json.taskId);
  assert.equal(task.state, 'done', task.error);
  assert.deepEqual(calls.slice(0, 2), ['stop', 'backup while stopped']);

  const other = seed('srv_vs_boot2', { type: 'VANILLA', mc: '26.2', has: '26.2' });
  status = 'stopped';
  onBackup = async () => {
    status = 'starting';
  };
  const refused = await settle((await upgrade(other, { targetVersion: '26.3' })).json.taskId);
  assert.match(refused.error, /was started while its backup was made, so nothing was changed/);
  assert.equal(row(other).mc_version, '26.2');
});

test('a version change of a sleeping server leaves it asleep, and no join starts it meanwhile', async (t) => {
  const { heldBy } = require('../src/services/opLock');
  const wake = require('../src/services/wake');
  const id = seed('srv_vs_sleep', { type: 'VANILLA', mc: '26.2', has: '26.2', env: { ENABLE_AUTOSTOP: 'true' } });
  db.run("UPDATE servers SET wake_on_join = 1, status = 'sleeping', sleeping_since = datetime('now') WHERE id = ?", id);
  t.after(() => wake.shutdown());
  let busy;
  onBackup = async () => {
    busy = heldBy(id);
  };
  const task = await settle((await upgrade(id, { targetVersion: '26.3' })).json.taskId);
  assert.equal(task.state, 'done', task.error);
  assert.match(busy, /Updating Minecraft version/);
  assert.deepEqual(calls, ['backup while stopped', 'build']);
  assert.equal(wake.isAsleep(id), true);
  assert.equal(heldBy(id), null);
  assert.equal(built.at(-1)?.VERSION, '26.3');
});

test('the history says when a stopped server gets its new version, and the offer stays until then', async () => {
  const id = seed('srv_vs_later', { has: '26.2' });
  await require('../src/updates/checker').checkAll();
  const offered = () =>
    db.get("SELECT latest_version AS v FROM update_checks WHERE subject_type = 'mc_version' AND subject_id = ?", id)?.v;
  assert.equal(offered(), '26.3');
  const task = await settle((await upgrade(id, { targetVersion: 'LATEST' })).json.taskId);
  assert.equal(task.state, 'done', task.error);
  assert.equal(task.result.installsOnStart, true);
  assert.deepEqual(history(id, 'mc-version-updated'), [
    'Minecraft moves from 26.2 to 26.3 at the next start. The server stays on LATEST.',
  ]);
  assert.equal(offered(), '26.3');
});

// ---- LATEST that goes backwards ----------------------------------------------------

test('moving to LATEST switches early builds off, and saving the two together is refused', async () => {
  const id = seed('srv_vs_chan', { mc: '26.3', has: '26.3', env: { PAPER_CHANNEL: 'experimental' } });
  const plan = await check(id, 'LATEST');
  assert.deepEqual([plan.version, plan.clearedChannel], ['26.3', true]);
  const task = await settle((await upgrade(id, { targetVersion: 'LATEST' })).json.taskId);
  assert.equal(task.state, 'done', task.error);
  assert.deepEqual([row(id).mc_version, row(id).env.PAPER_CHANNEL], ['LATEST', undefined]);

  const save = await patch(id, { env: { PAPER_CHANNEL: 'experimental' } });
  assert.equal(save.status, 409);
  assert.match(save.json.error, /don't go together/);
});

test("a start that would install an older version than the world pins the world's version instead", async () => {
  const id = seed('srv_vs_back', { has: '26.4.1', env: { PAPER_CHANNEL: 'experimental' } });
  // The day 26.4.1 is finished, the newest version with early builds is 26.4 again.
  cache('loader:paper3:26.4.1', build('STABLE'));
  const latest = test.mock.method(loaderVersions, 'latestMcFor', async (_type, _env, opts) => {
    assert.equal(opts.fresh, true, 'an answer from earlier today is not good enough here');
    return '26.4';
  });
  try {
    await servers.startServer(id, { actor: 'test' });
  } finally {
    latest.mock.restore();
  }
  assert.equal(row(id).mc_version, '26.4.1');
  assert.equal(built.at(-1)?.VERSION, '26.4.1');
  assert.deepEqual(calls, ['build', 'start']);
  assert.match(
    history(id, 'mc-version-held')[0],
    /would have installed Minecraft 26\.4, .*older than the world \(26\.4\.1\)/
  );
});

test('a restart and a rebuild of a running server are held the same way', async () => {
  for (const action of ['restartServer', 'recreateServer']) {
    const id = seed(`srv_vs_${action}`, { has: '26.4.1' });
    status = 'running';
    await servers[action](id, { actor: 'test' });
    assert.equal(built.at(-1)?.VERSION, '26.4.1', action);
    assert.equal(history(id, 'mc-version-held').length, 1, action);
    assert.match(history(id, 'config-changed')[0], /changed: mcVersion \(/, 'only what changed is named');
  }
});

test('changing the port of a running server is held too, before it is stopped', async (t) => {
  const id = seed('srv_vs_port', { has: '26.4.1' });
  t.mock.method(require('../src/services/ports'), 'probe', async () => true);
  status = 'running';
  await assert.rejects(
    servers.changeGamePort(id, 28001, { actor: 'test', isAdmin: true, restart: true }),
    /Apply them first with Apply Changes/
  );
  assert.deepEqual([calls, row(id).mc_version, row(id).pending_recreate], [[], '26.4.1', 1]);
});

test('a server set to an older version by hand is not started, and keeps running when a restart is asked', async () => {
  const id = seed('srv_vs_hand', { mc: '26.2', has: '26.2', world: '26.3' });
  await assert.rejects(servers.startServer(id, { actor: 'test' }), /Change its version to 26\.3, or restore a backup/);
  status = 'running';
  await assert.rejects(servers.restartServer(id, { actor: 'test' }), /was not started/);
  await assert.rejects(servers.recreateServer(id, { actor: 'test' }), /was not started/);
  assert.deepEqual([calls, row(id).mc_version], [[], '26.2'], 'it was never stopped for that');
  assert.match(history(id, 'start-refused')[0], /set to Minecraft 26\.2, and its world was last saved on 26\.3/);
});

test('a start goes on when nobody can say what LATEST is', async (t) => {
  const id = seed('srv_vs_offline', { has: '26.3' });
  t.mock.method(loaderVersions, 'latestMcFor', async () => {
    throw new Error('offline');
  });
  await servers.startServer(id, { actor: 'test' });
  assert.deepEqual([calls.at(-1), row(id).mc_version], ['start', 'LATEST']);
});

// ---- the ways around the check -------------------------------------------------------

test('no setting gets a server past the check: a blank, VERSION, a build, or the channel', async () => {
  const cases = [
    [{ has: '26.3' }, { mcVersion: '' }, 400, /Name a Minecraft version/],
    [{ has: '26.3' }, { env: { VERSION: '1.21.1' } }, 400, /Use Change Version/],
    [{ type: 'NEOFORGE', has: '26.3' }, { env: { NEOFORGE_VERSION: '21.1.200' } }, 409, /for Minecraft 1\.21\.1/],
    [
      { has: '26.4.1', env: { PAPER_CHANNEL: 'experimental' } },
      { env: { PAPER_CHANNEL: 'default' } },
      409,
      /LATEST would install Minecraft 26\.3/,
    ],
  ];
  for (const [i, [is, body, code, why]] of cases.entries()) {
    const id = seed(`srv_vs_way${i}`, is);
    const before = JSON.stringify([row(id).mc_version, row(id).env]);
    for (const r of [
      await patch(id, body),
      await app.req('POST', `/api/servers/${id}/changes-preview`, { cookie: cookies.admin, body }),
    ]) {
      assert.equal(r.status, code, r.text);
      assert.match(r.json.error, why);
    }
    assert.equal(JSON.stringify([row(id).mc_version, row(id).env]), before);
  }
  const neo = seed('srv_vs_neo', { type: 'NEOFORGE', mc: '26.3', has: '26.3' });
  for (const body of [{}, { targetVersion: '26.4.1' }]) {
    const r = await upgrade(neo, { ...body, targetLoaderBuild: '21.1.200', envKey: 'NEOFORGE_VERSION' });
    assert.equal(r.status, 409, r.text);
    assert.match(r.json.error, /That build is for Minecraft 1\.21\.1/);
  }
});

test('a NeoForge build set on the Versions tab is judged on the world as it is after the backup', async () => {
  const id = seed('srv_vs_pin', { type: 'NEOFORGE', mc: '26.3', has: '26.3' });
  onBackup = async () => saveWorld(id, '26.4.1');
  const { applyLoaderVersion } = require('../src/services/loaderPin');
  await assert.rejects(
    applyLoaderVersion(id, '26.3.0.5', { actor: 'test', task: { step() {} } }),
    /for Minecraft 26\.3, and this world is already on 26\.4\.1|This world is on Minecraft 26\.4\.1/
  );
  assert.deepEqual(row(id).env, {});
});

test('a VERSION variable left from before goes with the next move, and other settings still save', async () => {
  const id = seed('srv_vs_left', { mc: '26.2', has: '26.2', env: { VERSION: '1.21.1' } });
  const save = await patch(id, { env: { VERSION: '1.21.1', MOTD: 'Hello' } });
  assert.equal(save.status, 200, save.text);
  const task = await settle((await upgrade(id, { targetVersion: 'LATEST' })).json.taskId);
  assert.equal(task.state, 'done', task.error);
  assert.deepEqual(row(id).env, { MOTD: 'Hello' });
});

// ---- other worlds ---------------------------------------------------------------------

test('a world from a newer version cannot be switched to, and a version change names it', async () => {
  const id = seed('srv_vs_worlds', { mc: '26.2', has: '26.2' });
  saveWorld(id, '26.4.1', 'creative');
  saveWorld(id, '1.21.1', 'museum');
  const switchTo = (world) =>
    app.req('POST', `/api/servers/${id}/worlds/activate`, { cookie: cookies.admin, body: { world } });
  for (const r of [await switchTo('creative'), await patch(id, { env: { LEVEL: 'creative' } })]) {
    assert.equal(r.status, 409, r.text);
    assert.match(r.json.error, /"creative" was last saved on Minecraft 26\.4\.1.*Change the server to 26\.4\.1 first/);
  }
  assert.deepEqual((await check(id, '26.3')).newerWorlds, [{ name: 'creative', version: '26.4.1' }]);
  assert.deepEqual((await check(id, '26.4.1')).newerWorlds, []);
  assert.equal((await switchTo('museum')).status, 200);
});

// ---- names and ids --------------------------------------------------------------------

test('a version is the same under its name and its id, and the release decides before the list', () => {
  const cmp = (a, b) => {
    const order = installed.compareMc(a, b, MANIFEST.versions);
    return order === null ? null : Math.sign(order);
  };
  assert.equal(installed.versionId('26.4 Release Candidate 2'), '26.4-rc-2');
  assert.equal(installed.versionId('26.4 Pre-Release 1'), '26.4-pre-1');
  assert.equal(installed.versionId('26.4 Snapshot 5'), '26.4-snapshot-5');
  assert.equal(installed.versionId('1.21 Release Candidate 1'), '1.21-rc1');
  assert.equal(cmp('26.4 Release Candidate 2', '26.4-rc-2'), 0);
  assert.equal(cmp('26.4-snapshot-2', '26.4 Release Candidate 2'), -1);
  assert.equal(cmp('26.4 Release Candidate 2', '26.4'), -1);
  assert.equal(cmp('1.21.1-rc1', '1.21.4'), -1);
  // The list is by date, and a fix for an old release can come after a snapshot of the next one.
  const byDate = [release('26.3.1'), snapshot('26.4-snapshot-2')];
  assert.ok((installed.compareMc('26.4-snapshot-2', '26.3.1', byDate) || 0) > 0);
  assert.equal(cmp('25w14a', '25w10b'), 1);
  assert.equal(cmp('25w14a', '1.21.1'), -1, 'from the list');
  assert.equal(cmp('25w10a', '1.21.1'), null, 'not in the list: unknown, never equal');
});

test('a release candidate world is not opened by an older snapshot, and an unknown order is said', async () => {
  const id = seed('srv_vs_rc', {
    type: 'VANILLA',
    mc: '26.4-rc-2',
    has: '26.4-rc-2',
    world: '26.4 Release Candidate 2',
  });
  const r = await upgrade(id, { targetVersion: '26.4-snapshot-2' });
  assert.equal(r.status, 409);
  assert.match(r.json.error, /This world is on Minecraft 26\.4-rc-2/);

  const weekly = seed('srv_vs_weekly', { type: 'VANILLA', mc: '25w10a', has: '25w10a' });
  assert.equal(installed.worldMc(row(weekly)), '25w10a');
  assert.equal((await check(weekly, '1.21.1')).unsure, true);
  const unasked = await upgrade(weekly, { targetVersion: '1.21.1', force: false });
  assert.equal(unasked.status, 409);
  assert.match(unasked.json.error, /can't tell/);
});

// ---- what each server software has ------------------------------------------------------

test('Leaf and Pufferfish are not judged by the builds of Paper', async () => {
  for (const type of ['LEAF', 'PUFFERFISH'])
    assert.equal((await loaderVersions.mcBuildState(type, '26.3')).state, 'unknown', type);
  assert.equal(await loaderVersions.latestMcFor('LEAF'), '26.4.1');
  assert.equal(await loaderVersions.latestMcFor('PUFFERFISH'), null);
  assert.equal((await check(seed('srv_vs_leaf', { type: 'LEAF', mc: '26.2', has: '26.2' }), '26.3')).unchecked, true);
});

test('Purpur versions after its current one are early builds, and are not offered as updates', async () => {
  const id = seed('srv_vs_purpur', { type: 'PURPUR', mc: '26.2', has: '26.2' });
  assert.equal((await loaderVersions.mcBuildState('PURPUR', '26.3')).state, 'ready');
  assert.equal((await check(id, '26.4.1')).early, 'beta');
  const r = await upgrade(id, { targetVersion: '26.4.1', force: false });
  assert.equal(r.status, 409);
  assert.match(r.json.error, /only has early builds/);
  const follows = seed('srv_vs_purpur2', { type: 'PURPUR', has: '26.3' });
  const findings = await require('../src/updates/checker').checkAll();
  assert.deepEqual(
    findings.filter((f) => f.kind === 'mc_version' && [id, follows].includes(f.server)),
    []
  );
});

test('mod update checks for a server on LATEST ask for the version it has installed', async (t) => {
  const modrinth = require('../src/services/modrinthApi');
  const id = seed('srv_vs_mods', { type: 'FABRIC', world: '26.3' });
  db.run(
    `INSERT INTO library_files (id, category, name, filename, rel_path, sha256, size_bytes, platform, project_id, version)
     VALUES ('lib_vs', 'mod', 'A', 'a.jar', 'library/a.jar', 'sha-vs', 1, 'modrinth', 'proj_vs', '1')`
  );
  db.run(
    `INSERT INTO server_content (id, server_id, library_id, kind, managed_by, name, filename, version)
     VALUES ('sc_vs', ?, 'lib_vs', 'mod', 'overlay', 'A', 'a.jar', '1')`,
    id
  );
  const asked = [];
  t.mock.method(modrinth, 'getVersions', async (_project, filter) => {
    asked.push(filter);
    return [];
  });
  await require('../src/updates/checker').checkAll();
  assert.deepEqual(
    asked.map((f) => f.mcVersion),
    ['26.3']
  );
});

// ---- restoring ----------------------------------------------------------------------------

/** A backup of what the server's folder holds right now. */
async function backUp(id, name) {
  fs.mkdirSync(dataPath('backups', id), { recursive: true });
  const rel = `backups/${id}/${name}.zip`;
  await backups.zipDirectory(dataPath('servers', id), dataPath(rel));
  db.run(
    `INSERT INTO backups (id, server_id, filename, rel_path, size_bytes, reason) VALUES (?, ?, ?, ?, 10, 'manual')`,
    ...[name, id, `${name}.zip`, rel]
  );
  return name;
}
const restoreInfo = (id, backup, who = 'admin') =>
  app.req('GET', `/api/servers/${id}/backups/${backup}/version`, { cookie: cookies[who] });
const restore = (id, backup, body, who = 'admin') =>
  app.req('POST', `/api/servers/${id}/backups/${backup}/restore`, { cookie: cookies[who], body });

test('a restore says which version the backup is from, and sets the server back to it when asked', async () => {
  const id = seed('srv_vs_restore', { type: 'VANILLA', mc: '1.21.1', has: '1.21.1' });
  const old = await backUp(id, 'bk_vs_old');
  assert.deepEqual((await restoreInfo(id, old)).json.order, 'same');
  db.run("UPDATE servers SET mc_version = '26.3' WHERE id = ?", id);
  fs.writeFileSync(
    dataPath('servers', id, '.vanilla-manifest.json'),
    JSON.stringify({ minecraftVersion: '26.3', n: 1 })
  );
  saveWorld(id, '26.3');
  const newer = await backUp(id, 'bk_vs_new');

  const found = (await restoreInfo(id, old)).json;
  assert.deepEqual([found.backup, found.server, found.order, found.canSet], ['1.21.1', '26.3', 'older', true]);

  const plain = await settle((await restore(id, old, {})).json.taskId);
  assert.equal(plain.state, 'done', plain.error);
  assert.equal(row(id).mc_version, '26.3', 'only when asked');
  const back = await settle((await restore(id, old, { setVersion: true })).json.taskId);
  assert.equal(back.state, 'done', back.error);
  assert.deepEqual([row(id).mc_version, installed.worldMc(row(id)), row(id).pending_recreate], ['1.21.1', '1.21.1', 1]);
  assert.equal((await restoreInfo(id, newer)).json.order, 'newer');
});

test('the version of a backup is for who manages the backups, and setting it needs the settings too', async () => {
  const id = seed('srv_vs_who', { type: 'VANILLA', mc: '26.2', has: '26.2' });
  const backup = await backUp(id, 'bk_vs_who');
  const codes = await Promise.all(
    ['viewer', 'operator', 'admin'].map(async (w) => (await restoreInfo(id, backup, w)).status)
  );
  assert.deepEqual(codes, [403, 200, 200]);
  const user = db.get("SELECT id FROM users WHERE username = 'operator_s'");
  db.run(
    'INSERT INTO user_server_permissions (user_id, server_id, perms) VALUES (?, ?, ?)',
    ...[user.id, id, JSON.stringify(['view', 'backups'])]
  );
  assert.equal((await restoreInfo(id, backup, 'operator')).json.canSet, false);
  const r = await restore(id, backup, { setVersion: true }, 'operator');
  assert.equal(r.status, 403);
  const elsewhere = await backUp(seed('srv_vs_hidden', { type: 'VANILLA', has: '26.2' }), 'bk_vs_hidden');
  const hidden = db.get("SELECT id FROM users WHERE username = 'operator_s'").id;
  db.run(
    'INSERT INTO user_server_permissions (user_id, server_id, perms) VALUES (?, ?, ?)',
    ...[hidden, 'srv_vs_hidden', '[]']
  );
  assert.equal((await restoreInfo(id, elsewhere, 'operator')).status, 404);
});
