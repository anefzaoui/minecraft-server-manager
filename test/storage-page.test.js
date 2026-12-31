'use strict';

// The Storage page: what its tables sort by, and the bars of the trend.

const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app');
const db = require('../src/db');

let cookie;

test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
});
test.after(() => app.stop());

test('sizes sort by bytes, and a server without a quota has no value to sort by', async () => {
  const add = (id, port, quota) =>
    db.run(
      `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status, disk_quota_bytes)
       VALUES (?, ?, 'PAPER', ?, ?, 'x', 1024, 1536, 'stopped', ?)`,
      id,
      `Named ${id}`,
      port,
      port + 1000,
      quota
    );
  add('srv_stquota', 25721, 5 * 1024 ** 3);
  add('srv_stfree', 25722, 0);
  const html = (await app.req('GET', '/storage', { cookie })).text;
  assert.match(html, /data-th="Quota" data-value="5368709120"[^>]*>5\.0 GB</);
  assert.match(html, /data-th="Quota" data-value=""[^>]*>None</);
  assert.match(html, /data-th="Size" data-value="\d+"/);
});

test('each scan is a bar as high as its share of the largest one', async () => {
  db.run('DELETE FROM storage_snapshots');
  for (const bytes of [1, 50 * 1024, 100 * 1024]) {
    db.run("INSERT INTO storage_snapshots (total_bytes, per_server_json) VALUES (?, '{}')", bytes);
  }
  const html = (await app.req('GET', '/storage', { cookie })).text;
  const bars = [...html.matchAll(/style="height: (\d+)%" data-tip="([^"]+)"/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(bars, [
    ['4', '1 B.'],
    ['50', '50.0 KB.'],
    ['100', '100 KB.'],
  ]);
});
