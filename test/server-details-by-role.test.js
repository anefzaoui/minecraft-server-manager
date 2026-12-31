'use strict';

// What of a server reaches whom. Some settings are an admin's to read and to change
// (permissions.ADMIN_SETTINGS), and an archive with a server's files needs the Files permission.

const app = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const db = require('../src/db');
const auth = require('../src/services/auth');
const permissions = require('../src/services/permissions');
const players = require('../src/services/players');
const servers = require('../src/services/servers');
const tasks = require('../src/services/tasks');
const { dataPath } = require('../src/storage/pathGuard');

const ID = 'srv_roles';
const TABS =
  'overview console chat commands automations players mods map files configs worlds backups history crashes metrics analytics settings discord status-page invites'.split(
    ' '
  );
const api = (path = '') => `/api/servers/${ID}${path}`;
const cookies = {};
/** Every admin setting holds this word, so an answer that has it says too much. */
const SECRET = 'forAdminsOnly';
const now = () => servers.getServer(ID);
const adminValues = () => [now().notes, now().containerName, now().networkName, now().extraBinds[0].hostPath];

async function as(role, method, url, body) {
  const html = method === 'GET' && !url.startsWith('/api/');
  const r = await app.req(method, url, {
    cookie: cookies[role],
    body,
    ...(html ? { headers: { Accept: 'text/html' } } : {}),
  });
  return { ...r, tells: r.text.includes(SECRET) };
}

test.before(async () => {
  // The Invites tab asks the internet for this computer's address: nobody answers here.
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (!String(url).startsWith('http://127.0.0.1:')) throw new Error('No network in tests.');
    return real(url, opts);
  };
  await app.start();
  cookies.admin = await app.adminCookie();
  for (const role of ['operator', 'viewer']) {
    await auth.createUser({ username: role, password: 'somepassword123', role }, { actor: 'test' });
    const r = await app.req('POST', '/login', { body: { username: role, password: 'somepassword123' } });
    cookies[role] = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  }
  app.seedServer(ID);
  fs.mkdirSync(dataPath('servers', ID), { recursive: true });
  fs.writeFileSync(dataPath('servers', ID, 'server.properties'), 'motd=hi\n');
  for (const n of [1, 2]) {
    servers.updateServer(
      ID,
      {
        description: `Version ${n}`,
        notes: `${SECRET} note ${n}`,
        containerName: `${SECRET}-name-${n}`,
        networkName: `${SECRET}-net-${n}`,
        extraBinds: [{ hostPath: `/${SECRET}/${n}`, containerPath: '/x', mode: 'ro' }],
      },
      { actor: 'admin' }
    );
  }
});
test.after(() => app.stop());

for (const role of ['viewer', 'operator']) {
  test(`no page of a server tells ${role === 'operator' ? 'an' : 'a'} ${role} an admin setting`, async () => {
    for (const url of [...TABS.map((t) => `/servers/${ID}/${t}`), '/', '/servers', '/activity']) {
      const r = await as(role, 'GET', url);
      assert.equal(r.status, 200, url);
      assert.equal(r.tells, false, url);
    }
    const history = await as(role, 'GET', `/servers/${ID}/history`);
    assert.match(history.text, /Version 1/, 'the other changes are still there');
  });
}

test('an admin reads them where they are set, and in the history', async () => {
  const page = await as('admin', 'GET', `/servers/${ID}/settings`);
  assert.match(page.text, new RegExp(`${SECRET} note 2`));
  assert.match((await as('admin', 'GET', `/servers/${ID}/history`)).text, new RegExp(`${SECRET} note 1`));
  assert.match((await as('admin', 'GET', api('/events/export'))).text, new RegExp(`${SECRET} note 1`));
});

test('the answers to an operator leave them out', async () => {
  for (const [method, url, body] of [
    ['GET', api('/events/export')],
    ['GET', '/api/events/export'],
    ['PATCH', api(), { description: 'Mine' }],
    ['POST', api('/changes-preview'), { description: 'Other' }],
  ]) {
    const r = await as('operator', method, url, body);
    assert.equal(r.status, 200, url);
    assert.equal(r.tells, false, url);
  }
  const r = await as('admin', 'PATCH', api(), { description: 'Again' });
  assert.equal(r.json.server.containerName, now().containerName);
});

test('only an admin changes them, and a save by others leaves them as they are', async () => {
  const before = adminValues();
  for (const role of ['viewer', 'operator']) {
    for (const notes of ['', 'mine']) {
      for (const [method, url] of [
        ['PATCH', api()],
        ['POST', api('/changes-preview')],
      ]) {
        const r = await as(role, method, url, { notes, description: 'Not saved' });
        assert.equal(r.status, 403, `${role} ${method}`);
        assert.equal(r.tells, false);
      }
    }
  }
  assert.notEqual(now().description, 'Not saved');
  assert.equal((await as('operator', 'PATCH', api(), { description: 'By the operator' })).status, 200);
  assert.deepEqual(adminValues(), before);

  assert.equal((await as('admin', 'PATCH', api(), { notes: `${SECRET} note 3` })).status, 200);
  assert.equal(now().notes, `${SECRET} note 3`);
});

test('only those who may edit the webhook see which one is stored', async () => {
  require('../src/integrations/discord').setConfig(ID, {
    enabled: true,
    webhookUrl: 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz',
    events: {},
  });
  for (const [role, sees] of [
    ['viewer', false],
    ['operator', true],
  ]) {
    for (const url of [`/servers/${ID}/discord`, api('/integrations')]) {
      const r = await as(role, 'GET', url);
      assert.equal(r.status, 200);
      assert.equal(r.text.includes('123456789012345678'), sees, `${role} ${url}`);
      assert.ok(!r.text.includes('abcdefghijklm'));
    }
  }
});

test('a blueprint has no admin setting, and its files take the Files permission', async () => {
  const made = await as('admin', 'POST', '/api/blueprints/export', { serverId: ID });
  assert.equal(made.status, 201);
  const { id } = made.json.blueprint;
  const download = `/api/blueprints/${id}/download`;
  const row = db.get('SELECT manifest_json FROM blueprints WHERE id = ?', id);
  assert.equal(row.manifest_json.includes(SECRET), false);
  const old = JSON.stringify({ ...JSON.parse(row.manifest_json), notes: `${SECRET} note 0` });
  db.run('UPDATE blueprints SET manifest_json = ? WHERE id = ?', old, id);

  assert.equal((await as('operator', 'GET', download)).status, 403);
  assert.equal((await as('admin', 'GET', download)).status, 200);

  for (const role of ['viewer', 'operator']) {
    for (const url of ['/blueprints', '/api/blueprints', '/servers/new']) {
      const r = await as(role, 'GET', url);
      assert.equal(r.tells, false, `${role} ${url}`);
    }
  }
  db.run('UPDATE blueprints SET manifest_json = ? WHERE id = ?', row.manifest_json, id);
  assert.equal((await as('operator', 'GET', download)).status, 200);
  assert.equal((await as('viewer', 'GET', download)).status, 403);
  assert.ok(!(await as('viewer', 'GET', '/blueprints')).text.includes(download));
  const viewer = db.get("SELECT id FROM users WHERE username = 'viewer'");
  permissions.setGrant(viewer.id, ID, ['view', 'files'], { actor: 'admin' });
  assert.equal((await as('viewer', 'GET', download)).status, 200);
  assert.ok((await as('viewer', 'GET', '/blueprints')).text.includes(download));
});

test('the task that deletes a server names it only to those who may see it', async () => {
  app.seedServer('srv_hidden');
  db.run(
    "UPDATE servers SET display_name = 'Hidden One', port_game = 25600, port_rcon = 26600 WHERE id = 'srv_hidden'"
  );
  const operator = db.get("SELECT id FROM users WHERE username = 'operator'");
  permissions.setGrant(operator.id, 'srv_hidden', [], { actor: 'admin' });
  const real = servers.deleteServer;
  servers.deleteServer = async () => ({ freedBytes: 0 });
  try {
    assert.equal((await as('admin', 'DELETE', '/api/servers/srv_hidden')).status, 200);
  } finally {
    servers.deleteServer = real;
  }
  assert.ok(tasks.listTasks().some((t) => t.title.includes('Hidden One')));
  assert.ok((await as('admin', 'GET', '/api/tasks')).text.includes('Hidden One'));
  assert.ok(!(await as('operator', 'GET', '/api/tasks')).text.includes('Hidden One'));
});

test('banned addresses are for those who manage the players there', async () => {
  const IP = '203.0.113.7';
  await players.banIp(ID, IP, 'Testing.', { actor: 'admin' });
  await players.pardonIp(ID, '203.0.113.8', { actor: 'admin' });
  fs.writeFileSync(
    dataPath('servers', ID, 'banned-players.json'),
    JSON.stringify([
      { uuid: '00000000-0000-4000-8000-000000000001', name: 'Alex', reason: 'Griefing', expires: 'forever' },
    ])
  );
  db.run(
    "INSERT INTO player_events (server_id, ts, type, player, target, message, raw) VALUES (?, ?, 'join', 'Alex', ?, '', '')",
    ID,
    new Date().toISOString(),
    IP
  );
  const viewer = db.get("SELECT id FROM users WHERE username = 'viewer'");
  const operator = db.get("SELECT id FROM users WHERE username = 'operator'");
  permissions.setGrant(viewer.id, ID, ['view', 'files'], { actor: 'admin' });
  const pages = [
    api('/analytics/timeline'),
    `/servers/${ID}/players`,
    api('/players'),
    `/servers/${ID}/history`,
    `/servers/${ID}`,
    '/',
    '/activity',
  ];
  const seenBy = async (role, urls) => {
    const seen = [];
    for (const url of urls) {
      const r = await as(role, 'GET', url);
      assert.equal(r.status, 200, `${role} ${url}`);
      if (r.text.includes('203.0.113.')) seen.push(url);
    }
    return seen;
  };
  assert.deepEqual(await seenBy('viewer', [...pages, api('/events/export'), api('/events/export?format=csv')]), []);
  const list = await as('viewer', 'GET', api('/players'));
  assert.equal(list.json.players.find((p) => p.name === 'Alex').banned, true, 'who is banned stays visible');
  assert.ok(!(await as('viewer', 'GET', `/servers/${ID}/players`)).text.includes('Banned IPs'));
  const joins = (await as('viewer', 'GET', api('/analytics/timeline?type=join'))).json.events;
  assert.deepEqual([joins[0].player, joins[0].target], ['Alex', '']);

  // It goes by the permission, not by the role.
  const own = pages.slice(0, 4);
  assert.deepEqual(await seenBy('operator', own), own);
  assert.deepEqual(await seenBy('admin', own), own);
  permissions.setGrant(viewer.id, ID, ['view', 'players'], { actor: 'admin' });
  permissions.setGrant(operator.id, ID, ['view', 'console', 'files'], { actor: 'admin' });
  assert.deepEqual(await seenBy('viewer', own), own);
  assert.deepEqual(await seenBy('operator', [...pages, api('/events/export'), '/api/events/export']), []);
});

test('the log kept with a history entry goes to whoever may read the entry', async () => {
  const rel = 'logs/test-excerpt.log';
  fs.mkdirSync(dataPath('logs'), { recursive: true });
  fs.writeFileSync(dataPath(rel), 'the kept log');
  const viewer = db.get("SELECT id FROM users WHERE username = 'viewer'");
  permissions.setGrant(viewer.id, ID, ['view'], { actor: 'admin' });
  const read = async (role, type) => {
    db.run(
      "INSERT INTO events (server_id, actor, type, summary, details_json, log_excerpt_path) VALUES (?, 'system', ?, 'Test.', '{}', ?)",
      ID,
      type,
      rel
    );
    const { id } = db.get('SELECT MAX(id) AS id FROM events');
    return (await as(role, 'GET', `/api/events/${id}/excerpt`)).status;
  };
  assert.equal(await read('viewer', 'crashed'), 200);
  assert.equal(await read('viewer', 'permissions-changed'), 404);
  assert.equal(await read('viewer', 'player-ban-ip'), 404);
  assert.equal(await read('admin', 'permissions-changed'), 200);
  assert.equal(await read('admin', 'player-ban-ip'), 200);
  permissions.setGrant(viewer.id, ID, [], { actor: 'admin' });
  assert.equal(await read('viewer', 'crashed'), 404);
});
