'use strict';

// The Updates page: ignored updates come after the others whatever the order,
// and the buttons are there only for people the panel would let use them.

const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app');
const db = require('../src/db');
const checker = require('../src/updates/checker');

let admin;
let viewer;
const real = checker.listOutdated;

test.before(async () => {
  await app.start();
  admin = await app.adminCookie();
  await require('../src/services/auth').createUser(
    { username: 'updviewer', password: 'viewerpass123', role: 'viewer' },
    { actor: 'test' }
  );
  const r = await app.req('POST', '/login', { body: { username: 'updviewer', password: 'viewerpass123' } });
  viewer = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status)
     VALUES ('srv_upage', 'Update Page', 'PAPER', 25741, 26741, 'x', 1024, 1536, 'stopped')`
  );
  const row = { serverId: 'srv_upage', server: 'Update Page', current: '1.2.0', latest: '1.10.0' };
  checker.listOutdated = () => [
    { ...row, kind: 'Plugin', subjectType: 'content', subject: 'Skipped One', contentId: 'c1', ignored: true },
    { ...row, kind: 'Plugin', subjectType: 'content', subject: 'Offered One', contentId: 'c2' },
    { ...row, kind: 'Docker Image', subjectType: 'image', subject: 'The image', imageUpgrade: true },
  ];
});

test.after(async () => {
  checker.listOutdated = real;
  await app.stop();
});

const rows = async (cookie) =>
  (await app.req('GET', '/updates', { cookie })).text.split('<tr data-update-row').slice(1);

test('an ignored update keeps to the end, can be found, and is not offered', async () => {
  const [ignored, offered] = await rows(admin);
  assert.match(ignored, /data-rank="1"/);
  assert.match(ignored, /data-values="Plugin\|Ignored"/);
  assert.match(ignored, /data-update-unignore/);
  assert.doesNotMatch(ignored, /data-update-upgrade/);
  assert.match(offered, /data-rank="0"/);
  assert.match(offered, /data-update-ignore[\s\S]*data-update-upgrade/);
});

test('a viewer reads the list without its buttons', async () => {
  const seen = await rows(viewer);
  assert.equal(seen.length, 3);
  assert.doesNotMatch(seen.join(''), /data-update-(ignore|unignore|upgrade)/);
  assert.doesNotMatch((await app.req('GET', '/updates', { cookie: viewer })).text, /id="updates-check-all"/);
});

test('mods and server software ask for different permissions', async () => {
  const permissions = require('../src/services/permissions');
  const can = permissions.can;
  permissions.can = (user, id, cap) => (cap === 'settings' ? false : can(user, id, cap));
  try {
    const [, plugin, image] = await rows(admin);
    assert.match(plugin, /data-update-upgrade/);
    assert.doesNotMatch(image, /data-update-upgrade/);
    assert.match(image, /data-update-ignore/);
  } finally {
    permissions.can = can;
  }
});
