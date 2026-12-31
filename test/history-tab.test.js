'use strict';

// A server's History tab: plain words that the stored type still finds, and an
// export offered only to the people the export route lets in.

const h = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db');
const permissions = require('../src/services/permissions');
const { recordEvent } = require('../src/events');

const ID = 'srv_history';

let admin;
test.before(async () => {
  await h.start();
  admin = await h.adminCookie();
});
test.after(() => h.stop());

test('the type column shows words and keeps the stored type for the search', async () => {
  h.seedServer(ID);
  recordEvent({ serverId: ID, type: 'player-ban', summary: 'Someone was banned.' });
  const { text } = await h.req('GET', `/servers/${ID}/history`, { cookie: admin });
  assert.match(text, /data-search="player-ban"><span class="badge">Player Banned</);
});

test('"All Events" is there only for someone the export lets in', async () => {
  const body = { username: 'viewer_h', password: 'viewerpass12345', role: 'viewer' };
  assert.equal((await h.req('POST', '/api/users', { cookie: admin, body })).status, 201);
  const login = await h.req('POST', '/login', { body });
  const viewer = login.setCookie.map((c) => c.split(';')[0]).join('; ');
  const look = async (cookie) => ({
    offered: /events\/export\?format=csv/.test((await h.req('GET', `/servers/${ID}/history`, { cookie })).text),
    status: (await h.req('GET', `/api/servers/${ID}/events/export?format=csv`, { cookie })).status,
  });
  assert.deepEqual(await look(admin), { offered: true, status: 200 });
  assert.deepEqual(await look(viewer), { offered: false, status: 403 });
  const { id } = db.get("SELECT id FROM users WHERE username = 'viewer_h'");
  permissions.setGrant(id, ID, ['view', 'files'], { actor: 'admin' });
  assert.deepEqual(await look(viewer), { offered: true, status: 200 });
});
