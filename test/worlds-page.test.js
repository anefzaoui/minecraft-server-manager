'use strict';

// The world library on its page and on a server's Worlds tab: what it sorts by,
// and buttons only for people who may change the server's worlds.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const app = require('./helpers/app');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');

let admin;
let viewer;

test.before(async () => {
  await app.start();
  admin = await app.adminCookie();
  await require('../src/services/auth').createUser(
    { username: 'worldviewer', password: 'viewerpass123', role: 'viewer' },
    { actor: 'test' }
  );
  const r = await app.req('POST', '/login', { body: { username: 'worldviewer', password: 'viewerpass123' } });
  viewer = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status)
     VALUES ('srv_wpage', 'World Page', 'PAPER', 25731, 26731, 'x', 1024, 1536, 'stopped')`
  );
  for (const world of ['world', 'other']) {
    fs.mkdirSync(dataPath('servers', 'srv_wpage', world), { recursive: true });
    fs.writeFileSync(dataPath('servers', 'srv_wpage', world, 'level.dat'), 'x');
  }
  db.run(
    `INSERT INTO library_files (id, category, name, filename, rel_path, sha256, size_bytes, world_source, world_flavor, version)
     VALUES ('lib_wpage', 'world', 'Saved One', 'one.zip', 'library/worlds/one.zip', 'abcdef0123456789', 2048, 'upload', 'PAPER', '1.21.8')`
  );
});

test.after(() => app.stop());

const page = async (url, cookie) => (await app.req('GET', url, { cookie })).text;

test('both library tables sort by bytes and by version', async () => {
  for (const url of ['/worlds', '/servers/srv_wpage/worlds']) {
    const html = await page(url, admin);
    assert.match(html, /data-th="Size" data-value="2048"/, url);
    assert.match(html, /data-th="Version" data-value="1\.21\.8"/, url);
  }
});

test('the tab installs into this server, the page manages the library', async () => {
  const tab = await page('/servers/srv_wpage/worlds', admin);
  assert.match(tab, /data-lib-install/);
  assert.doesNotMatch(tab, /data-world-rename|data-world-delete/);
  const own = await page('/worlds', admin);
  assert.match(own, /data-world-install/);
  assert.match(own, /data-world-rename/);
  assert.doesNotMatch(own, /data-lib-install/);
});

test('a viewer sees the worlds without the buttons that change them', async () => {
  const html = await page('/servers/srv_wpage/worlds', viewer);
  assert.match(html, /data-world="other"/);
  assert.match(html, /Saved One/);
  assert.doesNotMatch(html, /data-world-act|data-lib-install|id="worlds-(extract|upload)"/);
  assert.match(await page('/servers/srv_wpage/worlds', admin), /data-world-act="activate"/);
});

test('the library page offers a viewer only the download', async () => {
  const html = await page('/worlds', viewer);
  assert.match(html, /\/api\/worlds\/lib_wpage\/download/);
  assert.doesNotMatch(html, /data-world-(install|rename|delete)|id="world-(upload|extract)"/);
});

test('a viewer who may change the worlds of one server can install there, and only there', async () => {
  const user = db.get("SELECT id FROM users WHERE username = 'worldviewer'");
  const other = app.seedServer('srv_wother');
  const { status } = await app.req('PUT', `/api/permissions/${user.id}/srv_wpage`, {
    cookie: admin,
    body: { perms: ['view', 'content'] },
  });
  assert.equal(status, 200);
  const html = await page('/worlds', viewer);
  assert.match(html, /data-world-install/);
  const options = html.match(/data-options="([^"]*)"/)[1];
  assert.ok(options.includes('srv_wpage') && !options.includes(other), options);
});

test('that viewer can save the world of the server, but not upload into the library', async () => {
  const html = await page('/servers/srv_wpage/worlds', viewer);
  assert.match(html, /id="worlds-extract"/);
  assert.doesNotMatch(html, /id="worlds-upload"/);
  assert.match(await page('/servers/srv_wpage/worlds', admin), /id="worlds-upload"/);
});

test('an operator who may change no server gets the library without what needs one', async () => {
  const { id } = await require('../src/services/auth').createUser(
    { username: 'worldoperator', password: 'operatorpass123', role: 'operator' },
    { actor: 'test' }
  );
  const r = await app.req('POST', '/login', { body: { username: 'worldoperator', password: 'operatorpass123' } });
  const operator = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  assert.match(await page('/worlds', operator), /data-world-install/);
  for (const server of db.all('SELECT id FROM servers')) {
    const { status } = await app.req('PUT', `/api/permissions/${id}/${server.id}`, {
      cookie: admin,
      body: { perms: ['view'] },
    });
    assert.equal(status, 200);
  }
  const html = await page('/worlds', operator);
  assert.doesNotMatch(html, /data-world-install|id="world-extract"/);
  assert.match(html, /id="world-upload"/);
});
