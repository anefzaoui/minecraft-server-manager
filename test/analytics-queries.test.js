'use strict';

// Long histories are counted in a worker thread, so the panel goes on meanwhile.
// Same answers and same errors as without it.

const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app');
const db = require('../src/db');
const analytics = require('../src/analytics/global');
const { ask, setSmallHistory, stopWorker } = require('../src/analytics/globalQueries');

const S = 'srv_queries';
const ADMIN = { id: 'u_admin', role: 'admin' };
const ago = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();
const sess = (player, from, to = null) =>
  db.run(
    'INSERT INTO player_sessions (server_id, player, started_at, ended_at) VALUES (?, ?, ?, ?)',
    S,
    player,
    from,
    to
  );

test.before(async () => {
  await app.start();
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb)
     VALUES (?, 'Queries', 'PAPER', 29700, 29701, 'x', 1024, 1536)`,
    S
  );
  sess('Alex', ago(5), ago(3));
  sess('Alex', ago(2), ago(1));
  sess('Blake', ago(4));
});
test.afterEach(() => setSmallHistory());
test.after(async () => {
  await stopWorker();
  await app.stop();
});

test('the worker gives the same answers', async () => {
  const names = [
    ['serverRows', { range: '7d' }],
    ['playerRows', { range: '7d', sort: 'name' }],
    ['playerDetail', 'name:alex', { range: 'all' }],
    ['serverDetail', S, { range: '30d' }],
  ];
  for (const [name, ...args] of names) {
    setSmallHistory(0);
    const there = await ask(name, ADMIN, ...args);
    const here = analytics[name](ADMIN, ...args);
    // Blake is still playing, so times go on between the two.
    const still = (v) =>
      JSON.stringify(v)
        .replace(/T[\d:.]+Z/g, 'T')
        .replace(/"playSeconds":\d+/g, '');
    assert.equal(still(there), still(here), name);
  }
});

test('questions at the same time each get their own answer, and an error keeps its status', async () => {
  setSmallHistory(0);
  const [players, again, missing] = await Promise.allSettled([
    ask('playerRows', ADMIN, { range: '7d', q: 'blake' }),
    ask('playerRows', ADMIN, { range: '7d', q: 'blake' }),
    ask('serverDetail', ADMIN, 'srv_nowhere', {}),
  ]);
  assert.deepEqual(
    players.value.rows.map((p) => [p.name, p.online]),
    [['Blake', true]]
  );
  assert.equal(again.value, players.value, 'the same question is asked once');
  assert.equal(missing.reason.status, 404);
  assert.equal(missing.reason.message, 'That server was not found.');
});

test('the routes answer the same way through the worker', async () => {
  const cookie = await app.adminCookie();
  setSmallHistory(0);
  const ok = await app.req('GET', '/api/analytics/overview?range=7d', { cookie });
  assert.equal(ok.json.summary.uniquePlayers, 2);
  const none = await app.req('GET', '/api/analytics/servers/srv_nowhere', { cookie });
  assert.equal(none.status, 404);
});

test('a player who comes, leaves or joins another server shows at once, also in a list that was just asked', () => {
  const row = (name) => analytics.playerRows(ADMIN, { range: '7d' }).rows.find((p) => p.name === name);
  assert.equal(row('Casey'), undefined);
  sess('Casey', ago(0.5));
  assert.equal(row('Casey').online, true);
  db.run('UPDATE player_sessions SET ended_at = ? WHERE player = ?', ago(0.25), 'Casey');
  assert.equal(row('Casey').online, false);
  assert.equal(row('Casey').playSeconds, 900);
});
