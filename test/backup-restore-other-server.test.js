'use strict';

// A deleted server's backups can be kept, and are of use only when they can go
// onto another server.

const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app');
const db = require('../src/db');
const backups = require('../src/services/backups');

let admin;
let limited;
/** @type {any[]} */
const calls = [];
const real = backups.restoreBackup;

test.before(async () => {
  await app.start();
  admin = await app.adminCookie();
  backups.restoreBackup = async (...args) => {
    calls.push(args);
    return { ok: true };
  };
  for (const [id, port, gone] of [
    ['srv_gone1', 25711, true],
    ['srv_here1', 25712, false],
  ]) {
    db.run(
      `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status, deleted_at)
       VALUES (?, ?, 'PAPER', ?, ?, 'x', 1024, 1536, 'stopped', ?)`,
      id,
      id,
      port,
      Number(port) + 1000,
      gone ? '2026-01-02 00:00:00' : null
    );
  }
  db.run(
    `INSERT INTO backups (id, server_id, filename, rel_path, size_bytes, reason, created_at)
     VALUES ('bk_kept', 'srv_gone1', 'kept.zip', 'backups/srv_gone1/kept.zip', 10, 'manual', '2026-01-01 12:00:00')`
  );
  const auth = require('../src/services/auth');
  await auth.createUser({ username: 'onlyhere', password: 'viewerpass123', role: 'viewer' }, { actor: 'test' });
  const user = db.get("SELECT id FROM users WHERE username = 'onlyhere'");
  db.run(
    `INSERT INTO user_server_permissions (user_id, server_id, perms) VALUES (?, 'srv_here1', ?)`,
    user.id,
    JSON.stringify(['view', 'backups'])
  );
  const r = await app.req('POST', '/login', { body: { username: 'onlyhere', password: 'viewerpass123' } });
  limited = (r.setCookie || []).map((c) => c.split(';')[0]).join('; ');
});
test.after(async () => {
  backups.restoreBackup = real;
  await app.stop();
});

test('the backups page marks a deleted server and offers the live ones as a place to restore to', async () => {
  const page = await app.req('GET', '/backups', { cookie: admin });
  assert.equal(page.status, 200);
  assert.match(page.text, /data-server-deleted="true"/);
  assert.doesNotMatch(page.text, /href="\/servers\/srv_gone1/);
  const targets = JSON.parse(/id="backups-targets">([^<]*)</.exec(page.text)[1]);
  assert.deepEqual(
    targets.map((t) => t.id),
    ['srv_here1']
  );
});

test('a kept backup can be restored onto another server', async () => {
  const r = await app.req('POST', '/api/servers/srv_here1/backups/bk_kept/restore', { cookie: admin, body: {} });
  assert.equal(r.status, 202);
  assert.equal(calls[0][0], 'srv_here1');
  assert.equal(calls[0][1], 'bk_kept');
  assert.equal(calls[0][2].fromAnyServer, true);
});

test("someone who doesn't manage the backup's own server can't pull it in", async () => {
  calls.length = 0;
  const r = await app.req('POST', '/api/servers/srv_here1/backups/bk_kept/restore', { cookie: limited, body: {} });
  assert.equal(r.status, 404);
  assert.equal(calls.length, 0);
});

test('the service itself keeps a backup to its own server unless told otherwise', async () => {
  await assert.rejects(real('srv_here1', 'bk_kept', {}), { status: 404 });
});
