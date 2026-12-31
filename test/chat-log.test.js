'use strict';

// The Chat tab: what players said and what the panel sent, in one log, for whoever may see the server.

const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app');
const db = require('../src/db');
const authService = require('../src/services/auth');
const permissions = require('../src/services/permissions');
const { recordEvent } = require('../src/events');

const ID = 'srv_chat1';
let admin;
let viewer;
let viewerId;

const line = (player, message, ts, { type = 'chat', server = ID } = {}) =>
  db.run(
    'INSERT INTO player_events (server_id, ts, type, player, message) VALUES (?, ?, ?, ?, ?)',
    server,
    ts,
    type,
    player,
    message
  );
const sent = (text) =>
  recordEvent({
    serverId: ID,
    actor: 'admin',
    type: 'chat-sent',
    summary: `Chat: ${text}.`,
    details: { mode: 'tellraw', target: '@a', text, color: 'gold' },
  });
const read = async (after, cookie = admin) =>
  app.req('GET', `/api/servers/${ID}/chat${after ? `?after=${after}` : ''}`, { cookie });
const texts = (r) => r.json.messages.map((m) => (m.player ? `<${m.player}> ${m.text}` : m.text));

test.before(async () => {
  await app.start();
  admin = await app.adminCookie();
  const user = await authService.createUser(
    { username: 'reader', password: 'reader-password-1', role: 'viewer' },
    { actor: 'test' }
  );
  viewerId = user.id;
  const r = await app.req('POST', '/login', { body: { username: 'reader', password: 'reader-password-1' } });
  viewer = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  app.seedServer(ID);
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb)
     VALUES ('srv_chat2', 'Other', 'PAPER', 25598, 26598, 'x', 1024, 1536)`
  );
});
test.after(() => app.stop());

test('players and the panel are in one log, oldest first, and nothing else is', async () => {
  line('Alex', 'first', '2026-01-01T10:00:00.000Z');
  line('Alex', '', '2026-01-01T10:00:01.000Z', { type: 'join' });
  line('[Server]', 'said by the panel', '2026-01-01T10:00:02.000Z');
  line('Sam', 'elsewhere', '2026-01-01T10:00:03.000Z', { server: 'srv_chat2' });
  sent('welcome');
  const r = await read();
  assert.equal(r.status, 200);
  assert.deepEqual(texts(r), ['<Alex> first', 'welcome']);
  assert.equal(r.json.messages[1].color, 'gold');
  assert.equal(r.json.messages[1].actor, 'admin');
});

test('the next question brings only what came since', async () => {
  const { cursor } = (await read()).json;
  assert.deepEqual(texts(await read(cursor)), []);
  line('Sam', 'second', '2026-01-01T09:00:00.000Z'); // an old time: read late from the log
  line('Sam', 'not here', '2026-01-01T09:00:00.000Z', { server: 'srv_chat2' });
  sent('hello');
  const next = await read(cursor);
  assert.deepEqual(texts(next), ['<Sam> second', 'hello']);
  assert.deepEqual(texts(await read(next.json.cursor)), []);
  assert.equal((await read('1;DROP')).status, 400);
});

test('whoever may read the console may read the chat, and nobody else', async () => {
  const page = `/servers/${ID}/chat`;
  assert.deepEqual(texts(await read(null, viewer)).at(-1), 'hello');
  assert.match((await app.req('GET', page, { cookie: viewer })).text, /first/);
  permissions.setGrant(viewerId, ID, [], { actor: 'test' });
  const hidden = await read(null, viewer);
  assert.equal(hidden.status, 404);
  assert.doesNotMatch(hidden.text, /first/);
  assert.equal((await app.req('GET', page, { cookie: viewer })).status, 404);
  assert.notEqual((await read(null, null)).status, 200);
});
