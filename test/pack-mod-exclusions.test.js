'use strict';

// Turning single mods of a modpack off and on again: the installer leaves them out from
// the next start, so until then the file is still there, and afterwards it's gone and
// needs a way back that doesn't start from its file.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');

let mods;
let servers;

test.before(() => {
  require('../src/db/migrate')?.migrate?.();
  mods = require('../src/services/mods');
  servers = require('../src/services/servers');
});

async function seed(id, type) {
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status)
     VALUES (?, ?, ?, ?, ?, 'x', 1024, 1536, 'stopped')`,
    id,
    id,
    type,
    25000 + Number(id.slice(-2)),
    26000 + Number(id.slice(-2))
  );
  await fsp.mkdir(dataPath('servers', id, 'mods'), { recursive: true });
  await fsp.writeFile(dataPath('servers', id, 'mods', 'sodium-0.6.jar'), 'jar');
  db.run(
    `INSERT INTO server_content (id, server_id, kind, name, filename, managed_by) VALUES (?, ?, 'mod', 'Sodium', 'sodium-0.6.jar', 'pack')`,
    `c_${id}`,
    id
  );
}
const only = async (id) => (await mods.listContent(id)).find((m) => m.file === 'sodium-0.6.jar');

test('a pack mod that was turned off says so until the server starts again, and can be turned on again', async () => {
  await seed('srv_ex01', 'MODRINTH');
  assert.equal((await only('srv_ex01')).leavingOut, undefined);
  await mods.setEnabled('srv_ex01', 'sodium-0.6.jar', false);
  const off = await only('srv_ex01');
  assert.equal(off.enabled, true, 'the file is still there');
  assert.equal(off.leavingOut, true);
  assert.deepEqual(mods.leftOutOfPack('srv_ex01'), []);

  await mods.setEnabled('srv_ex01', 'sodium-0.6.jar', true);
  assert.equal((await only('srv_ex01')).leavingOut, undefined);
});

test('once its file is gone it is listed as left out, and including it takes it off the list', async () => {
  await seed('srv_ex02', 'AUTO_CURSEFORGE');
  await mods.setEnabled('srv_ex02', 'sodium-0.6.jar', false);
  await fsp.rm(dataPath('servers', 'srv_ex02', 'mods', 'sodium-0.6.jar'));
  assert.deepEqual(mods.leftOutOfPack('srv_ex02'), ['sodium']);
  mods.includePackMod('srv_ex02', 'sodium');
  assert.deepEqual(mods.leftOutOfPack('srv_ex02'), []);
  assert.equal(servers.getServer('srv_ex02').env.CF_EXCLUDE_MODS, '');
  assert.throws(() => mods.includePackMod('srv_ex02', 'sodium'), { status: 404 });
});

test('a pack installed as a whole says its mods cannot be turned off one by one', async () => {
  await seed('srv_ex03', 'GTNH');
  assert.equal((await only('srv_ex03')).fixed, true);
  await assert.rejects(mods.setEnabled('srv_ex03', 'sodium-0.6.jar', false), { status: 409 });
});
