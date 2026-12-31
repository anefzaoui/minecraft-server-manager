'use strict';

// One automation for several servers: each server keeps its own switch, limits and
// results, nobody reaches further than their permissions on each server go, and a
// server someone can't see shows up in no name, no number and no answer.

const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app');
const db = require('../src/db');
const containers = require('../src/docker/containers');
/** @type {string[]} the servers a console command reached */
const reached = [];
let answer = '';
containers.inspectStatus = /** @type {any} */ (async () => ({ exists: true, status: 'running' }));
containers.execCaptureChecked = /** @type {any} */ (
  async (id, args) => {
    if (args[2] !== 'list') reached.push(id);
    return { stdout: args[2] === 'list' ? '' : answer, exitCode: 0 };
  }
);
const auth = require('../src/services/auth');
const permissions = require('../src/services/permissions');
const automations = require('../src/automations');
const engine = require('../src/automations/engine');

const GIVE = { event: 'player-join', action: 'command', command: 'give {player} zebra' };
const SAY = { event: 'player-join', action: 'say', text: 'Hi {player}' };
const cookies = {};
/** @type {Record<string, any>} */
const users = {};
let A, B, C;
let n = 0;

const api = (who, method, path, body) =>
  app.req(method, `/api/automations${path}`, { cookie: cookies[who], ...(body ? { body } : {}) });
const some = (...serverIds) => ({ scope: 'servers', serverIds });
const ALL = { scope: 'all', serverIds: [] };
const grant = (who, server, perms) => permissions.setGrant(users[who].id, server, perms, { actor: 'test' });
const make = (spec, target, who = 'admin') => automations.create(target, spec, users[who]).id;
const join = (server, player) => engine.playerMoved(server, 'join', player, new Date().toISOString());
const seen = (who, id) => automations.listAll(users[who]).find((a) => a.id === id);
const history = (server, type = 'automation-config') =>
  db.all('SELECT summary FROM events WHERE server_id = ? AND type = ? ORDER BY id', server, type).map((e) => e.summary);
const newServer = (name) => {
  const id = app.seedServer(`srv_share${n++}`);
  db.run('UPDATE servers SET display_name = ? WHERE id = ?', name, id);
  return id;
};

test.before(async () => {
  await app.start();
  engine.configure({ joinDelayMs: 0, joinRetryMs: [], discordRetryMs: [] });
  cookies.admin = await app.adminCookie();
  users.admin = db.get("SELECT * FROM users WHERE role = 'admin'");
  for (const [name, role] of [
    ['viewer', 'viewer'],
    ['partly', 'viewer'],
    ['operator', 'operator'],
  ]) {
    users[name] = await auth.createUser({ username: name, password: `${name}password1`, role }, { actor: 'test' });
    const r = await app.req('POST', '/login', { body: { username: name, password: `${name}password1` } });
    cookies[name] = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  }
});
test.after(() => app.stop());

// A: partly may use its console. B: partly can look. C: partly doesn't know it exists.
test.beforeEach(() => {
  db.run('DELETE FROM automations');
  db.run('DELETE FROM user_server_permissions');
  db.run("UPDATE servers SET deleted_at = datetime('now')");
  engine.reset();
  reached.length = 0;
  answer = '';
  [A, B, C] = [newServer('Alpha'), newServer('Beta'), newServer('Hiddenia')];
  grant('partly', A, ['console']);
  grant('partly', C, []);
});

test('it is set up only for servers where one may do it, and a hidden one reads as missing', async () => {
  const tryIt = async (who, spec, target) => {
    const r = await api(who, 'POST', '', { ...spec, ...target });
    return [r.status, r.json.error];
  };
  assert.deepEqual((await tryIt('partly', GIVE, some(A)))[0], 201);
  assert.deepEqual(await tryIt('partly', GIVE, some(A, B)), [
    403,
    'To run a console command from an automation, you need the Console permission on Beta.',
  ]);
  assert.deepEqual(await tryIt('partly', GIVE, some(A, C)), [404, 'Server not found.']);
  assert.deepEqual(await tryIt('partly', GIVE, some(A, 'srv_nowhere')), [404, 'Server not found.']);
  assert.deepEqual(await tryIt('partly', GIVE, ALL), [
    403,
    'Only an admin can have an automation for every server. Pick the servers.',
  ]);
  assert.equal((await tryIt('viewer', GIVE, some(A)))[0], 403);
  assert.equal((await tryIt('viewer', GIVE, ALL))[0], 403);
  assert.deepEqual(await tryIt('admin', GIVE, some()), [400, 'Pick at least one server.']);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM automations').n, 1, 'a refused one leaves nothing behind');
});

test('rights on one server switch it there, and change nothing of what runs on the others', async () => {
  const id = make(GIVE, some(A, B, C));
  const before = db.get('SELECT * FROM automations WHERE id = ?', id);
  const others = () => db.all('SELECT * FROM automation_servers WHERE server_id IN (?, ?) ORDER BY server_id', B, C);
  const othersBefore = others();
  for (const [method, path, body] of [
    ['PUT', `/${id}`, { ...SAY, ...some(A) }],
    ['PUT', `/${id}`, { ...SAY, ...ALL }],
    ['DELETE', `/${id}`],
    ['POST', `/${id}/toggle`, { enabled: false, serverId: B }],
    ['POST', `/${id}/test`, { serverId: B, player: 'Steve' }],
  ]) {
    const r = await api('partly', method, path, body);
    assert.equal(r.status, 403, `${method} ${path} ${r.text}`);
    assert.doesNotMatch(r.text, /Hiddenia|\b[23]\b/);
  }
  for (const path of ['toggle', 'test']) {
    const r = await api('partly', 'POST', `/${id}/${path}`, { enabled: false, serverId: C, player: 'Steve' });
    assert.deepEqual([r.status, r.json.error], [404, 'Server not found.']);
  }
  // The routes of one server are no way around it.
  const own = (method, path, body) =>
    app.req(method, `/api/servers/${A}/automations/${id}${path}`, { cookie: cookies.partly, body });
  assert.equal((await own('PUT', '', SAY)).status, 409);
  assert.equal((await own('DELETE', '')).status, 409);
  assert.deepEqual(reached, []);

  assert.equal((await api('partly', 'POST', `/${id}/toggle`, { enabled: false })).status, 200);
  assert.equal(automations.get(A, id).enabled, false, 'without a server: everywhere they may');
  assert.equal((await api('partly', 'POST', `/${id}/toggle`, { enabled: true, serverId: A })).status, 200);
  assert.equal(automations.get(A, id).ownerId, users.partly.id, 'who turns it on takes it over, there');
  assert.deepEqual(others(), othersBefore);
  assert.deepEqual(db.get('SELECT * FROM automations WHERE id = ?', id), before);
});

test('a hidden server is in no name, number or answer; a command and its answer need the console', async () => {
  const id = make(GIVE, some(A, B, C));
  const only = make(SAY, some(C));
  const all = make(SAY, ALL);
  db.run(
    "UPDATE automation_servers SET last_run_at = 5, last_note = 'It ran.', last_answer = 'secret of ' || server_id"
  );
  for (const url of ['/api/automations', '/schedules/automations']) {
    const { text } = await app.req('GET', url, { cookie: cookies.partly });
    assert.doesNotMatch(text, /Hiddenia/, url);
    assert.ok(!text.includes(C) && !text.includes(only), url);
    assert.ok(text.includes('zebra') && text.includes(`secret of ${A}`), url);
    assert.ok(!text.includes(`secret of ${B}`), url);
    const viewer = (await app.req('GET', url, { cookie: cookies.viewer })).text;
    assert.ok(!viewer.includes('zebra') && !viewer.includes('secret of'), url);
  }
  assert.equal(seen('partly', id).covers, 'Alpha and Beta');
  assert.equal(seen('partly', id).servers.length, 2);
  assert.equal(seen('partly', all).covers, 'All Servers');
  assert.equal(seen('admin', id).covers, 'Alpha and 2 more');
  assert.equal((await api('partly', 'DELETE', `/${only}`)).status, 404, 'as if it did not exist');

  // Whoever only looks at Alpha isn't told that it is shared with one they can't see.
  grant('viewer', B, []);
  grant('viewer', C, []);
  const tab = automations.listFor(A, users.viewer).find((a) => a.id === id);
  assert.deepEqual([tab?.shared, seen('viewer', id).covers], [false, 'Alpha']);
  assert.doesNotMatch((await app.req('GET', `/servers/${A}/automations`, { cookie: cookies.partly })).text, /Hiddenia/);
});

test('an edit takes the permissions on every server, then it acts for whoever made it', () => {
  const id = make(GIVE, some(A, B), 'operator');
  automations.change(id, SAY, users.admin, some(B, C));
  assert.deepEqual([automations.get(B, id).ownerId, automations.get(C, id).ownerId], [users.admin.id, users.admin.id]);
  assert.throws(() => automations.get(A, id), { status: 404 });
  assert.match(history(A).at(-1), /^Automation deleted: /);
  assert.match(history(C).at(-1), /^Automation added: /);
  assert.match(history(B).at(-1), /^Automation changed: /);
});

test('losing the permission on one server turns off that part only, and says why', async () => {
  const id = make(GIVE, some(A, B), 'operator');
  grant('operator', A, ['view']);
  assert.deepEqual(
    seen('admin', id).servers.map((s) => s.enabled),
    [false, true]
  );
  await join(A, 'Steve');
  await join(B, 'Steve');
  assert.deepEqual(reached, [B]);
  assert.match(automations.get(A, id).offReason, /may no longer do that on this server/);
  assert.deepEqual([automations.get(B, id).enabled, automations.get(B, id).offReason], [true, null]);
});

test('limits, rest and results are counted per server', async () => {
  const id = make(GIVE, some(A, B));
  answer = 'Gave it';
  for (let i = 0; i <= engine.BURST; i += 1) await join(A, `Player${i}`);
  const [a, b] = [automations.get(A, id), automations.get(B, id)];
  assert.ok(engine.pausedUntil(a.key));
  assert.equal(engine.pausedUntil(b.key), null);
  assert.equal(b.lastRunAt, null);
  await join(B, 'Player1');
  assert.deepEqual([automations.get(B, id).runs, automations.get(B, id).lastAnswer], [1, 'Gave it']);
  assert.equal(automations.get(A, id).runs, engine.BURST);
});

test("one for every server is an admin's: nobody else sets it up, changes it, deletes it or takes it over", async () => {
  const id = make(GIVE, ALL);
  const others = () => [db.get('SELECT * FROM automations WHERE id = ?', id), automations.get(B, id)];
  const before = others();
  // Even when they hold the permissions on every server there is.
  assert.equal((await api('operator', 'POST', '', { ...GIVE, ...ALL })).status, 403);
  for (const [method, body] of [['PUT', { ...SAY, ...ALL }], ['PUT', { ...SAY, ...some(A) }], ['DELETE']]) {
    const r = await api('operator', method, `/${id}`, body);
    assert.deepEqual(
      [r.status, r.json.error],
      [403, 'Only an admin can change an automation that is for every server.']
    );
  }
  const own = make(GIVE, some(A), 'operator');
  assert.equal((await api('operator', 'PUT', `/${own}`, { ...GIVE, ...ALL })).status, 403);
  // Where they hold the permissions they switch it, and it goes on acting for the admin.
  for (const enabled of [false, true]) {
    assert.equal((await api('partly', 'POST', `/${id}/toggle`, { enabled, serverId: A })).status, 200);
    assert.equal(automations.get(A, id).enabled, enabled);
  }
  assert.equal(automations.get(A, id).ownerId, users.admin.id);
  assert.deepEqual(others(), before);
  assert.equal(seen('operator', id).canEdit, false);
  assert.equal(automations.formData(users.operator).everyServer, false);
});

test('one for every server takes in new ones, says so there, and keeps a switch that was turned off', async () => {
  const id = make(SAY, ALL);
  const D = newServer('Delta');
  await engine.tick();
  assert.deepEqual([automations.get(D, id).enabled, automations.get(D, id).ownerId], [true, users.admin.id]);
  assert.deepEqual(history(D), [
    `Automation added, because it is for every server: when a player joins, say something in chat. It acts for ${users.admin.username}.`,
  ]);
  automations.setEnabled(D, id, false, users.admin);
  await engine.tick();
  assert.equal(automations.get(D, id).enabled, false);
  assert.equal(seen('admin', id).covers, 'All Servers');
});

test('Turn All Off holds for the servers that come later, until it is on everywhere again', async () => {
  const id = make(GIVE, ALL);
  const all = (enabled) => api('admin', 'POST', `/${id}/toggle`, { enabled });
  assert.equal((await all(false)).status, 200);
  const D = newServer('Delta');
  await engine.tick();
  await join(D, 'Steve');
  assert.deepEqual([automations.get(D, id).enabled, reached], [false, []]);
  assert.match(history(D)[0], /It acts for .*, and is turned off\.$/);

  // One server on again says nothing about the next one. All of them, one by one, does.
  automations.setEnabled(A, id, true, users.admin);
  const E = newServer('Echo');
  await engine.tick();
  assert.equal(automations.get(E, id).enabled, false);
  for (const s of [B, C, D, E]) automations.setEnabled(s, id, true, users.admin);
  const F = newServer('Foxtrot');
  await engine.tick();
  assert.equal(automations.get(F, id).enabled, true);
  // Every server switched off by hand counts like Turn All Off.
  for (const s of [A, B, C, D, E, F]) automations.setEnabled(s, id, false, users.admin);
  const G = newServer('Golf');
  await engine.tick();
  assert.equal(automations.get(G, id).enabled, false);
  assert.equal((await all(true)).status, 200);
  assert.equal(seen('admin', id).on, 7);
});

test('Turn All Off by somebody with the permissions on some servers is for those only', async () => {
  const id = make(GIVE, some(A, B));
  assert.equal((await api('partly', 'POST', `/${id}/toggle`, { enabled: false })).status, 200);
  assert.deepEqual([automations.get(A, id).enabled, automations.get(B, id).enabled], [false, true]);
  automations.change(id, GIVE, users.admin, some(A, B, C));
  assert.equal(automations.get(C, id).enabled, true, 'its own switch was not theirs to turn');
});

test('a part held back by its owner does not come back after Turn All Off, an edit or a new owner', async () => {
  const lost = () => {
    const id = make(GIVE, some(A, B), 'operator');
    grant('operator', A, ['view']);
    return id;
  };
  let id = lost();
  assert.equal((await api('admin', 'POST', `/${id}/toggle`, { enabled: false })).status, 200);
  grant('operator', A, null);
  await join(A, 'Steve');
  assert.deepEqual(reached, []);

  id = lost();
  automations.change(id, GIVE, users.admin, some(A, B));
  assert.deepEqual([automations.get(A, id).enabled, automations.get(B, id).enabled], [false, true]);
  assert.match(history(A, 'automation-off')[0], /may no longer do that on this server/);
});

test('a server added by an edit starts off when the automation is off', async () => {
  const id = make(GIVE, some(A));
  automations.setEnabled(A, id, false, users.admin);
  assert.equal(seen('admin', id).startsOn, false, 'the form says so');
  assert.equal((await api('admin', 'PUT', `/${id}`, { ...GIVE, ...some(A, B) })).status, 200);
  assert.equal(automations.get(B, id).enabled, false);
  automations.setEnabled(B, id, true, users.admin);
  automations.change(id, GIVE, users.admin, some(A, B, C));
  assert.deepEqual([automations.get(A, id).enabled, automations.get(C, id).enabled], [false, true]);
});

for (const end of ['demoted', 'deleted']) {
  test(`its admin is ${end}: it goes off everywhere, and the admin who turns it on takes it over`, async () => {
    const boss = await auth.createUser({ username: end, password: 'boss-password1', role: 'admin' }, { actor: 'test' });
    const id = automations.create(ALL, GIVE, boss).id;
    if (end === 'demoted') db.run("UPDATE users SET role = 'operator' WHERE id = ?", boss.id);
    else db.run('DELETE FROM users WHERE id = ?', boss.id);
    // At once, also for what happens before the next look.
    await join(A, 'Steve');
    assert.deepEqual(reached, []);
    assert.deepEqual(
      seen('admin', id).servers.map((s) => s.enabled),
      [false, false, false]
    );
    await engine.tick();
    assert.match(
      automations.get(B, id).offReason,
      /^Off, because .*\. An admin who turns it on again takes it over\.$/
    );
    assert.equal(history(B, 'automation-off').length, 1);
    const D = newServer('Delta');
    await engine.tick();
    assert.equal(history(B, 'automation-off').length, 1, 'said once');
    assert.throws(() => automations.get(D, id), { status: 404 }, 'nobody it could act for there');

    const r = await api('operator', 'POST', `/${id}/toggle`, { enabled: true, serverId: A });
    assert.deepEqual([r.status, automations.get(A, id).enabled], [403, false]);
    assert.equal(seen('operator', id).canSwitch, false);
    assert.equal((await api('admin', 'POST', `/${id}/toggle`, { enabled: true, serverId: A })).status, 200);
    assert.deepEqual([automations.get(A, id).enabled, automations.get(B, id).enabled], [true, false]);
    assert.equal(automations.get(B, id).ownerId, users.admin.id);
    assert.equal((await api('admin', 'POST', `/${id}/toggle`, { enabled: true })).status, 200);
    await engine.tick();
    assert.deepEqual([automations.get(D, id).enabled, automations.get(D, id).ownerId], [true, users.admin.id]);
  });
}

test('taking one over before the panel noticed: the other servers stay off', async () => {
  const boss = await auth.createUser(
    { username: 'boss', password: 'boss-password1', role: 'admin' },
    { actor: 'test' }
  );
  const id = automations.create(ALL, GIVE, boss).id;
  db.run("UPDATE users SET role = 'viewer' WHERE id = ?", boss.id);
  assert.equal((await api('admin', 'POST', `/${id}/toggle`, { enabled: true, serverId: A })).status, 200);
  await join(A, 'Steve');
  await join(B, 'Steve');
  assert.deepEqual(reached, [A]);
});

test("the address of one server switches and tests there, and can't change or delete a shared one", async () => {
  const onlyA = make(GIVE, some(A));
  const own = (method, id, path = '', body) =>
    app.req(method, `/api/servers/${A}/automations/${id}${path}`, { cookie: cookies.admin, body });
  for (const target of [some(A, B), ALL]) {
    const id = make(GIVE, target);
    const parts = () => db.all('SELECT server_id, enabled FROM automation_servers WHERE automation_id = ?', id);
    const before = parts();
    for (const r of [await own('PUT', id, '', SAY), await own('DELETE', id)]) {
      assert.deepEqual(
        [r.status, r.json.error],
        [409, 'This automation is for several servers. Change or delete it on the Schedules page, under Automations.']
      );
    }
    assert.deepEqual([parts(), automations.get(B, id).command], [before, GIVE.command]);
    assert.equal((await own('POST', id, '/toggle', { enabled: false })).status, 200);
    assert.deepEqual([automations.get(A, id).enabled, automations.get(B, id).enabled], [false, true]);
    reached.length = 0;
    assert.equal((await own('POST', id, '/test', { player: 'Steve' })).status, 200);
    assert.deepEqual(reached, [A]);
  }
  assert.equal((await own('PUT', onlyA, '', SAY)).status, 200);
  assert.equal((await own('DELETE', onlyA)).status, 200);
});

test('a hidden server and one that does not exist get the same answers', async () => {
  const id = make(GIVE, some(A, C));
  const only = make(GIVE, some(C));
  const say = async (...args) => {
    const r = await api('partly', ...args);
    return [r.status, r.text];
  };
  for (const path of ['/toggle', '/test']) {
    const body = (serverId) => ({ enabled: false, player: 'Steve', serverId });
    const missing = await say('POST', `/${id}${path}`, body('srv_nowhere'));
    assert.equal(missing[0], 404);
    assert.deepEqual(await say('POST', `/${id}${path}`, body(C)), missing);
    assert.deepEqual(await say('POST', `/${only}${path}`, body(A)), await say('POST', `/auto_no${path}`, body(A)));
  }
  for (const [method, body] of [['PUT', { ...GIVE, ...some(A) }], ['DELETE']]) {
    assert.deepEqual(await say(method, `/${only}`, body), await say(method, '/auto_no', body));
  }
});

test('picked ones and those for every server are counted apart, and neither blocks the other', async () => {
  const { MAX_PER_SERVER, MAX_EVERYWHERE } = automations;
  let last;
  for (let i = 0; i < MAX_PER_SERVER; i += 1) last = make(SAY, some(A), 'partly');
  for (let i = 0; i < MAX_EVERYWHERE; i += 1) make(SAY, ALL);
  for (const [who, target] of [
    ['partly', some(A)],
    ['admin', ALL],
  ]) {
    const r = await api(who, 'POST', '', { ...SAY, ...target });
    assert.equal(r.status, 409, r.text);
  }
  assert.throws(() => automations.change(last, SAY, users.admin, ALL), { status: 409 });
  const every = db.get("SELECT id FROM automations WHERE scope = 'all'").id;
  assert.throws(() => automations.change(every, SAY, users.admin, some(A)), { status: 409 });
  automations.change(every, SAY, users.admin, some(B));
  newServer('Delta');
  await engine.tick();
  assert.equal(automations.list(A).length, MAX_PER_SERVER + MAX_EVERYWHERE - 1);
});

test('joining goes in portions, and every pair gets its turn', () => {
  const { JOINS_AT_ONCE } = automations;
  const count = () => db.get('SELECT COUNT(*) AS n FROM automation_servers').n;
  for (let i = 0; i < JOINS_AT_ONCE; i += 1) {
    db.run(
      "INSERT INTO automations (id, scope, event, action, action_json, owner_id) VALUES (?, 'all', 'player-join', 'say', '{\"text\":\"x\"}', ?)",
      `auto_many${i}`,
      users.admin.id
    );
  }
  for (const done of [1, 2, 3, 3]) {
    automations.coverNewServers();
    assert.equal(count(), done * JOINS_AT_ONCE);
  }
});

test('servers that stop together are backed up two at a time, and a deleted one is dropped', async (t) => {
  const backups = require('../src/services/backups');
  let running = 0;
  let most = 0;
  const made = [];
  const ends = [];
  t.mock.method(backups, 'isScheduledBackupRedundant', async () => false);
  t.mock.method(backups, 'createBackup', async (serverId) => {
    made.push(serverId);
    most = Math.max(most, (running += 1));
    await new Promise((r) => ends.push(r));
    running -= 1;
  });
  const { recordEvent } = require('../src/events');
  const D = newServer('Delta');
  make({ event: 'server-stop', action: 'backup' }, ALL);
  await engine.tick(1000);
  for (const s of [A, B, C, D]) {
    db.run("UPDATE servers SET status = 'stopped' WHERE id = ?", s);
    recordEvent({ serverId: s, type: 'stopped', summary: 'Stopped.' });
  }
  await engine.tick(2000);
  const all = engine.tick(2000 + 20_000);
  const settled = () => new Promise((r) => setImmediate(r));
  for (let i = 0; i < 50; i += 1) await settled();
  assert.deepEqual(made, [A, B]);
  automations.dropServer(C);
  db.run("UPDATE servers SET deleted_at = datetime('now') WHERE id = ?", C);
  while (made.length < 3 || ends.length) {
    ends.shift()?.();
    await settled();
  }
  await all;
  assert.deepEqual([made, most], [[A, B, D], 2]);
  assert.deepEqual(history(C, 'automation-dropped'), [
    'Automation did not make a backup, because the server was deleted while it waited.',
  ]);
});

test('deleting a server takes its part; an automation for no other goes too, one for all stays', () => {
  const [both, single, all] = [make(SAY, some(A, B)), make(SAY, some(A)), make(SAY, ALL)];
  automations.dropServer(A);
  assert.deepEqual(seen('admin', both).covers, 'Beta');
  assert.equal(seen('admin', single), undefined);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM automations WHERE id = ?', single).n, 0);
  automations.dropServer(B);
  automations.dropServer(C);
  db.run("UPDATE servers SET deleted_at = datetime('now')");
  assert.deepEqual(seen('admin', all).servers, []);
  assert.equal(seen('viewer', all), undefined);
  assert.throws(() => automations.removeEverywhere(all, users.partly), { status: 404 });
  automations.removeEverywhere(all, users.admin);
  assert.equal(seen('admin', all), undefined);
});

/** Backups that run until they are told to end, for servers that stop together. */
async function backupsUnderWay(t, servers) {
  const backups = require('../src/services/backups');
  const { recordEvent } = require('../src/events');
  /** @type {{ serverId: string, task: any, end: (value?: any) => void }[]} */
  const made = [];
  t.mock.method(backups, 'isScheduledBackupRedundant', async () => false);
  t.mock.method(
    backups,
    'createBackup',
    (serverId, { task }) => new Promise((end) => made.push({ serverId, task, end }))
  );
  const settled = async () => {
    for (let i = 0; i < 50; i += 1) await new Promise((r) => setImmediate(r));
  };
  await engine.tick(1000);
  for (const s of servers) {
    db.run("UPDATE servers SET status = 'stopped' WHERE id = ?", s);
    recordEvent({ serverId: s, type: 'stopped', summary: 'Stopped.' });
  }
  await engine.tick(2000);
  const all = engine.tick(2000 + 20_000);
  await settled();
  const end = async () => {
    for (let i = 0; i < made.length; i += 1) {
      made[i].end();
      await settled();
    }
    await all;
  };
  return { made, settled, end, names: () => made.map((m) => m.serverId) };
}

test('a backup that hangs hands on its turn, one that gets on keeps it, and the list says who waits', async (t) => {
  const { HOLD_MAX_SILENCE_MS } = require('../src/services/opLock');
  const [D, E] = [newServer('Delta'), newServer('Echo')];
  const id = make({ event: 'server-stop', action: 'backup' }, ALL);
  // The clock stands still, so a slow computer doesn't use up the last second before the limit.
  let ahead = 0;
  const start = Date.now();
  t.mock.method(Date, 'now', () => start + ahead);
  const { names, made, settled, end } = await backupsUnderWay(t, [A, B, C, D, E]);
  assert.deepEqual(names(), [A, B]);
  const waits = () => seen('admin', id).servers.flatMap((s) => (s.waiting ? [s.serverId] : []));
  assert.deepEqual(waits().sort(), [C, D, E].sort());
  const page = async (url) => (await app.req('GET', url, { cookie: cookies.admin })).text;
  assert.match(await page('/schedules/automations'), /Waiting for other backups on 3 of its servers…/);
  assert.match(await page(`/servers/${C}/automations`), /Waiting for other backups…/);

  ahead = HOLD_MAX_SILENCE_MS - 1000;
  made[0].task.progress(1, 2);
  await engine.tick(30_000);
  await settled();
  assert.deepEqual(names(), [A, B], 'not a moment too early');
  ahead = HOLD_MAX_SILENCE_MS + 1000;
  void engine.tick(31_000);
  await settled();
  assert.deepEqual(names(), [A, B, C], 'the silent one only');
  made[1].end(); // it answers after all, and has no turn left to hand on
  await settled();
  assert.deepEqual(names(), [A, B, C]);
  assert.deepEqual(waits().sort(), [D, E].sort());
  await end();
  assert.deepEqual(names(), [A, B, C, D, E]);
  assert.deepEqual(waits(), []);
});

test('one that is changed while its backup waits does not make it any more', async (t) => {
  const BACKUP = { event: 'server-stop', action: 'backup' };
  const id = make(BACKUP, some(A, B, C));
  const again = make(BACKUP, some(C));
  const { names, end } = await backupsUnderWay(t, [A, B, C]);
  assert.deepEqual(names(), [A, B]);
  automations.change(id, { event: 'server-stop', action: 'notify', text: 'It stopped.' }, users.admin, some(A, B, C));
  db.run('UPDATE automation_servers SET armed_at = armed_at + 1 WHERE automation_id = ?', again); // saved again
  assert.equal(seen('admin', id).waiting, 0);
  await end();
  assert.deepEqual(names(), [A, B]);
});
