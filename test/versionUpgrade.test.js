'use strict';

// services/versionUpgrade.js without HTTP: what assertUpgradable refuses and
// what applyUpgrade does, in which order. The route on top of it is covered by
// versionUpgrade-route.test.js and compat-routes.test.js.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { migrate } = require('../src/db/migrate');
migrate();
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const backups = require('../src/services/backups');
const servers = require('../src/services/servers');
const { assertUpgradable, applyUpgrade } = require('../src/services/versionUpgrade');

const realCreateBackup = backups.createBackup;
const realRecreate = servers.recreateServer;
let port = 29500;
/** @type {string[]} */
let steps;
const task = { step: (label) => steps.push(label) };

function seed(id, { type = 'PAPER', mc = '1.21.4', env = {}, mods = [] } = {}) {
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
  fs.mkdirSync(dataPath('servers', id, 'mods'), { recursive: true });
  for (const m of mods) fs.writeFileSync(path.join(dataPath('servers', id, 'mods'), m), 'not-a-real-jar');
  return servers.getServer(id);
}

test.beforeEach(() => {
  steps = [];
  backups.createBackup = async () => {
    steps.push('(backup)');
    return { id: 'bkp_unit' };
  };
  servers.recreateServer = async () => {
    steps.push('(rebuild)');
  };
});

test.after(() => {
  backups.createBackup = realCreateBackup;
  servers.recreateServer = realRecreate;
});

const refusal = (fn) => {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return assert.fail('it was not refused');
};

test('assertUpgradable says what the change consists of', () => {
  const server = seed('srv_us_plan', { env: { PAPER_BUILD: '232' } });
  assert.deepEqual(assertUpgradable(server, { targetVersion: '1.21.5' }), {
    versionChanging: true,
    buildChanging: false,
  });
  assert.deepEqual(assertUpgradable(server, { targetLoaderBuild: '233', envKey: 'PAPER_BUILD' }), {
    versionChanging: false,
    buildChanging: true,
  });
  assert.deepEqual(
    assertUpgradable(server, { targetVersion: '1.21.5', targetLoaderBuild: '114', envKey: 'PAPER_BUILD' }),
    { versionChanging: true, buildChanging: true }
  );
});

test('a change that changes nothing is a 409, even with force', () => {
  const server = seed('srv_us_noop', { env: { PAPER_BUILD: '232' } });
  for (const input of [
    { targetVersion: '1.21.4' },
    { targetVersion: '1.21.4', force: true },
    { targetLoaderBuild: '232', envKey: 'PAPER_BUILD' },
  ]) {
    const err = refusal(() => assertUpgradable(server, input));
    assert.equal(err.status, 409);
    assert.equal(err.message, 'This server is already on that version.');
    assert.equal(err.compatVerdict, undefined);
  }
});

test('an unchecked modded server is refused with the verdict on the error, and force goes past it', () => {
  const server = seed('srv_us_gate', { type: 'FORGE', mc: '1.20.1', mods: ['jei.jar'] });
  const err = refusal(() => assertUpgradable(server, { targetVersion: '1.20.4' }));
  assert.equal(err.status, 409);
  assert.equal(err.compatVerdict.reason, 'no-scan');
  assert.equal(err.message, err.compatVerdict.message);
  assert.equal(assertUpgradable(server, { targetVersion: '1.20.4', force: true }).versionChanging, true);
  // A build swap is not a version change: nothing to check the mods against.
  const build = { targetLoaderBuild: '47.4.10', envKey: 'FORGE_VERSION' };
  assert.equal(assertUpgradable(server, build).buildChanging, true);
});

test('a server that follows the newest version can be moved to a fixed one', async () => {
  const { id } = seed('srv_us_latest', { mc: 'LATEST' });
  const result = await applyUpgrade(id, { targetVersion: '1.21.8' }, { actor: 'tester', task });
  assert.deepEqual(result, { ok: true, from: 'LATEST', to: '1.21.8', clearedPin: null, backupId: 'bkp_unit' });
  assert.equal(servers.getServer(id).mc_version, '1.21.8');
});

test('applyUpgrade backs up before it writes, and rebuilds last', async () => {
  const { id } = seed('srv_us_order', { type: 'VANILLA' });
  await applyUpgrade(id, { targetVersion: '1.21.5' }, { actor: 'tester', task });
  assert.deepEqual(steps, [
    'Creating pre-update backup…',
    '(backup)',
    'Applying new version…',
    'Rebuilding the server…',
    '(rebuild)',
  ]);
});

test('applyUpgrade refuses on its own, before it backs up', async () => {
  const { id } = seed('srv_us_self', { type: 'FORGE', mc: '1.20.1', mods: ['jei.jar'] });
  const opts = { actor: 'tester', task };
  await assert.rejects(applyUpgrade(id, { targetVersion: '1.20.4' }, opts), { status: 409 });
  await assert.rejects(applyUpgrade(id, { targetVersion: '1.20.1' }, opts), { status: 409 });
  await assert.rejects(applyUpgrade('srv_us_missing', { targetVersion: '1.20.4' }, opts), { status: 404 });
  assert.deepEqual(steps, []);
});

test('applyUpgrade writes nothing when the rebuild would lose the Bedrock port on TCP', async (t) => {
  const { id } = seed('srv_us_bedrock', { type: 'VANILLA' });
  db.run('UPDATE servers SET port_bedrock = 19133 WHERE id = ?', id);
  t.mock.method(require('../src/docker/containers'), 'inspectStatus', async () => ({
    exists: true,
    status: 'running',
    hostPorts: ['19133/udp'],
  }));
  t.mock.method(require('../src/services/ports'), 'probe', async () => false);
  await assert.rejects(applyUpgrade(id, { targetVersion: '1.21.5' }, { actor: 'tester', task }), {
    code: 'BEDROCK_PORT_BUSY',
  });
  assert.deepEqual(steps, []);
  assert.equal(servers.getServer(id).mc_version, '1.21.4');
});

test('a server deleted while its backup ran is not rebuilt', async () => {
  const { id } = seed('srv_us_deleted');
  backups.createBackup = async () => {
    db.run("UPDATE servers SET deleted_at = datetime('now') WHERE id = ?", id);
    return { id: 'bkp_unit' };
  };
  await assert.rejects(applyUpgrade(id, { targetVersion: '1.21.5' }, { actor: 'tester', task }), { status: 404 });
  assert.ok(!steps.includes('(rebuild)'));
});
