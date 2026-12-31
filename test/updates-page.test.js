'use strict';

// The Updates page: ignored updates come after the others whatever the order,
// and the buttons are there only for people the panel would let use them.

const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app');
const db = require('../src/db');
const checker = require('../src/updates/checker');

let admin;
let viewer;
const real = checker.listOutdated;

test.before(async () => {
  await app.start();
  admin = await app.adminCookie();
  await require('../src/services/auth').createUser(
    { username: 'updviewer', password: 'viewerpass123', role: 'viewer' },
    { actor: 'test' }
  );
  const r = await app.req('POST', '/login', { body: { username: 'updviewer', password: 'viewerpass123' } });
  viewer = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status)
     VALUES ('srv_upage', 'Update Page', 'PAPER', 25741, 26741, 'x', 1024, 1536, 'stopped')`
  );
  const row = { serverId: 'srv_upage', server: 'Update Page', current: '1.2.0', latest: '1.10.0' };
  checker.listOutdated = () => [
    { ...row, kind: 'Plugin', subjectType: 'content', subject: 'Skipped One', contentId: 'c1', ignored: true },
    { ...row, kind: 'Plugin', subjectType: 'content', subject: 'Offered One', contentId: 'c2' },
    { ...row, kind: 'Docker Image', subjectType: 'image', subject: 'The image', imageUpgrade: true },
  ];
});

test.after(async () => {
  checker.listOutdated = real;
  await app.stop();
});

const rows = async (cookie) =>
  (await app.req('GET', '/updates', { cookie })).text.split('<tr data-update-row').slice(1);

test('an ignored update keeps to the end, can be found, and is not offered', async () => {
  const [ignored, offered] = await rows(admin);
  assert.match(ignored, /data-rank="1"/);
  assert.match(ignored, /data-values="Plugin\|Ignored"/);
  assert.match(ignored, /data-update-unignore/);
  assert.doesNotMatch(ignored, /data-update-upgrade/);
  assert.match(offered, /data-rank="0"/);
  assert.match(offered, /data-update-ignore[\s\S]*data-update-upgrade/);
});

test('a button that is only an icon on a laptop has its name, and a version its whole text', async () => {
  const list = checker.listOutdated;
  checker.listOutdated = () => [
    {
      ...list()[1],
      latest: '21.8.10+fabric-1.21.8',
      changelog: 'https://example.com/changes',
    },
    { ...list()[0], latest: '21.8.10+fabric-1.21.8' },
  ];
  try {
    const [offered, ignored] = await rows(admin);
    const buttons = (html) => html.split('</tr>')[0].match(/<(?:a|button) class="btn[^>]*>/g);
    assert.equal(buttons(offered).length, 3);
    for (const b of [...buttons(offered), ...buttons(ignored)]) assert.match(b, /aria-label="[^"]*One/);
    for (const row of [offered, ignored]) {
      assert.match(row, /title="21\.8\.10\+fabric-1\.21\.8">\s*21\.8\.10\+<wbr>fabric-<wbr>1\.21\.8/);
    }
  } finally {
    checker.listOutdated = list;
  }
});

test('a viewer reads the list without its buttons', async () => {
  const seen = await rows(viewer);
  assert.equal(seen.length, 3);
  assert.doesNotMatch(seen.join(''), /data-update-(ignore|unignore|upgrade)/);
  assert.doesNotMatch((await app.req('GET', '/updates', { cookie: viewer })).text, /id="updates-check-all"/);
});

test('mods and server software ask for different permissions', async () => {
  const permissions = require('../src/services/permissions');
  const can = permissions.can;
  permissions.can = (user, id, cap) => (cap === 'settings' ? false : can(user, id, cap));
  try {
    const [, plugin, image] = await rows(admin);
    assert.match(plugin, /data-update-upgrade/);
    assert.doesNotMatch(image, /data-update-upgrade/);
    assert.match(image, /data-update-ignore/);
  } finally {
    permissions.can = can;
  }
});

test('checking for updates asks for the content permission on some server, and names no hidden one', async () => {
  const { id } = await require('../src/services/auth').createUser(
    { username: 'updoperator', password: 'operatorpass123', role: 'operator' },
    { actor: 'test' }
  );
  const r = await app.req('POST', '/login', { body: { username: 'updoperator', password: 'operatorpass123' } });
  const operator = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  const other = app.seedServer('srv_uphidden');
  db.run("UPDATE servers SET display_name = 'Update Page' WHERE id = ?", other); // two servers may have one name
  const grant = (server, perms) =>
    app.req('PUT', `/api/permissions/${id}/${server}`, { cookie: admin, body: { perms } });
  const check = (cookie) => app.req('POST', '/api/updates/check', { cookie, body: {} });
  const button = async (cookie) => /id="updates-check-all"/.test((await app.req('GET', '/updates', { cookie })).text);

  const realCheck = checker.checkAll;
  let runs = 0;
  checker.checkAll = /** @type {any} */ (
    async () => {
      runs++;
      return [{ serverId: 'srv_upage' }, { serverId: other }];
    }
  );
  try {
    await grant('srv_upage', ['view']);
    await grant(other, []);
    assert.equal((await check(viewer)).status, 403);
    const refused = await check(operator);
    assert.equal(refused.status, 403);
    assert.match(refused.json.error, /content permission on any server/);
    assert.equal(await button(operator), false);
    assert.equal(runs, 0, 'nothing was looked up for them');

    await grant('srv_upage', ['view', 'content']);
    const started = await check(operator);
    assert.equal(started.status, 202);
    assert.equal(await button(operator), true);
    const { result } = require('../src/services/tasks').getTask(started.json.taskId); // done: the stub answers at once
    assert.deepEqual(result.findings, [{ serverId: 'srv_upage' }]);
  } finally {
    checker.checkAll = realCheck;
  }
});

test('only what can be updated together has a box, and only for whoever may update it', async () => {
  const [ignored, offered, image] = await rows(admin);
  assert.doesNotMatch(ignored, /data-update-select/);
  assert.match(offered, /data-update-select/);
  assert.doesNotMatch(image, /data-update-select/);
  const seen = (await app.req('GET', '/updates', { cookie: viewer })).text;
  assert.doesNotMatch(seen, /data-update-select|id="updates-selection"/);
});

test('Update Selected goes through its servers one by one and restarts each once', async (t) => {
  const mods = require('../src/services/mods');
  const servers = require('../src/services/servers');
  const tasks = require('../src/services/tasks');
  const ids = ['srv_bulk1', 'srv_bulk2', 'srv_bulk3'];
  for (const id of ids) app.seedServer(id);
  db.run("UPDATE servers SET status = 'running' WHERE id IN ('srv_bulk1', 'srv_bulk3')");
  const did = [];
  const kept = {
    listContent: mods.listContent,
    applyOverlayUpdate: mods.applyOverlayUpdate,
    restartServer: servers.restartServer,
  };
  t.after(() => {
    servers.restartServer = kept.restartServer;
    Object.assign(mods, { listContent: kept.listContent, applyOverlayUpdate: kept.applyOverlayUpdate });
  });
  const waiting = { source: 'overlay', updateAvailable: '2', kind: 'mod' };
  mods.listContent = /** @type {any} */ (
    async (id) => ['a', 'b', 'c'].map((x) => ({ ...waiting, id: `${id}-${x}`, name: x, file: `${x}.jar` }))
  );
  mods.applyOverlayUpdate = /** @type {any} */ (
    async (id, { contentId }) => {
      did.push(contentId);
      if (contentId === 'srv_bulk1-b') throw new Error('no build');
      return { name: contentId.at(-1), version: '2' };
    }
  );
  servers.restartServer = /** @type {any} */ (
    async (id) => {
      did.push(`restart ${id}`);
      if (id === 'srv_bulk3') throw new Error('Docker is away.');
    }
  );
  const wanted = (id, ...names) => ({ serverId: id, contentIds: names.map((x) => `${id}-${x}`) });
  const body = { servers: [wanted(ids[0], 'a', 'b'), wanted(ids[1], 'c'), wanted(ids[2], 'a')] };
  const apply = (cookie, b = body) => app.req('POST', '/api/updates/apply', { cookie, body: b });

  // One server they may not change is enough for a no, before anything happened.
  const auth = require('../src/services/auth');
  const login = { username: 'updbulk', password: 'operatorpass123' };
  const { id: userId } = await auth.createUser({ ...login, role: 'operator' }, { actor: 'test' });
  const op = (await app.req('POST', '/login', { body: login })).setCookie.map((c) => c.split(';')[0]).join('; ');
  const grant = (perms) => app.req('PUT', `/api/permissions/${userId}/srv_bulk2`, { cookie: admin, body: { perms } });
  await grant(['view']);
  assert.equal((await apply(op)).status, 403);
  await grant([]);
  assert.equal((await apply(op)).status, 404);
  assert.equal((await apply(viewer)).status, 403);
  assert.equal((await apply(admin, { servers: [] })).status, 400);
  assert.deepEqual(did, []);

  const { taskId } = (await apply(admin)).json;
  for (let i = 0; i < 200 && tasks.getTask(taskId).state === 'running'; i += 1)
    await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(did, [
    'srv_bulk1-a',
    'srv_bulk1-b',
    'restart srv_bulk1',
    'srv_bulk2-c', // it was stopped, so it stays so
    'srv_bulk3-a',
    'restart srv_bulk3',
  ]);
  const parts = tasks.listTasks().filter((one) => one.title.startsWith('Updating mods on') && one.serverId);
  assert.deepEqual(
    parts.map((one) => one.part),
    [true, true, true],
    'the tray says once how it went'
  );
  const { results } = tasks.getTask(taskId).result;
  assert.deepEqual(
    results.map((r) => [r.updated.length, r.failed.map((f) => f.name).join(), r.restarted, r.restartError]),
    [
      [1, 'b', true, null],
      [1, '', false, null],
      [1, '', false, 'Docker is away.'],
    ]
  );
  // A viewer who was given the content permission on one server: that one, and no list with another in it.
  const { id: viewerId } = db.get("SELECT id FROM users WHERE username = 'updviewer'");
  const allow = (server, perms) =>
    app.req('PUT', `/api/permissions/${viewerId}/${server}`, { cookie: admin, body: { perms } });
  await allow('srv_bulk2', ['view', 'content']);
  await allow('srv_bulk3', []);
  did.length = 0;
  assert.equal((await apply(viewer, { servers: [wanted(ids[1], 'c'), wanted(ids[0], 'a')] })).status, 403);
  assert.equal((await apply(viewer, { servers: [wanted(ids[1], 'c'), wanted(ids[2], 'a')] })).status, 404);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(did, [], 'nothing was started');
  const theirs = await apply(viewer, { servers: [wanted(ids[1], 'c')] });
  assert.equal(theirs.status, 202);
  assert.equal((await app.req('GET', `/api/tasks/${theirs.json.taskId}`, { cookie: viewer })).status, 200);
  for (let i = 0; i < 200 && tasks.getTask(theirs.json.taskId).state === 'running'; i += 1)
    await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(did, ['srv_bulk2-c']);
  // It names srv_bulk2, which the operator can't see: not theirs to read.
  assert.equal((await app.req('GET', `/api/tasks/${taskId}`, { cookie: op })).status, 404);
  assert.equal((await app.req('GET', '/api/tasks', { cookie: op })).text.includes(taskId), false);
  assert.equal((await app.req('GET', `/api/tasks/${taskId}`, { cookie: admin })).status, 200);
});
