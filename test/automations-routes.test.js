'use strict';

// Who reaches the automations of a server, through the real Express app: a
// viewer reads, an operator and an admin change, a grant on one server counts
// there only, and a hidden server doesn't exist.

const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app');
const db = require('../src/db');
const containers = require('../src/docker/containers');
containers.inspectStatus = async () => ({ exists: true, status: 'running' });
let said = { stdout: 'Gave 1 [Bread] to Steve', exitCode: 0 };
containers.execCaptureChecked = async () => said;
const auth = require('../src/services/auth');
const permissions = require('../src/services/permissions');

const A = 'srv_autoroute_a';
const B = 'srv_autoroute_b';
const GREET = { event: 'player-join', action: 'say', text: 'Hi {player}' };
const GIVE = { event: 'player-join', action: 'command', command: 'give {player} diamond' };
const cookies = {};
const ids = {};

const call = (who, method, path, body) =>
  app.req(method, `/api/servers/${path}`, { cookie: cookies[who], ...(body ? { body } : {}) });

test.before(async () => {
  await app.start();
  cookies.admin = await app.adminCookie();
  for (const [name, role] of [
    ['viewer', 'viewer'],
    ['operator', 'operator'],
    ['granted', 'viewer'],
  ]) {
    ids[name] = (await auth.createUser({ username: name, password: `${name}password1`, role }, { actor: 'test' })).id;
    const r = await app.req('POST', '/login', { body: { username: name, password: `${name}password1` } });
    cookies[name] = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  }
  app.seedServer(A);
  app.seedServer(B);
  permissions.setGrant(ids.granted, A, ['console'], { actor: 'test' });
});

test.after(() => app.stop());

test('admin and operator can do everything; a viewer reads, without the command', async () => {
  for (const who of ['admin', 'operator']) {
    const made = await call(who, 'POST', `${A}/automations`, GIVE);
    assert.equal(made.status, 201, who);
    const one = `${A}/automations/${made.json.id}`;
    const tested = await call(who, 'POST', `${one}/test`, { player: 'Steve' });
    assert.deepEqual([tested.status, tested.json.output], [200, 'Gave 1 [Bread] to Steve']);

    const seen = await call('viewer', 'GET', `${A}/automations`);
    assert.equal(seen.status, 200);
    assert.ok(!seen.text.includes('diamond'));
    for (const [method, path, body] of [
      ['POST', `${A}/automations`, GREET],
      ['PUT', one, GREET],
      ['POST', `${one}/toggle`, { enabled: false }],
      ['POST', `${one}/test`, { player: 'Steve' }],
      ['DELETE', one],
    ]) {
      assert.equal((await call('viewer', method, path, body)).status, 403, `${method} ${path}`);
    }

    assert.equal((await call(who, 'PUT', one, GREET)).status, 200);
    assert.equal((await call(who, 'POST', `${one}/toggle`, { enabled: false })).status, 200);
    assert.equal((await call(who, 'GET', `${A}/automations`)).json.automations[0].enabled, false);
    assert.equal((await call(who, 'DELETE', one)).status, 200);
    assert.equal((await call(who, 'DELETE', one)).status, 404);
  }
});

test('the console permission on one server counts there only, and does not cover restarts or Discord', async () => {
  assert.equal((await call('granted', 'POST', `${A}/automations`, GREET)).status, 201);
  assert.equal((await call('granted', 'POST', `${B}/automations`, GREET)).status, 403);
  for (const spec of [
    { event: 'server-empty', minutes: 30, action: 'restart' },
    { event: 'server-empty', minutes: 5, action: 'backup' },
    { event: 'player-join', action: 'notify', text: 'x' },
  ]) {
    const r = await call('granted', 'POST', `${A}/automations`, spec);
    assert.equal(r.status, 403);
    assert.match(r.json.error, /you need the (Power|Backups|Settings) permission on this server/);
  }
});

test('a hidden server has no automations to see, change or test', async () => {
  const made = await call('admin', 'POST', `${B}/automations`, GREET);
  permissions.setGrant(ids.operator, B, [], { actor: 'test' });
  const one = `${B}/automations/${made.json.id}`;
  assert.equal((await call('operator', 'GET', `${B}/automations`)).status, 404);
  assert.equal((await call('operator', 'POST', `${one}/test`, { player: 'Steve' })).status, 404);
  assert.equal((await call('operator', 'DELETE', one)).status, 404);
  assert.equal((await app.req('GET', `/servers/${B}/automations`, { cookie: cookies.operator })).status, 404);
  permissions.setGrant(ids.operator, B, null, { actor: 'test' });
});

test('bad input is a readable 400', async () => {
  const r = await call('admin', 'POST', `${A}/automations`, { ...GIVE, command: 'stop' });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /can't run "stop"/);
  assert.equal((await call('admin', 'POST', `${A}/automations`, { event: 'x' })).status, 400);
});

test('a test that the server refuses shows the answer, and is no panel error', async () => {
  const give = await call('admin', 'POST', `${A}/automations`, GIVE);
  const greet = await call('admin', 'POST', `${A}/automations`, GREET);
  const tryIt = async (made) => {
    const r = await call('admin', 'POST', `${A}/automations/${made.json.id}/test`, { player: 'Steve' });
    return [r.status, r.json];
  };
  const before = said;
  try {
    said = { stdout: 'Unknown item: minecraft:diamnd', exitCode: 0 };
    assert.deepEqual(await tryIt(give), [
      200,
      { ok: false, error: 'The server did not accept the command.', output: 'Unknown item: minecraft:diamnd' },
    ]);
    said = { stdout: 'Incorrect argument for command', exitCode: 0 };
    assert.deepEqual(await tryIt(greet), [
      200,
      { ok: false, error: 'The server did not accept the message.', output: 'Incorrect argument for command' },
    ]);
    said = { stdout: 'connection refused', exitCode: 1 };
    assert.deepEqual(await tryIt(give), [200, { ok: false, error: "The server's console did not answer." }]);
    said = { stdout: 'No player was found', exitCode: 0 };
    assert.deepEqual(await tryIt(give), [200, { ok: false, error: 'The player was not online.' }]);
  } finally {
    said = before;
  }
});

test('only people who may use the console see what the server answered', async () => {
  const made = await call('admin', 'POST', `${A}/automations`, GIVE);
  db.run(
    "UPDATE automation_servers SET last_run_at = 1, last_status = 'answered', last_note = 'It ran a console command.', last_answer = 'zebra' WHERE automation_id = ?",
    made.json.id
  );
  assert.ok((await app.req('GET', `/servers/${A}/automations`, { cookie: cookies.operator })).text.includes('zebra'));
  assert.ok(!(await app.req('GET', `/servers/${A}/automations`, { cookie: cookies.viewer })).text.includes('zebra'));
  assert.ok(!(await call('viewer', 'GET', `${A}/automations`)).text.includes('zebra'));
});

test('the page works for each of them, and what people typed stays text', async () => {
  await call('admin', 'POST', `${A}/automations`, { ...GREET, text: '</script><img src=x onerror=alert(1)>' });
  await call('admin', 'POST', `${A}/automations`, GIVE);
  for (const who of ['admin', 'operator', 'granted', 'viewer']) {
    const page = await app.req('GET', `/servers/${A}/automations`, { cookie: cookies[who] });
    assert.equal(page.status, 200, who);
    assert.ok(!page.text.includes('<img src=x'), who);
    assert.equal(page.text.includes('data-am-add'), who !== 'viewer', who);
    assert.equal(page.text.includes('automations-form'), who !== 'viewer', who);
    assert.equal(/give \{player\} diamond/.test(page.text), who !== 'viewer', who);
  }
});

test('deleting a server deletes its automations', async () => {
  const C = app.seedServer('srv_autoroute_c');
  assert.equal((await call('admin', 'POST', `${C}/automations`, GREET)).status, 201);
  db.run('DELETE FROM servers WHERE id = ?', C);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM automation_servers WHERE server_id = ?', C).n, 0);
});
