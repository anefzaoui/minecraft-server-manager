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

test('the quotas start with the fullest server, and those without a quota come last', async () => {
  const mb = 1024 ** 2;
  for (const [id, port, quota, used] of [
    ['srv_sthalf', 25723, 100 * mb, 50 * mb],
    ['srv_stfull', 25724, 100 * mb, 99 * mb],
    ['srv_stbig', 25725, 0, 9000 * mb],
  ]) {
    app.seedServer(id);
    db.run(
      'UPDATE servers SET disk_quota_bytes = ?, port_game = ?, display_name = ? WHERE id = ?',
      quota,
      port,
      id,
      id
    );
    db.run('INSERT INTO storage_index (rel_path, size_bytes, file_count) VALUES (?, ?, 1)', `servers/${id}`, used);
  }
  const html = (await app.req('GET', '/storage', { cookie })).text;
  const table = html.slice(html.indexOf('Server Quotas'), html.indexOf('Largest Files'));
  const order = [...table.matchAll(/srv_st(half|full|big)(?=<)/g)].map((m) => m[1]);
  assert.deepEqual(order, ['full', 'half', 'big']);
  assert.ok(html.indexOf('One-Click Cleanup') < html.indexOf('Server Quotas'), 'below the categories');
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
