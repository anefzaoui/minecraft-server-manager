'use strict';

// Several files at once in both file managers: each item is checked by itself, one that
// fails is named with its reason, and a half-done action never reads as a finished one.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const yauzl = require('yauzl');
const app = require('./helpers/app');
const config = require('../src/config');
const db = require('../src/db');
const authService = require('../src/services/auth');
const permissions = require('../src/services/permissions');
const selection = require('../src/services/fileSelection');
const { guardOp } = require('../src/services/opLock');

const SID = 'srv_select1';
const OTHER = 'srv_select2';
const at = (...p) => path.join(config.dataDir, 'servers', SID, ...p);
const users = {};
const URL = `/api/servers/${SID}/files/selection`;

async function user(username, role) {
  const u = await authService.createUser({ username, password: 'longpassword1', role }, { actor: 'test' });
  const r = await app.req('POST', '/login', { body: { username, password: 'longpassword1' } });
  return { id: u.id, cookie: r.setCookie.map((c) => c.split(';')[0]).join('; ') };
}
const post = (action, body, cookie = users.admin.cookie) => app.req('POST', `${URL}/${action}`, { cookie, body });

test.before(async () => {
  await app.start();
  users.admin = { cookie: await app.adminCookie() };
  users.operator = await user('op_sel', 'operator');
  users.viewer = await user('view_sel', 'viewer');
  app.seedServer(SID);
  app.seedServer(OTHER);
});
test.after(() => app.stop());

test.beforeEach(() => {
  fs.rmSync(at(), { recursive: true, force: true });
  fs.mkdirSync(at('mods', 'deep', 'empty'), { recursive: true });
  fs.mkdirSync(at('target'));
  fs.mkdirSync(path.join(config.dataDir, 'servers', OTHER), { recursive: true });
  for (const f of ['a.txt', 'b.txt', 'c.txt', 'mods/one.jar', 'mods/deep/two.jar']) fs.writeFileSync(at(f), f);
});

/** @returns {Promise<Record<string, string>>} entry name -> content */
function unzip(buffer) {
  return new Promise((resolve, reject) => {
    const out = {};
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err);
      zip.on('entry', (entry) => {
        if (entry.fileName.endsWith('/')) {
          out[entry.fileName] = '';
          return zip.readEntry();
        }
        zip.openReadStream(entry, async (e, stream) => {
          if (e) return reject(e);
          const parts = [];
          for await (const c of stream) parts.push(c);
          out[entry.fileName] = Buffer.concat(parts).toString();
          zip.readEntry();
        });
      });
      zip.on('end', () => resolve(out));
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}
async function download(token, cookie = users.admin.cookie, url = URL) {
  const res = await fetch(`${await app.start()}${url}/zip/${token}`, { headers: { Cookie: cookie } });
  return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) };
}

test('delete: what fails is named, the rest is gone, and the answer is not a success', async () => {
  const r = await post('delete', { paths: ['a.txt', 'mods', 'mods/one.jar', 'gone.txt', '../../panel.db', '.'] });
  assert.equal(r.status, 207);
  assert.equal(r.json.ok, false);
  assert.deepEqual([r.json.done, r.json.failed], [2, 3]);
  const by = Object.fromEntries(r.json.results.map((x) => [x.path, x]));
  assert.ok(by['a.txt'].ok && by.mods.ok);
  assert.equal(by['mods/one.jar'], undefined, 'it goes with its folder');
  assert.match(by['gone.txt'].error, /not there/);
  assert.match(by['../../panel.db'].error, /leads out/);
  assert.match(by[''].error, /root/);
  assert.deepEqual(fs.readdirSync(at()).sort(), ['b.txt', 'c.txt', 'target']);
  assert.ok(fs.existsSync(path.join(config.dataDir, 'panel.db')));
  const e = db.get("SELECT * FROM events WHERE type = 'files-deleted' ORDER BY id DESC LIMIT 1");
  assert.match(e.summary, /^Deleted 2 items \(.+ freed\)\. 3 items could not be deleted\.$/);
  assert.equal(e.server_id, SID);

  const all = await post('delete', { paths: ['b.txt', 'c.txt'] });
  assert.equal(all.status, 200);
  assert.equal(all.json.ok, true);
});

test('nothing deleted leaves no history entry that says otherwise', async () => {
  const before = db.get('SELECT COUNT(*) AS n FROM events').n;
  const r = await post('delete', { paths: ['nope'] });
  assert.deepEqual([r.status, r.json.done, r.json.failed], [207, 0, 1]);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM events').n, before);
});

test('move and copy: a name that is taken fails alone, a missing destination fails at once', async () => {
  fs.writeFileSync(at('target', 'b.txt'), 'mine');
  const moved = await post('move', { paths: ['a.txt', 'b.txt', 'target'], dest: 'target' });
  assert.deepEqual([moved.status, moved.json.done, moved.json.failed], [207, 1, 2]);
  assert.equal(moved.json.results[0].to, 'target/a.txt');
  assert.match(moved.json.results[1].error, /already exists/);
  assert.match(moved.json.results[2].error, /into itself/);
  assert.equal(fs.readFileSync(at('target', 'b.txt'), 'utf8'), 'mine');
  assert.ok(fs.existsSync(at('b.txt')));

  const copied = await post('copy', { paths: ['c.txt', 'mods'], dest: 'target' });
  assert.deepEqual([copied.status, copied.json.done], [200, 2]);
  assert.equal(fs.readFileSync(at('target', 'mods', 'deep', 'two.jar'), 'utf8'), 'mods/deep/two.jar');
  assert.ok(fs.existsSync(at('c.txt')));

  for (const dest of ['nowhere', '../../tmp', 'b.txt']) {
    const r = await post('move', { paths: ['c.txt'], dest });
    assert.equal(r.status, 400, dest);
    assert.ok(fs.existsSync(at('c.txt')));
  }
});

test('copies count together against the quota', async (t) => {
  const mb = Buffer.alloc(1024 * 1024);
  for (const f of ['x1', 'x2', 'x3']) fs.writeFileSync(at(f), mb);
  db.run('UPDATE servers SET disk_quota_bytes = ? WHERE id = ?', 2.5 * 1024 * 1024, SID);
  t.after(() => db.run('UPDATE servers SET disk_quota_bytes = 0 WHERE id = ?', SID));
  const r = await post('copy', { paths: ['x1', 'x2', 'x3'], dest: 'target' });
  assert.deepEqual([r.json.done, r.json.failed], [2, 1]);
  assert.match(r.json.results[2].error, /over its disk quota/);
});

test('a copy that breaks off leaves nothing under the full name', async (t) => {
  t.mock.method(fsp, 'cp', async (_from, to) => {
    fs.mkdirSync(to);
    throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
  });
  const r = await post('copy', { paths: ['mods'], dest: 'target' });
  assert.equal(r.json.results[0].error, 'The disk is full.');
  assert.deepEqual(fs.readdirSync(at('target')), []);
});

test('while another action holds the server, nothing is touched', async () => {
  let release;
  const holding = guardOp('restore', () => new Promise((resolve) => (release = resolve)))(SID);
  await new Promise((resolve) => setImmediate(resolve));
  const r = await post('delete', { paths: ['a.txt'] });
  release();
  await holding;
  assert.equal(r.status, 409);
  assert.ok(fs.existsSync(at('a.txt')));
});

test('zip: folders, empty folders and files come out as they are, under their own names', async () => {
  const r = await post('zip', { paths: ['mods', 'a.txt'] });
  assert.equal(r.status, 200);
  assert.equal(r.json.files, 3);
  const zip = await download(r.json.token);
  assert.equal(zip.status, 200);
  assert.match(zip.headers.get('content-disposition'), /filename="Test Server-2-items\.zip"/);
  assert.deepEqual(await unzip(zip.buffer), {
    'mods/deep/empty/': '',
    'mods/deep/two.jar': 'mods/deep/two.jar',
    'mods/one.jar': 'mods/one.jar',
    'a.txt': 'a.txt',
  });
  const one = await post('zip', { paths: ['mods/deep'] });
  const inner = await download(one.json.token);
  assert.match(inner.headers.get('content-disposition'), /filename="?deep\.zip"?$/);
  assert.deepEqual(Object.keys(await unzip(inner.buffer)).sort(), ['deep/empty/', 'deep/two.jar']);
});

test('zip: a big file streams whole, and what vanished in between is named inside', async () => {
  const big = Buffer.alloc(3 * 1024 * 1024, 'x');
  fs.writeFileSync(at('big.bin'), big);
  const r = await post('zip', { paths: ['big.bin', 'a.txt', 'b.txt'] });
  fs.rmSync(at('a.txt'));
  const out = await unzip((await download(r.json.token)).buffer);
  assert.equal(out['big.bin'].length, big.length);
  assert.equal(out['b.txt'], 'b.txt');
  assert.ok(!('a.txt' in out));
  assert.match(out['NOT-INCLUDED.txt'], /a\.txt: It is not there anymore\./);
});

test('zip: links are left out, and a missing item is said before the download', async (t) => {
  const outside = path.join(config.dataDir, 'servers', OTHER, 'secret.txt');
  fs.writeFileSync(outside, 'other server');
  try {
    fs.symlinkSync(path.dirname(outside), at('mods', 'link'), 'junction');
  } catch {
    return t.skip('links are not available here');
  }
  const r = await post('zip', { paths: ['mods', 'mods/link', 'nope'] });
  assert.deepEqual([r.status, r.json.done, r.json.failed], [207, 1, 1]);
  assert.match(r.json.results[1].error, /not there/);
  const names = Object.keys(await unzip((await download(r.json.token)).buffer));
  assert.ok(!names.some((n) => n.includes('link')), names.join());
  const link = await post('zip', { paths: ['mods/link'] });
  assert.deepEqual([link.json.done, link.json.token], [0, null]);

  // A folder that became a link before the download is left out as well.
  const swap = await post('zip', { paths: ['mods/deep'] });
  fs.rmSync(at('mods', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(outside), 'two.jar'), 'other server');
  fs.symlinkSync(path.dirname(outside), at('mods', 'deep'), 'junction');
  const out = await unzip((await download(swap.json.token)).buffer);
  assert.ok(!JSON.stringify(out).includes('other server'));
  assert.match(out['NOT-INCLUDED.txt'], /deep\/two\.jar/);
});

test('zip: too much is refused before anything is sent', async () => {
  const opts = { userId: 1 };
  await assert.rejects(selection.prepareZip(SID, ['mods', 'a.txt'], { ...opts, maxFiles: 2 }), { status: 413 });
  await assert.rejects(selection.prepareZip(SID, ['a.txt', 'b.txt'], { ...opts, maxBytes: 7 }), { status: 413 });
  assert.equal((await selection.prepareZip(SID, ['a.txt'], { ...opts, maxBytes: 5, maxFiles: 1 })).done, 1);
});

test('a zip link works only for who made it, on that server', async () => {
  const { json } = await post('zip', { paths: ['a.txt'] });
  assert.equal((await download(json.token, users.operator.cookie)).status, 404);
  assert.equal((await download(json.token, users.admin.cookie, `/api/servers/${OTHER}/files/selection`)).status, 404);
  assert.equal((await download(json.token, users.admin.cookie, '/api/files/selection')).status, 404);
  assert.equal((await download('nonsense')).status, 404);
  assert.equal((await download(json.token)).status, 200);
});

test('roles: a viewer needs the Files permission, and only on that server', async () => {
  const tries = [
    ['delete', { paths: ['a.txt'] }],
    ['move', { paths: ['a.txt'], dest: 'target' }],
    ['copy', { paths: ['a.txt'], dest: 'target' }],
    ['zip', { paths: ['a.txt'] }],
  ];
  for (const [action, body] of tries)
    assert.equal((await post(action, body, users.viewer.cookie)).status, 403, `viewer ${action}`);
  assert.ok(fs.existsSync(at('a.txt')));
  assert.equal((await post('copy', tries[2][1], users.operator.cookie)).status, 200);

  permissions.setGrant(users.viewer.id, SID, ['view', 'files'], { actor: 'test' });
  assert.equal((await post('zip', tries[3][1], users.viewer.cookie)).status, 200);
  const elsewhere = `/api/servers/${OTHER}/files/selection/zip`;
  assert.equal((await app.req('POST', elsewhere, { cookie: users.viewer.cookie, body: tries[3][1] })).status, 403);
  // The global manager is for admins.
  for (const u of ['viewer', 'operator']) {
    const r = await app.req('POST', '/api/files/selection/zip', {
      cookie: users[u].cookie,
      body: { paths: ['servers'] },
    });
    assert.equal(r.status, 403, u);
  }
});

test("global manager: the panel's own files fail one by one", async () => {
  const snap = path.join(config.dataDir, 'backups', '_panel');
  fs.mkdirSync(snap, { recursive: true });
  fs.writeFileSync(path.join(snap, 'panel-x.db'), 'a snapshot');
  const paths = ['panel.db', '.secret-key', 'backups', 'backups/_panel/panel-x.db', `servers/${SID}/a.txt`];
  const G = (action, body) =>
    app.req('POST', `/api/files/selection/${action}`, { cookie: users.admin.cookie, body: { paths, ...body } });
  const zip = await G('zip');
  // backups/_panel/... goes with "backups", which is refused as a whole.
  assert.deepEqual([zip.json.done, zip.json.failed], [1, 3]);
  const got = await download(zip.json.token, users.admin.cookie, '/api/files/selection');
  assert.deepEqual(await unzip(got.buffer), { [`servers/${SID}/a.txt`]: 'a.txt' });
  assert.equal((await G('copy', { dest: 'tmp' })).json.done, 1);
  assert.equal((await G('copy', { dest: 'backups/_panel' })).status, 403);
  assert.equal((await G('delete')).json.done, 1);
  assert.equal(fs.readFileSync(path.join(snap, 'panel-x.db'), 'utf8'), 'a snapshot');
  assert.ok(fs.existsSync(path.join(config.dataDir, 'panel.db')));
});

test('bad requests: nothing selected, too many, not a list; a long list of paths fits', async () => {
  for (const body of [{ paths: [] }, {}, { paths: 'a.txt' }, { paths: [1] }, { paths: Array(2001).fill('a') }])
    assert.equal((await post('delete', body)).status, 400, JSON.stringify(body).slice(0, 40));
  const long = Array.from({ length: 1500 }, (_, i) => `mods/${'n'.repeat(200)}-${i}.jar`);
  const r = await post('delete', { paths: long });
  assert.deepEqual([r.status, r.json.failed], [207, 1500]);
});
