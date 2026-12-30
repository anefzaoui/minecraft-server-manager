'use strict';

// Unlinking a modpack (#130): what is installed stays, on the same loader build and
// Minecraft version, and the pack no longer has a say in the server.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = require('./helpers/app');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const backups = require('../src/services/backups');
const packUnlink = require('../src/services/packUnlink');
const packs = require('../src/services/packs');
const tasks = require('../src/services/tasks');

const row = (id) => db.get('SELECT * FROM servers WHERE id = ?', id);
const steps = [];
const task = { step: (label) => steps.push(label), progress() {} };

/** A server running a pack, as the image leaves it after an install. */
function seedPack(id, { type = 'AUTO_CURSEFORGE', env = {}, platform = 'curseforge', manifest = true } = {}) {
  app.seedServer(id);
  db.run(
    'UPDATE servers SET type = ?, env_json = ?, mc_version = ?, pending_recreate = 0 WHERE id = ?',
    type,
    JSON.stringify(env),
    '1.20.1',
    id
  );
  db.run(
    `INSERT INTO server_packs (server_id, platform, project_ref, project_name, pinned_version_id, pinned_version_name)
     VALUES (?, ?, 'some-pack', 'Some Pack', '55', '1.4')`,
    id,
    platform
  );
  const dir = dataPath('servers', id);
  fs.mkdirSync(path.join(dir, 'mods'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'mods', 'packmod.jar'), 'pack mod');
  if (manifest) {
    fs.writeFileSync(
      path.join(dir, '.forge-manifest.json'),
      JSON.stringify({ minecraftVersion: '1.20.1', forgeVersion: '47.2.20' })
    );
  }
  return dir;
}

test('the server keeps its files, loader build and version, and loses the pack', async (t) => {
  const order = [];
  t.mock.method(backups, 'createBackup', async (serverId, opts) => {
    order.push(packs.getPack(serverId) ? 'backup while linked' : 'backup too late', opts.reason);
    return { id: 'bk_1' };
  });
  const dir = seedPack('srv_unl', {
    env: {
      CF_SLUG: 'some-pack',
      CF_FILE_ID: '55',
      CF_EXCLUDE_MODS: 'x',
      CF_API_KEY: 'k',
      MODRINTH_PROJECTS: 'lithium',
      MOTD: 'hi',
    },
  });
  db.run(
    `INSERT INTO server_content (id, server_id, kind, managed_by, name, filename) VALUES ('c1', 'srv_unl', 'mod', 'pack', 'Pack Mod', 'packmod.jar')`
  );
  db.run(
    `INSERT INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name) VALUES ('pack', 'srv_unl', '55', '56', '1.5')`
  );

  const result = await packUnlink.unlinkPack('srv_unl', { actor: 'tester', task });
  assert.deepEqual(result, { type: 'FORGE', mcVersion: '1.20.1', backupId: 'bk_1' });
  assert.deepEqual(order, ['backup while linked', 'pre-update']);

  const server = row('srv_unl');
  assert.equal(server.type, 'FORGE');
  assert.equal(server.mc_version, '1.20.1');
  assert.equal(server.pending_recreate, 1);
  assert.deepEqual(JSON.parse(server.env_json), {
    CF_API_KEY: 'k',
    MODRINTH_PROJECTS: 'lithium',
    MOTD: 'hi',
    FORGE_VERSION: '47.2.20',
  });
  assert.equal(packs.packIdentity('srv_unl'), null);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM update_checks WHERE subject_id = 'srv_unl'").n, 0);
  assert.equal(db.get("SELECT managed_by FROM server_content WHERE id = 'c1'").managed_by, 'overlay');
  assert.equal(fs.readFileSync(path.join(dir, 'mods', 'packmod.jar'), 'utf8'), 'pack mod');
  const event = db.get("SELECT summary FROM events WHERE server_id = 'srv_unl' AND type = 'modpack-unlinked'");
  assert.match(event.summary, /^Some Pack was unlinked\..* Forge server on Minecraft 1\.20\.1\.$/);
});

test('it refuses before the backup when there is nothing it could keep', async (t) => {
  const backup = t.mock.method(backups, 'createBackup', async () => ({ id: 'x' }));
  seedPack('srv_unl_new', { manifest: false });
  await assert.rejects(packUnlink.unlinkPack('srv_unl_new', { task }), {
    status: 409,
    message: /Start the server once/,
  });
  seedPack('srv_unl_gtnh', { type: 'GTNH', platform: 'gtnh', env: { GTNH_PACK_VERSION: '2.8.4' } });
  await assert.rejects(packUnlink.unlinkPack('srv_unl_gtnh', { task }), { status: 400, message: /can't be unlinked/ });
  app.seedServer('srv_unl_plain');
  await assert.rejects(packUnlink.unlinkPack('srv_unl_plain', { task }), { status: 400, message: /no modpack/ });
  assert.equal(backup.mock.callCount(), 0);
  assert.ok(packs.getPack('srv_unl_new'), 'still linked');
});

test('a failed backup leaves the server linked', async (t) => {
  t.mock.method(backups, 'createBackup', async () => {
    throw new Error('disk full');
  });
  seedPack('srv_unl_full');
  await assert.rejects(packUnlink.unlinkPack('srv_unl_full', { task }), /disk full/);
  assert.ok(packs.getPack('srv_unl_full'));
  assert.equal(row('srv_unl_full').type, 'AUTO_CURSEFORGE');
});

test('the route answers with a task, and an error right away when it cannot work', async (t) => {
  t.mock.method(backups, 'createBackup', async () => ({ id: 'bk_2' }));
  await app.start();
  t.after(() => app.stop());
  const cookie = await app.adminCookie();
  seedPack('srv_unl_api');
  const res = await app.req('POST', '/api/servers/srv_unl_api/pack/unlink', { cookie, body: {} });
  assert.equal(res.status, 202);
  const { taskId } = res.json;
  for (let i = 0; i < 100 && tasks.getTask(taskId).state === 'running'; i++)
    await new Promise((r) => setTimeout(r, 20));
  assert.equal(tasks.getTask(taskId).state, 'done');
  assert.equal(row('srv_unl_api').type, 'FORGE');
  const again = await app.req('POST', '/api/servers/srv_unl_api/pack/unlink', { cookie, body: {} });
  assert.equal(again.status, 400);
});
