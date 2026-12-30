'use strict';

// POST /api/backups/:id/verify: auth, 404, healthy and damaged archives.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const app = require('./helpers/app');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const tasks = require('../src/services/tasks');
const { zipDirectory, verifyBackup } = require('../src/services/backups');

let cookie;
let viewerCookie;

test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
  const auth = require('../src/services/auth');
  await auth.createUser({ username: 'bkverifyviewer', password: 'viewerpass123', role: 'viewer' }, { actor: 'test' });
  const r = await app.req('POST', '/login', { body: { username: 'bkverifyviewer', password: 'viewerpass123' } });
  viewerCookie = (r.setCookie || []).map((c) => c.split(';')[0]).join('; ');
});
test.after(() => app.stop());

async function seedBackup() {
  const serverId = await app.seedServer();
  const id = typeof serverId === 'string' ? serverId : serverId.id;
  fs.mkdirSync(dataPath('servers', id), { recursive: true });
  fs.writeFileSync(dataPath('servers', id, 'a.txt'), 'hello');
  const rel = `backups/${id}/t.zip`;
  fs.mkdirSync(dataPath('backups', id), { recursive: true });
  await zipDirectory(dataPath('servers', id), dataPath(rel));
  db.run(
    "INSERT INTO backups (id, server_id, filename, rel_path, size_bytes, reason) VALUES ('bk_v1', ?, 't.zip', ?, 1, 'manual')",
    id,
    rel
  );
  return rel;
}

/** Wait for the task a verify started, and return how it ended. */
async function settle(taskId) {
  for (;;) {
    const t = tasks.getTask(taskId);
    if (t.state !== 'running') return t;
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('verify: healthy archive is ok, damaged fails, unknown is 404, viewer is refused', async () => {
  const rel = await seedBackup();
  const url = '/api/backups/bk_v1/verify';
  const ok = await app.req('POST', url, { cookie });
  assert.equal(ok.status, 202);
  const done = await settle(ok.json.taskId);
  assert.equal(done.state, 'done');
  assert.deepEqual(done.result, { ok: true, entries: 1, bytes: 5 });

  assert.equal((await app.req('POST', url, { cookie: viewerCookie })).status, 403);
  assert.equal((await app.req('POST', '/api/backups/bk_nope/verify', { cookie })).status, 404);

  fs.writeFileSync(dataPath(rel), 'garbage');
  const bad = await settle((await app.req('POST', url, { cookie })).json.taskId);
  assert.equal(bad.state, 'failed');
  assert.match(bad.error, /damaged/);
  assert.ok(db.get("SELECT 1 AS x FROM events WHERE type = 'backup-verify-failed'"), 'it is in the history');
});

test('verify: one changed byte inside a file is found, and the archive is closed afterwards', async () => {
  const zip = dataPath('backups', 'flip.zip');
  const dir = dataPath('tmp', 'flip');
  fs.mkdirSync(dir, { recursive: true });
  // Bytes that don't compress, so the archive stores them nearly as they are.
  fs.writeFileSync(`${dir}/region.mca`, require('node:crypto').randomBytes(200_000));
  await zipDirectory(dir, zip);
  const owner = db.get('SELECT server_id FROM backups LIMIT 1').server_id;
  db.run(
    "INSERT INTO backups (id, server_id, filename, rel_path, size_bytes, reason) VALUES ('bk_flip', ?, 'flip.zip', 'backups/flip.zip', 1, 'manual')",
    owner
  );
  assert.equal((await verifyBackup('bk_flip')).ok, true);

  const raw = fs.readFileSync(zip);
  raw[Math.floor(raw.length / 2)] ^= 0xff;
  fs.writeFileSync(zip, raw);
  await assert.rejects(verifyBackup('bk_flip'), { status: 422 });
  fs.rmSync(zip); // on Windows this fails while the panel still has the file open
  assert.equal(fs.existsSync(zip), false);
});
