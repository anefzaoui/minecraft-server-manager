'use strict';

// What is picked in a world's row is done to that world. Copying one to another
// server took the active world whatever the row was, and with "replace" put it
// over the target's. Every check here looks at the files, not at the answer.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const containers = require('../src/docker/containers');
let running = '';
containers.inspectStatus = /** @type {any} */ (
  async (id) => (id === running ? { exists: true, status: 'running' } : { exists: false })
);
/** @type {string[]} */
const typed = [];
containers.execCapture = /** @type {any} */ (
  async (id, cmd) => {
    typed.push(`${id} ${cmd.slice(1).join(' ')}`);
    return { stdout: '', exitCode: 0 };
  }
);
const backups = require('../src/services/backups');
backups.createBackupUnguarded = /** @type {any} */ (async () => ({}));

const app = require('./helpers/app');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const { readZipIndex } = require('../src/utils/zip');

let cookie;
let next = 0;

/** A server with two worlds that differ: "world" is active, "picked" has a Nether too. */
function twoWorlds() {
  const id = app.seedServer(`srv_pick${next++}`);
  for (const dir of ['world', 'picked', 'picked_nether']) {
    fs.mkdirSync(dataPath('servers', id, dir), { recursive: true });
    fs.writeFileSync(dataPath('servers', id, dir, 'level.dat'), zlib.gzipSync(dir));
    fs.writeFileSync(dataPath('servers', id, dir, 'mark.txt'), `${id} ${dir}`);
  }
  return id;
}
const mark = (id, dir) => fs.readFileSync(dataPath('servers', id, dir, 'mark.txt'), 'utf8');
const dirs = (id) => fs.readdirSync(dataPath('servers', id)).sort();
const post = (id, action, body) => app.req('POST', `/api/servers/${id}/worlds/${action}`, { cookie, body });
const events = (id) => db.all('SELECT summary FROM events WHERE server_id = ?', id).map((e) => e.summary);

test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
});
test.after(() => app.stop());

test('copying next to the worlds of another server takes the picked world', async () => {
  const [from, to] = [twoWorlds(), twoWorlds()];
  const r = await post(from, 'copy-to', {
    world: 'picked',
    targetServerId: to,
    mode: 'alongside',
    newName: 'came',
    confirm: true,
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(mark(to, 'came'), `${from} picked`);
  assert.equal(mark(to, 'came_nether'), `${from} picked_nether`);
  assert.equal(mark(to, 'world'), `${to} world`, "the target's own world stays");
  assert.ok(
    events(to).some((s) => s.startsWith('World "picked" copied from ') && s.includes('as "came"')),
    events(to).join('\n')
  );
});

test('replacing the world of another server takes the picked world', async () => {
  const [from, to] = [twoWorlds(), twoWorlds()];
  const r = await post(from, 'copy-to', { world: 'picked', targetServerId: to, mode: 'replace', confirm: true });
  assert.equal(r.status, 200, r.text);
  assert.equal(mark(to, 'world'), `${from} picked`);
  assert.equal(mark(to, 'world_nether'), `${from} picked_nether`);
  assert.equal(mark(from, 'world'), `${from} world`, 'the source is only read');
});

test('without a name it is the active world, as before', async () => {
  const [from, to] = [twoWorlds(), twoWorlds()];
  const r = await post(from, 'copy-to', { targetServerId: to, mode: 'alongside', newName: 'came', confirm: true });
  assert.equal(r.status, 200, r.text);
  assert.equal(mark(to, 'came'), `${from} world`);
});

test('only a world the server has can be copied', async () => {
  const [from, to] = [twoWorlds(), twoWorlds()];
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'msm-pick-'));
  fs.writeFileSync(path.join(outside, 'level.dat'), 'x');
  const link = path.join(dataPath('servers', from), 'linked'); // the path guard refuses it itself once it is there
  fs.symlinkSync(outside, link, 'junction');
  fs.mkdirSync(dataPath('servers', from, 'plugins'));
  const before = dirs(to);
  try {
    const cases = { ghost: 404, plugins: 404, picked_nether: 404, linked: 404, '..': 400, [`../${to}/world`]: 400 };
    for (const [world, status] of Object.entries(cases)) {
      const r = await post(from, 'copy-to', {
        world,
        targetServerId: to,
        mode: 'alongside',
        newName: 'x',
        confirm: true,
      });
      assert.equal(r.status, status, `${world}: ${r.text}`);
    }
    assert.deepEqual(dirs(to), before);
  } finally {
    fs.unlinkSync(link);
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('the warnings are about the picked world', async () => {
  const [from, to] = [twoWorlds(), twoWorlds()];
  const name = Buffer.concat([Buffer.from('0800044e616d650006', 'hex'), Buffer.from('1.21.9')]);
  fs.writeFileSync(dataPath('servers', from, 'picked', 'level.dat'), zlib.gzipSync(name));
  db.run("UPDATE servers SET mc_version = '1.20.1' WHERE id IN (?, ?)", from, to);
  const ask = async (world) =>
    (await post(from, 'copy-to', { world, targetServerId: to, mode: 'alongside', newName: 'x' })).json;
  const { requiresConfirm, warnings } = await ask('picked');
  assert.equal(requiresConfirm, true);
  assert.match(warnings.join(), /last played on Minecraft 1\.21\.9/);
});

test('duplicate, rename, download and delete act on the picked world', async () => {
  const id = twoWorlds();
  assert.equal((await post(id, 'duplicate', { world: 'picked' })).status, 200);
  assert.equal(mark(id, 'picked-copy'), `${id} picked`);

  const staged = await require('../src/services/worlds').prepareWorldDownload(id, 'picked');
  const { entries } = await readZipIndex(staged.absPath);
  assert.ok(JSON.stringify(entries).includes('picked_nether/mark.txt'), 'its own Nether is in the zip');
  fs.rmSync(staged.absPath);

  assert.equal((await post(id, 'rename', { world: 'picked', newName: 'renamed' })).status, 200);
  assert.equal(mark(id, 'renamed'), `${id} picked`);
  const gone = await app.req('DELETE', `/api/servers/${id}/worlds/renamed`, { cookie });
  assert.equal(gone.status, 200, gone.text);
  assert.deepEqual(dirs(id), ['picked-copy', 'picked-copy_nether', 'world']);
  assert.equal(mark(id, 'world'), `${id} world`);
});

test('a name refused for two reasons gets one sentence for each', async () => {
  const [from, to] = [twoWorlds(), twoWorlds()];
  const r = await post(from, 'copy-to', { targetServerId: to, mode: 'alongside', newName: '../x' });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'World names cannot contain path separators. World names cannot start with a dot.');
});

test('a running server pauses saving for a world that is not the active one', async () => {
  const [id, to] = [twoWorlds(), twoWorlds()];
  const worlds = require('../src/services/worlds');
  const paused = [`${id} save-off`, `${id} save-all flush`, `${id} save-on`];
  running = id;
  try {
    for (const act of [
      () => worlds.copyBetweenServers(id, to, { world: 'picked', mode: 'alongside', newName: 'came' }),
      () => worlds.duplicateWorld(id, 'picked'),
      async () => fs.rmSync((await worlds.prepareWorldDownload(id, 'picked')).absPath),
    ]) {
      typed.length = 0;
      await act();
      assert.deepEqual(typed, paused, String(act));
    }
  } finally {
    running = '';
  }
});

test('asked first, "replace" says what it replaces, once and with the warnings, and touches nothing', async () => {
  const [from, to, empty] = [twoWorlds(), twoWorlds(), app.seedServer('srv_pickempty')];
  db.run("UPDATE servers SET display_name = 'Creative' WHERE id = ?", to);
  const replace = (targetServerId, more) =>
    post(from, 'copy-to', { world: 'picked', targetServerId, mode: 'replace', ...more });
  const asked = await replace(to, { ask: true });
  assert.deepEqual(asked.json.replaces, { world: 'world', server: 'Creative' });
  assert.equal(asked.json.requiresConfirm, true);
  assert.deepEqual(asked.json.warnings, []);
  assert.equal(mark(to, 'world'), `${to} world`);

  db.run("UPDATE servers SET type = 'VANILLA' WHERE id = ?", to);
  const warned = await replace(to, { ask: true });
  assert.equal(warned.json.replaces.world, 'world');
  assert.equal(warned.json.warnings.length, 1);

  const saved = await app.req('POST', '/api/worlds/extract', { cookie, body: { serverId: from } });
  const library = await app.req('POST', `/api/worlds/${saved.json.world.id}/install`, {
    cookie,
    body: { serverId: to, mode: 'replace', ask: true },
  });
  assert.equal(library.json.replaces.server, 'Creative');
  assert.equal(mark(to, 'world'), `${to} world`);

  const kept = db.get("SELECT COUNT(*) AS n FROM library_files WHERE category = 'world'").n;
  running = to;
  try {
    assert.equal((await replace(to, { ask: true })).status, 409, 'refused before the question');
  } finally {
    running = '';
  }
  assert.equal(db.get("SELECT COUNT(*) AS n FROM library_files WHERE category = 'world'").n, kept);

  assert.equal((await replace(to, { ask: true, confirm: true })).status, 200);
  assert.equal(mark(to, 'world'), `${from} picked`);
  const nothingThere = await replace(empty, { ask: true });
  assert.equal(nothingThere.json.requiresConfirm, undefined, 'nothing to replace, nothing to ask');
  assert.equal(mark(empty, 'world'), `${from} picked`);
});
