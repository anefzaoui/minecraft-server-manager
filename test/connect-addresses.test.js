'use strict';

// The addresses a server can be joined on, IPv6 included (#112), and the invite of
// a modpack server (#107).

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const app = require('./helpers/app'); // migrates
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const persistence = require('../src/storage/dataPersistence');
let container = false;
persistence.inContainer = () => container; // taken by hostAddresses when it loads
const { connectAddresses, hostPort } = require('../src/utils/hostAddresses');
const settings = require('../src/services/settings');
const invites = require('../src/integrations/invites');

const nic = (address, family = 'IPv4', internal = false) => ({ address, family, internal });
let nics = {};
test.beforeEach((t) => {
  container = false;
  nics = {
    lo: [nic('127.0.0.1', 'IPv4', true), nic('::1', 'IPv6', true)],
    eth0: [
      nic('203.0.113.9'),
      nic('192.168.1.20'),
      nic('fe80::1', 'IPv6'),
      nic('fd00::5', 'IPv6'),
      nic('2001:db8::20', 'IPv6'),
    ],
  };
  t.mock.method(os, 'networkInterfaces', () => nics);
  const real = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (String(url).startsWith('http://127.0.0.1')) return real(url, opts); // the panel itself
    const ip = String(url).includes('api6') ? '2001:db8::99' : '198.51.100.7';
    return new Response(ip);
  });
});

test('private IPv4 first, then the rest, then IPv6 in brackets, without link-local ones', () => {
  assert.deepEqual(connectAddresses(25565), [
    { address: '192.168.1.20:25565', kind: 'lan' },
    { address: '203.0.113.9:25565', kind: 'lan' },
    { address: '[2001:db8::20]:25565', kind: 'ipv6' },
  ]);
});

test('the address the panel is open under comes first, unless it only works on this machine', () => {
  assert.equal(connectAddresses(1, { seenAs: 'mc.lan' })[0].address, 'mc.lan:1');
  assert.equal(connectAddresses(1, { seenAs: '[2001:db8::7]' })[0].address, '[2001:db8::7]:1');
  for (const local of ['localhost', '127.0.0.1', '[::1]', '']) {
    assert.equal(connectAddresses(1, { seenAs: local })[0].address, '192.168.1.20:1', local);
  }
  assert.equal(connectAddresses(1, { seenAs: '192.168.1.20' }).filter((a) => a.address === '192.168.1.20:1').length, 1);
});

test("in a container, the panel's own Docker address is not offered when there is a better one", () => {
  container = true;
  nics = { eth0: [nic('172.17.0.2')] };
  assert.deepEqual(connectAddresses(1, { seenAs: '192.168.1.5' }), [{ address: '192.168.1.5:1', kind: 'seen' }]);
  assert.deepEqual(connectAddresses(1), [{ address: '172.17.0.2:1', kind: 'lan' }], 'better than nothing');
});

test('the public host may be an IPv6 address, bare or pasted with brackets and a port', (t) => {
  t.after(() => settings.setPublicHost(''));
  for (const typed of ['2001:DB8::1', '[2001:db8::1]', '[2001:db8::1]:25565']) {
    assert.equal(settings.setPublicHost(typed), '2001:db8::1');
  }
  assert.equal(settings.publicAddress(25570), '[2001:db8::1]:25570');
  assert.equal(connectAddresses(25570)[0].kind, 'domain');
  assert.equal(settings.setPublicHost('mc.example.com:25565'), 'mc.example.com');
  assert.throws(() => settings.setPublicHost('2001:db8:::zz'), { status: 400 });
  assert.equal(hostPort('mc.example.com', 1), 'mc.example.com:1');
});

let port = 25700;
function seed(id, type, env = {}) {
  db.run(
    `INSERT INTO servers (id, display_name, type, mc_version, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status, env_json)
     VALUES (?, 'My Server', ?, '1.20.1', ?, ?, 'x', 1024, 1536, 'stopped', ?)`,
    id,
    type,
    ++port,
    port + 1000,
    JSON.stringify(env)
  );
}
function addMod(server, name, platform) {
  const lib = `lib_${server}_${name}`;
  db.run(
    `INSERT INTO library_files (id, category, platform, project_id, file_id, name, filename, rel_path, sha256, size_bytes)
     VALUES (?, 'mod', ?, 'AABB', 'v1', ?, ?, ?, ?, 1)`,
    lib,
    platform,
    name,
    `${name}.jar`,
    `library/mods/${lib}.jar`,
    lib
  );
  db.run(
    `INSERT INTO server_content (id, server_id, library_id, kind, managed_by, name, filename) VALUES (?, ?, ?, 'mod', 'overlay', ?, ?)`,
    `sc_${lib}`,
    server,
    lib,
    name,
    `${name}.jar`
  );
}

test('the invite of a pack server names the pack, its version and link, and the mods added on top', async () => {
  seed('srv_inv', 'MODRINTH', { MODRINTH_MODPACK: 'cobblemon-fabric', MODRINTH_VERSION: 'abc' });
  db.run(
    `INSERT INTO server_packs (server_id, platform, project_ref, project_name, pinned_version_id, pinned_version_name)
     VALUES ('srv_inv', 'modrinth', 'cobblemon-fabric', 'Cobblemon', 'abc', '1.6.1')`
  );
  addMod('srv_inv', 'Lithium', 'modrinth');
  addMod('srv_inv', 'Homemade', 'upload');
  const info = await invites.inviteInfo('srv_inv');
  const url = 'https://modrinth.com/modpack/cobblemon-fabric/version/abc';
  assert.match(
    info.inviteText,
    new RegExp(`Modpack: Cobblemon, version 1\\.6\\.1\\. Install it in your launcher first: ${url}`)
  );
  assert.match(info.inviteText, /- Lithium: https:\/\/modrinth\.com\/project\/AABB\n- Homemade$/);
  assert.doesNotMatch(info.inviteText, /\.mrpack/, 'a file that would lack the mods of the pack is not mentioned');
  assert.equal(info.modded, true);
  await assert.rejects(invites.generateMrpack('srv_inv'), { status: 409 });
  assert.equal(info.publicAddress, `198.51.100.7:${port}`);
  assert.equal(info.publicAddressV6, `[2001:db8::99]:${port}`);
});

test('a CurseForge pack gets its file page, and a pack from a file is still named', async () => {
  seed('srv_inv_cf', 'AUTO_CURSEFORGE', { CF_SLUG: 'all-the-mods-10', CF_FILE_ID: '777' });
  const info = await invites.inviteInfo('srv_inv_cf');
  assert.equal(info.pack.url, 'https://www.curseforge.com/minecraft/modpacks/all-the-mods-10/files/777');
  seed('srv_inv_zip', 'AUTO_CURSEFORGE', { CF_SLUG: 'custom', CF_MODPACK_ZIP: '/data/pack.zip' });
  assert.match((await invites.inviteInfo('srv_inv_zip')).inviteText, /Modpack: the same modpack file/);
});

test('a server without a pack still offers the .mrpack', async () => {
  seed('srv_inv_mods', 'FABRIC');
  addMod('srv_inv_mods', 'Sodium', 'modrinth');
  fs.mkdirSync(dataPath('servers', 'srv_inv_mods', 'mods'), { recursive: true });
  fs.writeFileSync(dataPath('servers', 'srv_inv_mods', 'mods', 'Sodium.jar'), 'jar');
  const info = await invites.inviteInfo('srv_inv_mods');
  assert.equal(info.pack, null);
  assert.equal(info.modded, true, 'its mods count');
});

test('the page shows the invite text line by line, without extra spaces in front', async (t) => {
  await app.start();
  t.after(() => app.stop());
  const cookie = await app.adminCookie();
  const page = await app.req('GET', '/servers/srv_inv/invites', { cookie, headers: { Accept: 'text/html' } });
  const shown = /id="ig-invite-text">([\s\S]*?)<\/pre>/.exec(page.text)[1];
  assert.match(shown, /\nAddress: /);
  assert.match(shown, /\nModpack: Cobblemon/);
});
