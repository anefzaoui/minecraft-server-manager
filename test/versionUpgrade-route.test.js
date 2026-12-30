'use strict';

// What POST /api/servers/:id/mcversion/upgrade does, seen from outside: the
// answer, the task title and steps, the backup note, what is stored before the
// rebuild, the history line and the task result. Written against the route
// before its logic moved to services/versionUpgrade.js (#62), so the move can
// be checked against it. The mod compatibility refusals are in
// compat-routes.test.js.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const app = require('./helpers/app');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const tasks = require('../src/services/tasks');

// Backups and rebuilds need Docker; what is tested is the flow around them.
const backups = require('../src/services/backups');
const servers = require('../src/services/servers');
const realCreateBackup = backups.createBackup;
const realRecreate = servers.recreateServer;

let cookie;
let port = 28500;
/** @type {any[]} */
let calls;

function seed(id, { type = 'FORGE', mc = '1.20.1', env = {} } = {}) {
  port += 2;
  db.run(
    `INSERT INTO servers (id, display_name, type, mc_version, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status, update_policy, env_json)
     VALUES (?, ?, ?, ?, ?, ?, 'x', 1024, 1536, 'stopped', 'notify', ?)`,
    id,
    id,
    type,
    mc,
    port,
    port + 1,
    JSON.stringify(env)
  );
  fs.mkdirSync(dataPath('servers', id), { recursive: true });
  return id;
}

const stored = (id) => {
  const row = db.get('SELECT mc_version, env_json FROM servers WHERE id = ?', id);
  return { mc: row.mc_version, env: JSON.parse(row.env_json) };
};
const history = (id) =>
  db.all('SELECT type, actor, summary FROM events WHERE server_id = ? ORDER BY id', id).map((row) => ({ ...row }));
// The step the page shows while a stub runs: the task of this server.
const stepOf = (id) => tasks.listTasks().find((t) => t.serverId === id)?.step;

async function settle(taskId) {
  for (let i = 0; i < 200; i++) {
    const t = tasks.getTask(taskId);
    if (t && t.state !== 'running') return t;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('task did not finish');
}

const upgrade = (id, body) => app.req('POST', `/api/servers/${id}/mcversion/upgrade`, { cookie, body });

test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
});

test.after(async () => {
  backups.createBackup = realCreateBackup;
  servers.recreateServer = realRecreate;
  await app.stop();
});

test.beforeEach(() => {
  calls = [];
  backups.createBackup = async (serverId, { reason, note, task }) => {
    calls.push(['backup', stepOf(serverId), reason, note, typeof task.step, stored(serverId)]);
    return { id: 'bkp_test' };
  };
  servers.recreateServer = async (serverId) => {
    calls.push(['rebuild', stepOf(serverId), stored(serverId)]);
  };
});

test('a version update: backup, then the version, then the rebuild, with the same words as before', async () => {
  const id = seed('srv_vu_version', { type: 'VANILLA', env: { MOTD: 'kept' } });
  const r = await upgrade(id, { targetVersion: '1.20.4' });
  assert.equal(r.status, 202);
  assert.deepEqual(Object.keys(r.json).sort(), ['ok', 'taskId']);
  const task = await settle(r.json.taskId);
  assert.equal(task.state, 'done', task.error);
  assert.equal(task.title, `Updating Minecraft version on ${id}…`);
  assert.deepEqual(calls, [
    [
      'backup',
      'Creating pre-update backup…',
      'pre-update',
      'Before Minecraft 1.20.1 → 1.20.4',
      'function',
      { mc: '1.20.1', env: { MOTD: 'kept' } },
    ],
    ['rebuild', 'Rebuilding the server…', { mc: '1.20.4', env: { MOTD: 'kept' } }],
  ]);
  assert.deepEqual(task.result, {
    ok: true,
    from: '1.20.1',
    to: '1.20.4',
    clearedPin: null,
    backupId: 'bkp_test',
  });
  assert.deepEqual(history(id), [
    { type: 'config-changed', actor: 'admin', summary: 'Configuration changed: mcVersion (rebuild required).' },
  ]);
});

test('a loader build update: its own title, note, history line and result', async () => {
  const id = seed('srv_vu_build', { type: 'PAPER', mc: '1.21.4' });
  const r = await upgrade(id, { targetLoaderBuild: '232', envKey: 'PAPER_BUILD' });
  assert.equal(r.status, 202);
  const task = await settle(r.json.taskId);
  assert.equal(task.state, 'done', task.error);
  assert.equal(task.title, `Updating the loader build on ${id}…`);
  assert.equal(calls[0][3], 'Before loader build default → 232');
  assert.deepEqual(calls[1], ['rebuild', 'Rebuilding the server…', { mc: '1.21.4', env: { PAPER_BUILD: '232' } }]);
  // No clearedPin here: the page only mentions one after a version change.
  assert.deepEqual(task.result, { ok: true, from: 'default', to: '232', backupId: 'bkp_test' });
  assert.deepEqual(history(id), [
    { type: 'config-changed', actor: 'admin', summary: 'Configuration changed: env (rebuild required).' },
  ]);
});

test('a version and its own build in one request: the build sent is the one kept', async () => {
  const id = seed('srv_vu_both', { env: { FORGE_VERSION: '47.4.10' } });
  const r = await upgrade(id, { targetVersion: '1.21.1', targetLoaderBuild: '52.1.0', envKey: 'FORGE_VERSION' });
  const task = await settle(r.json.taskId);
  assert.equal(task.state, 'done', task.error);
  assert.deepEqual(stored(id), { mc: '1.21.1', env: { FORGE_VERSION: '52.1.0' } });
  assert.deepEqual(task.result, {
    ok: true,
    from: '1.20.1',
    to: '1.21.1',
    clearedPin: null,
    backupId: 'bkp_test',
  });
});

test('a request that repeats the current build with a new version keeps that build', async () => {
  const id = seed('srv_vu_same_build', { type: 'PAPER', mc: '1.21.4', env: { PAPER_BUILD: '50' } });
  const r = await upgrade(id, { targetVersion: '1.21.8', targetLoaderBuild: '50', envKey: 'PAPER_BUILD' });
  const task = await settle(r.json.taskId);
  assert.equal(task.state, 'done', task.error);
  assert.deepEqual(stored(id), { mc: '1.21.8', env: { PAPER_BUILD: '50' } });
  assert.equal(task.result.clearedPin, null);
});

test('a settings save made while the backup runs survives the update', async () => {
  const id = seed('srv_vu_concurrent', { env: { FORGE_VERSION: '47.4.10' } });
  backups.createBackup = async (serverId) => {
    servers.updateServer(serverId, { env: { ...stored(serverId).env, MOTD: 'saved meanwhile' } }, { actor: 'other' });
    return { id: 'bkp_test' };
  };
  const r = await upgrade(id, { targetVersion: '1.20.2' });
  assert.equal((await settle(r.json.taskId)).state, 'done');
  assert.deepEqual(stored(id), { mc: '1.20.2', env: { MOTD: 'saved meanwhile' } });
});

test('a failed backup stops the update before anything is stored', async () => {
  const id = seed('srv_vu_nobackup', { type: 'PAPER', mc: '1.21.4', env: { PAPER_BUILD: '232' } });
  backups.createBackup = async () => {
    throw new Error('disk full');
  };
  const r = await upgrade(id, { targetVersion: '1.21.5' });
  const task = await settle(r.json.taskId);
  assert.equal(task.state, 'failed');
  assert.equal(task.error, 'disk full');
  assert.deepEqual(stored(id), { mc: '1.21.4', env: { PAPER_BUILD: '232' } });
  assert.deepEqual(calls, []);
});

test('requests that change nothing or name nothing are refused before any task starts', async () => {
  const id = seed('srv_vu_refuse', { type: 'PAPER', mc: '1.21.4', env: { PAPER_BUILD: '232' } });
  for (const body of [
    { targetVersion: '1.21.4' },
    { targetLoaderBuild: '232', envKey: 'PAPER_BUILD' },
    { targetVersion: '1.21.4', targetLoaderBuild: '232', envKey: 'PAPER_BUILD', force: true },
  ]) {
    const r = await upgrade(id, body);
    assert.equal(r.status, 409, JSON.stringify(body));
    assert.deepEqual(r.json, { ok: false, error: 'This server is already on that version.' });
  }
  for (const body of [{}, { targetLoaderBuild: '233' }, { targetLoaderBuild: '233', envKey: 'MOTD' }]) {
    assert.equal((await upgrade(id, body)).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(history(id), []);
});
