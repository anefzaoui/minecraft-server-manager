'use strict';

// A pinned Forge, NeoForge, Paper or Purpur build belongs to one Minecraft
// version, so it doesn't survive a change of that version, whichever path the
// change takes (#61): the server API, the Updates page, a modpack, a blueprint.
// A build sent together with the new version is kept, and so are keywords and
// the Fabric and Quilt loaders, which don't depend on the Minecraft version.

const app = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const { tempZip } = require('./helpers/zipfix');
const backups = require('../src/services/backups');
const servers = require('../src/services/servers');
const packs = require('../src/services/packs');
const loaderPin = require('../src/services/loaderPin');
const loaderVersions = require('../src/services/loaderVersions');
const { dropStalePins, describeClearedPins } = require('../src/services/versionPins');
const blueprints = require('../src/blueprints');
const containers = require('../src/docker/containers');
const images = require('../src/docker/images');

const FORGE = { FORGE_VERSION: '47.4.10' };
let cookie;
let port = 30500;

function seed(id, { type = 'FORGE', mc = '1.20.1', env = {} } = {}) {
  port += 2;
  db.run(
    `INSERT INTO servers (id, display_name, type, mc_version, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status, env_json)
     VALUES (?, ?, ?, ?, ?, ?, 'x', 1024, 1536, 'stopped', ?)`,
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
  const row = db.get('SELECT mc_version, env_json, pending_recreate FROM servers WHERE id = ?', id);
  return { mc: row.mc_version, env: JSON.parse(row.env_json), pending: row.pending_recreate };
};
const lastEvent = (id, type) => {
  const row = db.get('SELECT * FROM events WHERE server_id = ? AND type = ? ORDER BY id DESC LIMIT 1', id, type);
  return row && { summary: row.summary, details: JSON.parse(row.details_json) };
};
const patch = (id, body) => app.req('PATCH', `/api/servers/${id}`, { cookie, body });

async function upgrade(id, body) {
  const r = await app.req('POST', `/api/servers/${id}/mcversion/upgrade`, { cookie, body });
  assert.equal(r.status, 202, r.text);
  const tasks = require('../src/services/tasks');
  for (let i = 0; i < 200; i++) {
    const t = tasks.getTask(r.json.taskId);
    if (t.state !== 'running') {
      assert.equal(t.state, 'done', t.error);
      return t.result;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('task did not finish');
}

test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
});
test.after(app.stop);
test.beforeEach((t) => {
  t.mock.method(backups, 'createBackup', async () => ({ id: 'bkp_test' }));
  t.mock.method(servers, 'recreateServer', async () => {});
});

test('dropStalePins leaves its input alone, and the sentence names every build it cleared', () => {
  const env = { FORGE_VERSION: '47.4.10', PAPER_BUILD: '232', PURPUR_BUILD: '2329', MOTD: 'kept' };
  const before = { ...env };
  const { env: next, clearedPins } = dropStalePins(env, { from: '1.20.1', to: 'LATEST', keep: ['PURPUR_BUILD'] });
  assert.deepEqual(env, before);
  assert.deepEqual(next, { PURPUR_BUILD: '2329', MOTD: 'kept' });
  assert.equal(
    describeClearedPins(clearedPins),
    'The pinned loader builds 47.4.10 and 232 were cleared, because they were made for the old Minecraft version.'
  );
  assert.equal(describeClearedPins({}), '');
});

// ---- PATCH /api/servers/:id --------------------------------------------------

test('the reported case: a Forge build pin goes when the API changes the Minecraft version', async () => {
  const id = seed('srv_vp_patch', { env: { ...FORGE, MOTD: 'kept' } });
  const r = await patch(id, { mcVersion: '1.21.1' });
  assert.equal(r.status, 200);
  assert.deepEqual(stored(id), { mc: '1.21.1', env: { MOTD: 'kept' }, pending: 1 });
  assert.deepEqual(r.json.clearedPins, FORGE, 'the answer says what was cleared');
  const event = lastEvent(id, 'config-changed');
  assert.equal(
    event.summary,
    'Configuration changed: mcVersion, env (rebuild required). The pinned loader build 47.4.10 was cleared, because it was made for the old Minecraft version.'
  );
  assert.deepEqual(event.details.clearedPins, FORGE);
});

test('every build made for one Minecraft version is cleared', async () => {
  for (const [type, key, value] of [
    ['FORGE', 'FORGE_VERSION', '14.23.5.2854'],
    ['NEOFORGE', 'NEOFORGE_VERSION', '21.1.86'],
    ['NEOFORGE', 'NEOFORGE_VERSION', '21.1.0-beta'],
    ['PAPER', 'PAPER_BUILD', '232'],
    ['PURPUR', 'PURPUR_BUILD', '2329'],
  ]) {
    const id = seed(`srv_vp_kind_${value}`, { type, env: { [key]: value } });
    const r = await patch(id, { mcVersion: '1.21.8' });
    assert.deepEqual(stored(id).env, {}, `${key}=${value}`);
    assert.deepEqual(r.json.clearedPins, { [key]: value });
  }
});

test('keywords and the Fabric and Quilt loaders stay: they follow the version by themselves', async () => {
  for (const [type, key, value] of [
    ['FORGE', 'FORGE_VERSION', 'latest'],
    ['FORGE', 'FORGE_VERSION', 'recommended'],
    ['NEOFORGE', 'NEOFORGE_VERSION', 'beta'],
    ['PURPUR', 'PURPUR_BUILD', 'LATEST'],
    ['PAPER', 'PAPER_CHANNEL', 'experimental'],
    ['FABRIC', 'FABRIC_LOADER_VERSION', '0.16.14'],
    ['QUILT', 'QUILT_LOADER_VERSION', '0.30.0'],
  ]) {
    const id = seed(`srv_vp_keep_${key}_${value}`, { type, env: { [key]: value } });
    const r = await patch(id, { mcVersion: '1.21.8' });
    assert.deepEqual(stored(id).env, { [key]: value });
    assert.deepEqual(r.json.clearedPins, {});
    assert.equal(
      lastEvent(id, 'config-changed').summary,
      'Configuration changed: mcVersion (rebuild required).',
      'nothing cleared, nothing said'
    );
  }
});

test('a save that leaves the Minecraft version alone leaves the pin alone', async () => {
  const id = seed('srv_vp_same', { env: FORGE });
  await patch(id, { mcVersion: '1.20.1', heapMb: 1200 });
  await patch(id, { env: { ...FORGE, MOTD: 'new' } });
  assert.deepEqual(stored(id).env, { ...FORGE, MOTD: 'new' });

  // An empty version and LATEST are the same thing to the server.
  const latest = seed('srv_vp_same_latest', { type: 'PAPER', mc: 'LATEST', env: { PAPER_BUILD: '50' } });
  await patch(latest, { mcVersion: '' });
  assert.deepEqual(stored(latest).env, { PAPER_BUILD: '50' });
});

test('a new version and a new build sent together: the build sent is kept', async () => {
  const id = seed('srv_vp_together', { env: { ...FORGE, MOTD: 'kept' } });
  const r = await patch(id, { mcVersion: '1.21.1', env: { FORGE_VERSION: '52.1.0', MOTD: 'kept' } });
  assert.deepEqual(stored(id), { mc: '1.21.1', env: { FORGE_VERSION: '52.1.0', MOTD: 'kept' }, pending: 1 });
  assert.deepEqual(r.json.clearedPins, {});

  const unpinned = seed('srv_vp_together_new', { type: 'PAPER', mc: '1.21.4' });
  await patch(unpinned, { mcVersion: '1.21.8', env: { PAPER_BUILD: '60' } });
  assert.deepEqual(stored(unpinned).env, { PAPER_BUILD: '60' });
});

test('a new version sent with the whole old env still clears the old pin in it', async () => {
  const id = seed('srv_vp_whole_env', { type: 'PAPER', mc: '1.21.4', env: { PAPER_BUILD: '50', MOTD: 'old' } });
  await patch(id, { mcVersion: '1.21.8', env: { PAPER_BUILD: '50', MOTD: 'new' } });
  assert.deepEqual(stored(id).env, { MOTD: 'new' });
});

test('changing the version of a server with an old unpinned pack is not refused because of its pin', () => {
  // Clearing writes the env, but the pack-pin guard judges only an env the caller sent.
  const id = seed('srv_vp_legacy', { type: 'AUTO_CURSEFORGE', env: { CF_SLUG: 'old-pack', ...FORGE } });
  servers.updateServer(id, { mcVersion: '1.21.1' }, { actor: 'test' });
  assert.deepEqual(stored(id).env, { CF_SLUG: 'old-pack' });
});

// ---- The Updates page --------------------------------------------------------

test('the reported Paper case: a build pinned from the Updates page goes with the next version update', async () => {
  const id = seed('srv_vp_paper', { type: 'PAPER', mc: '1.21.4', env: { MOTD: 'kept' } });
  await upgrade(id, { targetLoaderBuild: '232', envKey: 'PAPER_BUILD' });
  assert.deepEqual(stored(id).env, { MOTD: 'kept', PAPER_BUILD: '232' });

  const result = await upgrade(id, { targetVersion: '1.21.5' });
  assert.equal(stored(id).mc, '1.21.5');
  assert.deepEqual(stored(id).env, { MOTD: 'kept' });
  assert.equal(result.clearedPin, '232', 'the page tells the user from this');
});

test('the Updates page clears a Purpur build too', async () => {
  const id = seed('srv_vp_purpur', { type: 'PURPUR', mc: '1.21.1', env: { PURPUR_BUILD: '2329' } });
  const result = await upgrade(id, { targetVersion: '1.21.4' });
  assert.deepEqual(stored(id).env, {});
  assert.equal(result.clearedPin, '2329');
});

// ---- The other paths that write a Minecraft version ----------------------------

test('pinning a loader build on a server that follows the newest version keeps the new pin', async (t) => {
  t.mock.method(loaderVersions, 'checkBuild', async () => ({ known: true, closestNewer: null }));
  const id = seed('srv_vp_loaderpin', { mc: 'LATEST' });
  fs.writeFileSync(
    dataPath('servers', id, '.forge-manifest.json'),
    JSON.stringify({ minecraftVersion: '1.20.1', forgeVersion: '47.4.10' })
  );
  // Someone else saves the same build while the backup runs. It must not then
  // look like an old pin carried along with the version this change writes.
  t.mock.method(backups, 'createBackup', async () => {
    servers.updateServer(id, { env: FORGE }, { actor: 'other' });
    return { id: 'bkp_test' };
  });
  await loaderPin.applyLoaderVersion(id, '47.4.10', { actor: 'test', task: { step: () => {} } });
  assert.deepEqual(stored(id), { mc: '1.20.1', env: FORGE, pending: 1 });
});

test('a modpack that changes the Minecraft version clears the old pin, one that does not keeps it', async () => {
  const pack = (mcVersion) => ({
    platform: 'modrinth',
    projectRef: 'p',
    projectName: 'P',
    versionId: `v-${mcVersion}`,
    versionName: `v-${mcVersion}`,
    mcVersion,
    loaders: ['forge'],
  });
  const id = seed('srv_vp_pack', { env: { ...FORGE, MOTD: 'kept' } });
  await packs.applyPack(id, pack('1.20.1'), { actor: 'test', force: true });
  assert.equal(stored(id).env.FORGE_VERSION, '47.4.10');
  await packs.applyPack(id, pack(null), { actor: 'test', force: true });
  assert.equal(stored(id).env.FORGE_VERSION, '47.4.10', 'a pack that names no version changes none');

  await packs.applyPack(id, pack('1.21.1'), { actor: 'test', force: true });
  assert.equal(stored(id).mc, '1.21.1');
  assert.equal(stored(id).env.FORGE_VERSION, undefined);
  assert.equal(stored(id).env.MOTD, 'kept');
  assert.deepEqual(lastEvent(id, 'modpack-updated').details.clearedPins, FORGE);
});

test('a blueprint keeps its pin, unless it is imported with another Minecraft version', async (t) => {
  const ports = require('../src/services/ports');
  t.mock.method(ports, 'probe', async () => true);
  t.mock.method(images, 'ensureImage', async () => {});
  t.mock.method(images, 'ensureRecentImage', async () => {});
  t.mock.method(containers, 'createContainer', async () => 'cid-test');
  t.mock.method(containers, 'removeContainer', async () => {});
  const zip = await tempZip('forge.mcserver.zip', {
    'manifest.json': JSON.stringify({
      msm: 1,
      name: 'Forge blueprint',
      createdAt: '2026-01-01T00:00:00.000Z',
      panelVersion: '0.15.0',
      identity: { name: 'From blueprint' },
      config: { type: 'FORGE', mcVersion: '1.20.1', env: { ...FORGE, MOTD: 'kept' } },
      resources: { heapMb: 1024, containerMemoryMb: 1536, cpus: 0, diskQuotaGb: 0 },
    }),
  });
  t.after(() => {
    fs.rmSync(path.dirname(zip), { recursive: true, force: true });
    // Each new server gets a daily backup schedule, whose timer would keep this process alive.
    const scheduler = require('../src/services/scheduler');
    for (const s of scheduler.listSchedules()) scheduler.deleteSchedule(s.id, { actor: 'test' });
  });

  const same = await blueprints.importBlueprint(zip, {}, { actor: 'test' });
  assert.deepEqual(stored(same.server.id).env, { ...FORGE, MOTD: 'kept' });
  const named = await blueprints.importBlueprint(zip, { mcVersion: '1.20.1' }, { actor: 'test' });
  assert.deepEqual(stored(named.server.id).env, { ...FORGE, MOTD: 'kept' });

  const other = await blueprints.importBlueprint(zip, { mcVersion: '1.21.1' }, { actor: 'test' });
  assert.equal(stored(other.server.id).mc, '1.21.1');
  assert.deepEqual(stored(other.server.id).env, { MOTD: 'kept' });
  const event = lastEvent(other.server.id, 'blueprint-imported');
  assert.match(event.summary, /The pinned loader build 47\.4\.10 was cleared/);
  assert.deepEqual(event.details.clearedPins, FORGE);
});
