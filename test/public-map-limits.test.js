'use strict';

// The two limits of the public map link, with small numbers of their own.

require('./helpers/env');
process.env.RATE_LIMIT_PUBLIC_MAP_PER_MIN = '70';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const app = require('./helpers/app');
const db = require('../src/db');
const publicMap = require('../src/integrations/publicMap');

let base;
let mapServer;
const waiting = [];

test.before(async () => {
  base = await app.start();
  mapServer = http.createServer((req, res) => waiting.push(res)); // never answers by itself
  await new Promise((r) => mapServer.listen(0, '127.0.0.1', r));
  app.seedServer('srv_pml');
  db.run("UPDATE servers SET status = 'running' WHERE id = 'srv_pml'");
  db.run(
    "INSERT INTO integrations (server_id, kind, enabled, config_json) VALUES ('srv_pml', 'bluemap', 1, ?)",
    JSON.stringify({ hostPort: mapServer.address().port })
  );
  publicMap.setPublicMap('srv_pml', { enabled: true, slug: 'busy-map' });
});
test.after(async () => {
  mapServer.closeAllConnections();
  await new Promise((r) => mapServer.close(r));
  await app.stop();
});

const get = (signal) =>
  fetch(`${base}/live-map/busy-map/settings.json`, { signal }).then(
    (r) => r.status,
    () => 'gone'
  );

/** Wait for something another connection does. */
async function until(fn) {
  for (let i = 0; i < 500 && !fn(); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(fn(), 'waited five seconds for it');
}

test('one address can hold 60 files open, not more, and leaving frees them', async () => {
  const leave = new AbortController();
  const held = Array.from({ length: 60 }, () => get(leave.signal));
  await until(() => waiting.length === 60);
  assert.equal(await get(), 503);
  leave.abort();
  assert.deepEqual(new Set(await Promise.all(held)), new Set(['gone']));
  await until(() => waiting.every((res) => res.destroyed || res.closed));
  const next = get();
  await until(() => waiting.length === 61);
  waiting[60].end('{}');
  assert.equal(await next, 200);
});

test('one server can take only its share, and a block of IPv6 addresses counts as one visitor', () => {
  const { createSlots } = require('../src/web/mapFiles');
  const take = createSlots({ total: 10, perServer: 4, perVisitor: 3 });
  const from = (/** @type {string} */ ip) => /** @type {any} */ ({ ip });
  const mine = ['2001:db8:1:1::1', '2001:db8:1:1::2', '2001:db8:1:1:ffff::3'].map((ip) => take(from(ip), 'a'));
  assert.ok(mine.every(Boolean));
  assert.equal(take(from('2001:db8:1:1::4'), 'b'), null, 'the fourth address of the same home');
  assert.ok(take(from('192.0.2.1'), 'a'));
  assert.equal(take(from('192.0.2.2'), 'a'), null, 'the fifth file of server a');
  assert.ok(take(from('192.0.2.2'), 'b'), 'server b has its own share');
  mine[0]();
  mine[0](); // giving it back twice frees one slot, not two
  assert.ok(take(from('192.0.2.2'), 'a'));
  assert.equal(take(from('192.0.2.3'), 'a'), null);
});

test('past the limit per minute it answers 429, whatever the address', async () => {
  const codes = [];
  for (let i = 0; i < 12; i += 1) codes.push((await fetch(`${base}/live-map/nothing/`)).status);
  assert.equal(codes[0], 404);
  assert.equal(codes.at(-1), 429);
  const refused = await fetch(`${base}/live-map/nothing/`);
  assert.match(String(refused.headers.get('content-security-policy')), /sandbox allow-scripts/);
});
