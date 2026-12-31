'use strict';

// The Change Version button (#132): what it offers, what it refuses whatever
// anybody says, and who may use it. The servers here have the files a server
// has after it ran (the image's manifest, level.dat). No network and no Docker:
// the registries are seeded into the API cache, the backup and the rebuild are
// stand-ins.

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
const servers = require('../src/services/servers');
const installed = require('../src/services/installedVersion');
const versionChange = require('../src/services/versionChange');
const loaderVersions = require('../src/services/loaderVersions');

const release = (id) => ({ id, type: 'release', releaseTime: '2026-01-01T00:00:00Z' });
const MANIFEST = {
  latest: { release: '26.4.1', snapshot: '26.5-rc-1' },
  versions: [
    { id: '26.5-rc-1', type: 'snapshot', releaseTime: '2026-01-01T00:00:00Z' },
    ...['26.4.1', '26.4', '26.3', '26.2', '1.21.1', '1.20.4', '1.12.2'].map(release),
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

let port = 27900;
/** A server as it is on disk: `mc` is the setting, `has` what was installed, `world` what the world was saved with. */
function seed(id, { type = 'PAPER', mc = 'LATEST', has = null, world = has, env = {}, java = '' } = {}) {
  port += 2;
  db.run(
    `INSERT INTO servers (id, display_name, type, mc_version, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status, update_policy, env_json, java_tag)
     VALUES (?, ?, ?, ?, ?, ?, 'x', 1024, 1536, 'stopped', 'notify', ?, ?)`,
    ...[id, id, type, mc, port, port + 1, JSON.stringify(env), java]
  );
  fs.mkdirSync(dataPath('servers', id, 'world'), { recursive: true });
  const manifest = { PAPER: 'papermc', VANILLA: 'vanilla', NEOFORGE: 'neoforge' }[type];
  if (has && manifest)
    fs.writeFileSync(dataPath('servers', id, `.${manifest}-manifest.json`), JSON.stringify({ minecraftVersion: has }));
  if (world) saveWorld(id, world);
  return id;
}

/** level.dat with the one tag the panel reads the version from. */
function saveWorld(id, version) {
  const tag = Buffer.alloc(9 + version.length);
  tag[0] = 8;
  tag.writeUInt16BE(4, 1);
  tag.write('Name', 3);
  tag.writeUInt16BE(version.length, 7);
  tag.write(version, 9);
  fs.writeFileSync(dataPath('servers', id, 'world', 'level.dat'), zlib.gzipSync(tag));
}

const server = (id) => servers.getServer(id);
const setting = (id) => db.get('SELECT mc_version FROM servers WHERE id = ?', id).mc_version;
const pick = (list, value) => list.choices.find((c) => c.value === value);

async function settle(taskId) {
  for (let i = 0; i < 300; i++) {
    const t = tasks.getTask(taskId);
    if (t && t.state !== 'running') return t;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('task did not finish');
}

/** @type {Record<string, string>} */
const cookies = {};
let calls = [];

test.before(async () => {
  await app.start();
  cookies.admin = await app.adminCookie();
  for (const role of ['operator', 'viewer']) {
    await authService.createUser({ username: `${role}_v`, password: `${role}pass123`, role }, { actor: 'test' });
    const r = await app.req('POST', '/login', { body: { username: `${role}_v`, password: `${role}pass123` } });
    cookies[role] = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  }
  test.mock.method(backups, 'createBackup', async () => {
    calls.push('backup');
    return { id: 'bkp_test' };
  });
  test.mock.method(servers, 'recreateServer', async () => {
    calls.push('rebuild');
  });
  cache('mojang-version-manifest', MANIFEST);
  cache('loader:paper3-versions', { versions: ['26.4.1', '26.4', '26.3', '26.2', '1.21.1', '1.20.4', '1.12.2'] });
  cache('loader:paper3:26.4.1', build('BETA'));
  cache('loader:paper3:26.4', build('ALPHA'));
  for (const mc of ['26.3', '26.2', '1.21.1', '1.20.4', '1.12.2']) cache(`loader:paper3:${mc}`, build('STABLE'));
  cache('loader:neoforge', { versions: ['26.3.0.5', '26.4.1.6-beta', '26.4.1.7-beta'] });
});
test.after(() => app.stop());
test.beforeEach(() => {
  calls = [];
});

const as = (who, method, id, path, body) =>
  app.req(method, `/api/servers/${id}/mcversion/${path}`, { cookie: cookies[who], body });

test('what is installed comes from the files, and is read again once they change', () => {
  const id = seed('srv_vc_read', { has: '26.2' });
  assert.equal(installed.installedMc(server(id)), '26.2');
  const file = dataPath('servers', id, '.papermc-manifest.json');
  fs.writeFileSync(file, JSON.stringify({ minecraftVersion: '26.3', more: true }));
  assert.equal(installed.installedMc(server(id)), '26.3');
  assert.equal(installed.worldMc(server(id)), '26.2');
  fs.writeFileSync(file, '{"minecraftVersion": "26.');
  assert.equal(installed.installedMc(server(id)), '26.2', 'a damaged manifest leaves it to the world');
  assert.equal(installed.installedMc(server(seed('srv_vc_never'))), null);
});

test('versions compare by age, snapshots and pre-releases included', () => {
  const cmp = (a, b) => Math.sign(installed.compareMc(a, b, MANIFEST.versions));
  assert.equal(cmp('26.3', '1.21.1'), 1);
  assert.equal(cmp('1.9', '1.10'), -1);
  assert.equal(cmp('26.5-rc-1', '26.4.1'), 1);
  assert.equal(cmp('26.4-rc-1', '26.4'), -1, 'not in the list: before the release it leads up to');
  assert.equal(cmp('26.3', '26.3'), 0);
});

test('the picker: early builds are marked, older versions and what is set now cannot be picked', async () => {
  const id = seed('srv_vc_list', { has: '26.3' });
  const list = (await as('admin', 'GET', id, 'options')).json;
  assert.deepEqual([list.setting, list.installed, list.world, list.locked], ['LATEST', '26.3', '26.3', null]);
  assert.deepEqual([pick(list, 'LATEST').disabled, pick(list, 'LATEST').note], [true, 'Set now, 26.3 is installed']);
  assert.deepEqual([pick(list, '26.4.1').early, pick(list, '26.4.1').disabled], ['beta', false]);
  assert.equal(pick(list, '26.4').early, 'alpha');
  assert.equal(pick(list, '26.3').disabled, false, 'staying on what is installed is a choice');
  assert.deepEqual([pick(list, '26.2').disabled, pick(list, '26.2').note], [true, 'Older than this world']);
});

test('the Overview says what is installed next to LATEST, and what is ahead', async () => {
  const text = async (id) => (await versionChange.overviewVersion(server(id))).text;
  assert.equal(await text(seed('srv_vc_ov', { has: '26.3' })), 'LATEST (26.3 installed, 26.4.1 available as beta)');
  const pending = await versionChange.overviewVersion(server(seed('srv_vc_ov2', { mc: '26.4.1', has: '26.3' })));
  assert.deepEqual([pending.text, pending.note], ['26.4.1', '26.3 is installed until the next start.']);
});

test('an older version is refused everywhere, forced or not', async () => {
  const id = seed('srv_vc_old', { has: '26.3' });
  for (const r of [
    await as('admin', 'POST', id, 'check', { targetVersion: '26.2' }),
    await as('admin', 'POST', id, 'upgrade', { targetVersion: '26.2', force: true }),
    await app.req('PATCH', `/api/servers/${id}`, { cookie: cookies.admin, body: { mcVersion: '26.2' } }),
  ]) {
    assert.equal(r.status, 409);
    assert.match(r.json.error, /can't open a world on an older version/);
  }
  assert.equal(setting(id), 'LATEST');
  assert.deepEqual(calls, []);
});

test('a server that never started has no world to protect, so it can go anywhere', async () => {
  const id = seed('srv_vc_fresh', { mc: '26.3' });
  const r = await as('admin', 'POST', id, 'upgrade', { targetVersion: '1.20.4' });
  assert.equal(r.status, 202, r.text);
  assert.equal((await settle(r.json.taskId)).state, 'done');
  assert.equal(setting(id), '1.20.4');
});

test('LATEST to an early build and back: backup first, and LATEST waits until it has caught up', async () => {
  const id = seed('srv_vc_beta', { has: '26.3' });
  const check = await settle((await as('operator', 'POST', id, 'check', { targetVersion: '26.4.1' })).json.taskId);
  assert.equal(check.state, 'done', check.error);
  assert.deepEqual([check.result.from, check.result.early, check.result.convertsWorld], ['26.3', 'beta', true]);
  assert.deepEqual(calls, [], 'a check changes nothing');

  const unasked = await as('operator', 'POST', id, 'upgrade', { targetVersion: '26.4.1' });
  assert.equal(unasked.status, 409, 'an early build needs a yes');
  const r = await as('operator', 'POST', id, 'upgrade', { targetVersion: '26.4.1', force: true });
  assert.equal((await settle(r.json.taskId)).state, 'done');
  assert.deepEqual([setting(id), calls], ['26.4.1', ['backup', 'rebuild']]);

  // It starts: the image installs the beta and Minecraft converts the world.
  fs.writeFileSync(dataPath('servers', id, '.papermc-manifest.json'), JSON.stringify({ minecraftVersion: '26.4.1' }));
  saveWorld(id, '26.4.1');
  const back = await as('operator', 'POST', id, 'upgrade', { targetVersion: 'LATEST', force: true });
  assert.equal(back.status, 409);
  assert.match(
    back.json.error,
    /LATEST would install Minecraft 26\.3 right now, and this world is already on 26\.4\.1/
  );

  test.mock.method(loaderVersions, 'latestMcFor', async () => '26.4.1');
  try {
    const later = await as('operator', 'POST', id, 'upgrade', { targetVersion: 'LATEST', force: true });
    assert.equal(later.status, 202, later.text);
    assert.equal((await settle(later.json.taskId)).state, 'done');
    assert.equal(setting(id), 'LATEST');
  } finally {
    loaderVersions.latestMcFor.mock.restore();
  }
});

test('an early NeoForge names the build, because the image takes only finished ones by itself', async () => {
  const id = seed('srv_vc_neo', { type: 'NEOFORGE', mc: '26.3', has: '26.3' });
  const r = await as('admin', 'POST', id, 'upgrade', { targetVersion: '26.4.1', force: true });
  const task = await settle(r.json.taskId);
  assert.equal(task.state, 'done', task.error);
  assert.equal(server(id).env.NEOFORGE_VERSION, '26.4.1.7-beta');
});

test('a Java chosen by hand that is too old for the new version goes back to automatic', async () => {
  const id = seed('srv_vc_java', { type: 'VANILLA', mc: '1.20.4', has: '1.20.4', java: 'java17' });
  const r = await as('admin', 'POST', id, 'upgrade', { targetVersion: '26.3', force: true });
  const task = await settle(r.json.taskId);
  assert.equal(task.state, 'done', task.error);
  assert.equal(server(id).java_tag || '', '');
});

test('a server whose version is not its own to change says why', async () => {
  const cases = { CUSTOM: /your own server jar/, AUTO_CURSEFORGE: /modpack decides/, CRUCIBLE: /only exists for/ };
  for (const [type, why] of Object.entries(cases)) {
    const id = seed(`srv_vc_${type}`, { type, mc: '1.20.4' });
    const list = (await as('admin', 'GET', id, 'options')).json;
    assert.match(list.locked, why);
    assert.deepEqual(list.choices, []);
    const r = await as('admin', 'POST', id, 'upgrade', { targetVersion: '26.3', force: true });
    assert.equal(r.status, 409, type);
  }
});

test('a viewer gets none of it, an operator and an admin all of it', async () => {
  const id = seed('srv_vc_who', { has: '26.3' });
  const statuses = async (who) => [
    (await as(who, 'GET', id, 'options')).status,
    (await as(who, 'POST', id, 'check', { targetVersion: '26.4.1' })).status,
  ];
  assert.deepEqual(await statuses('viewer'), [403, 403]);
  assert.deepEqual(await statuses('operator'), [200, 202]);
  assert.deepEqual(await statuses('admin'), [200, 202]);
  const page = async (who) => (await app.req('GET', `/servers/${id}`, { cookie: cookies[who] })).text;
  assert.match(await page('operator'), /data-mc-change/);
  assert.doesNotMatch(await page('viewer'), /data-mc-change/);
});

test('update checks cover servers on LATEST, and take the offer back once it is installed', async () => {
  const checker = require('../src/updates/checker');
  db.run('DELETE FROM servers');
  const behind = seed('srv_vc_behind', { has: '26.2' });
  const newest = seed('srv_vc_newest', { has: '26.3' });
  seed('srv_vc_nofiles');
  const findings = await checker.checkAll();
  assert.deepEqual(
    findings.filter((f) => f.kind === 'mc_version').map((f) => [f.server, f.current, f.latest]),
    [[behind, '26.2', '26.3']]
  );
  const offered = (id) =>
    db.get("SELECT latest_version FROM update_checks WHERE subject_type = 'mc_version' AND subject_id = ?", id)
      ?.latest_version;
  assert.deepEqual([offered(behind), offered(newest) || null], ['26.3', null]);
  checker.settleFollowingVersion(behind);
  assert.equal(offered(behind), '26.3', 'still behind');
  fs.writeFileSync(
    dataPath('servers', behind, '.papermc-manifest.json'),
    JSON.stringify({ minecraftVersion: '26.3', x: 1 })
  );
  checker.settleFollowingVersion(behind);
  assert.equal(offered(behind), undefined);
});
