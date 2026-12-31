'use strict';

// The panel's own files (its database, the keys, the snapshots in backups/_panel) are not
// part of any page, the file manager, a download, an export or the public API, for any role.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = require('./helpers/app');
const config = require('../src/config');
const db = require('../src/db');
const files = require('../src/services/files');
const worlds = require('../src/services/worlds');
const backups = require('../src/services/backups');
const blueprints = require('../src/blueprints');
const containers = require('../src/docker/containers');
const images = require('../src/docker/images');
const scheduler = require('../src/services/scheduler');
const { readZipIndex, readEntryBuffers } = require('../src/utils/zip');
const authService = require('../src/services/auth');
const { isPanelPath, holdsPanelFiles } = require('../src/storage/panelFiles');

const SID = 'srv_snapguard';
const NAME = 'panel-2026-01-02-03-04-05.db';
const REL = `backups/_panel/${NAME}`;
const MARK = 'content-of-a-snapshot';
const at = (...p) => path.join(config.dataDir, ...p);
const users = {};

test.before(async () => {
  await app.start();
  users.admin = await app.adminCookie();
  for (const role of ['operator', 'viewer']) {
    await authService.createUser({ username: `${role}_s`, password: 'longpassword1', role }, { actor: 'test' });
    const r = await app.req('POST', '/login', { body: { username: `${role}_s`, password: 'longpassword1' } });
    users[role] = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  }
  app.seedServer(SID);
  fs.mkdirSync(at('servers', SID), { recursive: true });
  fs.mkdirSync(at('backups', '_panel'), { recursive: true });
  fs.mkdirSync(at('backups', SID), { recursive: true });
  fs.writeFileSync(at(REL), MARK.repeat(1000));
  fs.writeFileSync(at('backups', SID, 'ordinary.txt'), MARK);
});
test.after(() => app.stop());

const intact = () => {
  assert.deepEqual(fs.readdirSync(at('backups', '_panel')), [NAME]);
  assert.equal(fs.readFileSync(at(REL), 'utf8'), MARK.repeat(1000));
};

test('the file manager API answers no for a snapshot, for every role and spelling', async () => {
  const spellings = [
    REL,
    'backups/_panel',
    `BACKUPS/_Panel/${NAME}`,
    `backups./_panel./${NAME}`,
    `servers/../backups/_panel/${NAME}`,
    `backups//_panel/./${NAME}`,
    `backups\\_panel\\${NAME}`,
  ];
  for (const [role, cookie] of Object.entries(users)) {
    for (const p of spellings) {
      const q = encodeURIComponent(p);
      const J = (m, u, body) => app.req(m, `/api/files${u}`, { cookie, body });
      const answers = [
        await J('GET', `/list?path=${q}`),
        await J('GET', `/read?path=${q}`),
        await J('GET', `/download?path=${q}`),
        await J('GET', `/search?q=content-of-a&path=${q}`),
        await J('DELETE', `?path=${q}`),
        await J('POST', '/write', { path: `${p}/x`, content: 'x' }),
        await J('POST', '/mkdir', { path: `${p}/x` }),
        await J('POST', '/rename', { path: p, newName: 'x' }),
        await J('POST', '/move', { path: p, dest: 'tmp' }),
        await J('POST', '/copy', { path: p, dest: 'tmp' }),
        await J('POST', '/copy', { path: `backups/${SID}/ordinary.txt`, dest: 'backups/_panel' }),
      ];
      for (const [i, r] of answers.entries()) {
        // On Linux a backslash or a trailing dot is another (missing) file.
        assert.ok([400, 403, 404].includes(r.status), `${role} ${p} #${i}: ${r.status}`);
        assert.ok(!r.text.includes(MARK), `${role} ${p} #${i}: content`);
      }
      if (p === REL && role === 'admin') assert.ok(answers.every((r) => r.status === 403));
    }
  }
  intact();
});

test('the folder it is in shows everything else, and can only be taken apart piece by piece', async () => {
  const { entries } = await files.list(null, 'backups');
  assert.deepEqual(
    entries.map((e) => e.name),
    [SID]
  );
  const refused = { status: 403 };
  await assert.rejects(files.copy(null, 'backups', 'tmp'), refused);
  await assert.rejects(files.move(null, 'backups', 'tmp'), refused);
  await assert.rejects(files.rename(null, 'backups', 'old'), refused);
  await assert.rejects(files.remove(null, 'backups'), refused);
  // A search from any level above it finds the ordinary file only.
  for (const subdir of ['', 'backups']) {
    const { matches } = await files.searchFiles(null, 'content-of-a', { subdir });
    assert.deepEqual(
      matches.map((m) => m.path),
      [`backups/${SID}/ordinary.txt`]
    );
  }
  intact();
});

test('a link counts as the file it stands for', async (t) => {
  const link = at('servers', SID, 'link');
  try {
    fs.symlinkSync(at('backups', '_panel'), link, 'junction');
  } catch {
    return t.skip('links are not available here');
  }
  t.after(() => fs.rmSync(link, { force: true }));
  const rel = `servers/${SID}/link/${NAME}`;
  await assert.rejects(files.statFile(null, rel), { status: 403 });
  await assert.rejects(files.list(null, `servers/${SID}/link`), { status: 403 });
  await assert.rejects(files.copy(null, rel, 'tmp'), { status: 403 });
  await assert.rejects(files.statFile(SID, `link/${NAME}`), { status: 400 });
  intact();
});

test('server routes, backup downloads and pages only serve their own files', async () => {
  for (const [role, cookie] of Object.entries(users)) {
    const up = encodeURIComponent(`../../${REL}`);
    for (const url of [
      `/api/servers/${SID}/files/download?path=${up}`,
      `/api/servers/${SID}/files/read?path=${up}`,
      `/api/servers/${SID}/configs/file?path=${up}`,
      `/api/servers/${SID}/logs/game/${up}`,
      `/api/servers/_panel/files/list`,
      `/api/backups/_panel/download`,
      `/api/backups/${encodeURIComponent(NAME)}/download`,
      `/${REL}`,
      `/data/${REL}`,
      `/files?path=${encodeURIComponent('backups/_panel')}`,
      `/files?path=backups`,
      '/storage',
      '/api/storage/largest-files',
    ]) {
      const r = await app.req('GET', url, { cookie });
      assert.ok(!r.text.includes(MARK), `${role} ${url}: content`);
      assert.ok(!r.text.includes(NAME), `${role} ${url}: name`);
      assert.ok(r.status < 500, `${role} ${url}: ${r.status}`);
    }
  }
  intact();
});

test('the public API does not know snapshots', async () => {
  const made = await app.req('POST', '/api/api-tokens', {
    cookie: users.admin,
    body: { label: 'probe', scopeAll: true },
  });
  const bearer = { Authorization: `Bearer ${made.json.token.token}` };
  assert.equal((await app.req('GET', '/api/v1/servers', { headers: bearer })).status, 200);
  for (const url of [
    '/api/v1/servers',
    '/api/v1/servers/_panel',
    '/api/v1/servers/_panel/backups',
    '/api/v1/metrics',
    '/api/v1/files/list?path=backups/_panel',
    `/api/v1/${REL}`,
  ]) {
    const r = await app.req('GET', url, { headers: bearer });
    assert.ok(!r.text.includes(NAME) && !r.text.includes(MARK), url);
  }
});

/** The entry names and the contents of a zip. A link in it is an entry that holds its target's path. */
async function unpacked(abs) {
  const { entries } = await readZipIndex(abs, { textEntry: () => false });
  const contents = await readEntryBuffers(abs, () => true);
  return {
    names: entries.map((e) => e.name).join('\n'),
    text: [...contents.values()].map((b) => b.toString('latin1')).join('\n'),
  };
}

test("exports, clones, backups and bundles hold only the server's own files", async (t) => {
  t.after(() => {
    fs.rmSync(at('servers', SID), { recursive: true, force: true });
    // The clone comes with a schedule, and its timer would keep this process running.
    for (const { id } of db.all('SELECT id FROM schedules')) scheduler.deleteSchedule(id, { actor: 'test' });
  });
  const own = (rel, text = 'own') => {
    fs.mkdirSync(path.dirname(at('servers', SID, rel)), { recursive: true });
    fs.writeFileSync(at('servers', SID, rel), text);
  };
  for (const f of ['config/own.toml', 'world/level.dat', 'world/region/own.mca', 'logs/own.log']) own(f);
  own('crash-reports/crash-own.txt', '---- Minecraft Crash Report ----');
  own('server.properties', 'level-name=world');
  const ask = (method, url, body) => app.req(method, url, { cookie: users.admin, body });
  await ask('GET', `/api/servers/${SID}/crashes`); // indexes the report
  const link = (rel, target, type) => fs.symlinkSync(target, at('servers', SID, rel), type);
  for (const dir of ['config/linked', 'world/linked', 'logs/linked', 'linked'])
    link(dir, at('backups', '_panel'), 'junction');
  let fileLinks = true;
  try {
    for (const f of ['config/linked.toml', 'world/linked.dat', 'logs/linked.log', 'crash-reports/crash-linked.txt'])
      link(f, at(REL), 'file');
  } catch {
    fileLinks = false; // Windows wants extra rights for these
  }

  const results = {};
  const made = await ask('POST', '/api/blueprints/export', { serverId: SID, includeWorld: true });
  assert.equal(made.status, 201, made.text);
  // Stand-ins for the daemon: the clone's files are what counts here.
  t.mock.method(images, 'ensureRecentImage', async () => {});
  t.mock.method(containers, 'createContainer', async () => 'container_x');
  const cloned = await blueprints.cloneServer(SID, { includeWorld: true }).catch((err) => ({ err }));
  assert.ok(!cloned.err, String(cloned.err && cloned.err.stack));
  for (const row of db.all('SELECT id, rel_path FROM blueprints'))
    results[`blueprint ${row.id}`] = await unpacked(at(row.rel_path));
  const inClone = fs.readdirSync(at('servers', cloned.server.id), { recursive: true, withFileTypes: true });
  assert.ok(inClone.some((e) => e.name === 'own.mca'));
  results.clone = {
    names: inClone.map((e) => e.name).join('\n'),
    text: inClone
      .filter((e) => e.isFile())
      .map((e) => fs.readFileSync(path.join(e.parentPath, e.name), 'latin1'))
      .join('\n'),
  };

  const backup = await backups.createBackup(SID, { reason: 'manual', actor: 'test' });
  results.backup = await unpacked(at(backup.rel_path));
  // Copying a linked folder takes extra rights on Windows.
  if (!fileLinks) fs.unlinkSync(at('servers', SID, 'world', 'linked'));
  const world = await worlds.extractFromServer(SID, {});
  results.world = await unpacked(at(world.rel_path));
  const save = async (name, url) => {
    const res = await fetch(`${await app.start()}${url}`, { headers: { Cookie: users.admin } });
    assert.equal(res.status, 200, url);
    fs.writeFileSync(at('tmp', name), Buffer.from(await res.arrayBuffer()));
    return unpacked(at('tmp', name));
  };
  results.logs = await save('logs.zip', `/api/servers/${SID}/logs/bundle.zip`);
  results.crashes = await save('crashes.zip', `/api/servers/${SID}/crashes/export.zip`);
  for (const url of [
    'configs',
    'logs/game',
    'logs/game/linked.log',
    'configs/file?path=config/linked.toml',
    'crashes',
  ]) {
    const { text } = await ask('GET', `/api/servers/${SID}/${url}`);
    results[url] = { names: text, text };
  }

  for (const [what, { names, text }] of Object.entries(results)) {
    assert.ok(!text.includes(MARK), `${what}: content`);
    assert.ok(!names.includes(NAME), `${what}: name`);
  }
  for (const what of ['backup', 'world', 'logs', 'crashes']) assert.match(results[what].names, /own/, what);
  if (process.platform !== 'win32') assert.ok(fileLinks);
  intact();
});

test('the rule itself: what is a panel path and what only looks like one', () => {
  for (const p of ['panel.db', '.secret-key', '.x/y', 'backups/_panel', 'Backups/_PANEL./a', 'backups/_panel/a/b'])
    assert.equal(isPanelPath(p), true, p);
  for (const p of ['', 'backups', 'backups/_panels', 'backups/srv/_panel', 'servers/a/panel.db', 'servers/a/.env'])
    assert.equal(isPanelPath(p), false, p);
  assert.equal(holdsPanelFiles('backups'), true);
  assert.equal(holdsPanelFiles('backup'), false);
  assert.equal(holdsPanelFiles('servers'), false);
});

test('only an admin sees the list and can make a snapshot', async () => {
  for (const role of ['operator', 'viewer']) {
    const page = await app.req('GET', '/backups', { cookie: users[role] });
    assert.equal(page.status, 200);
    assert.ok(!page.text.includes('Panel Snapshots'), role);
    assert.equal((await app.req('POST', '/api/backups/panel-snapshots', { cookie: users[role] })).status, 403);
  }
  intact();
  const made = await app.req('POST', '/api/backups/panel-snapshots', { cookie: users.admin });
  assert.equal(made.status, 201);
  assert.equal(made.json.snapshot.kind, 'manual');
  const page = await app.req('GET', '/backups', { cookie: users.admin });
  assert.ok(page.text.includes('Panel Snapshots') && page.text.includes(made.json.snapshot.file));
  const read = await app.req('GET', `/api/files/download?path=backups/_panel/${made.json.snapshot.file}`, {
    cookie: users.admin,
  });
  assert.equal(read.status, 403);
});

test('a database set aside at the top of the data folder is treated like the live one', async (t) => {
  const names = ['panel-new.db', 'panel-new.db-wal', 'panel.db.bak', 'Panel-old.DB'];
  for (const n of names) fs.writeFileSync(at(n), MARK);
  t.after(() => names.forEach((n) => fs.rmSync(at(n), { force: true })));
  const listed = await app.req('GET', '/api/files/list?path=', { cookie: users.admin });
  assert.ok(!/panel-new|panel\.db|panel-old/i.test(listed.text), listed.text);
  for (const n of names) {
    const got = await app.req('GET', `/api/files/download?path=${encodeURIComponent(n)}`, { cookie: users.admin });
    assert.equal(got.status, 403, n);
    const zip = await app.req('POST', '/api/files/selection/zip', { cookie: users.admin, body: { paths: [n] } });
    assert.deepEqual([zip.json.done, zip.json.token], [0, null], n);
  }
  // Only at the top: a server may have a file of that name.
  assert.equal(isPanelPath(`servers/${SID}/panel-new.db`), false);
});
