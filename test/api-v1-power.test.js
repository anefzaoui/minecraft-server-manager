'use strict';

// Start, stop and restart through /api/v1: which keys may, on which servers, and
// what everybody else gets told.

const app = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db');
const servers = require('../src/services/servers');
const apiTokens = require('../src/services/apiTokens');
const outsidePower = require('../src/services/outsidePower');
const auth = require('../src/services/auth');

const A = 'srv_pwa';
const B = 'srv_pwb';
let cookie;
let powerKey;
let readKey;
let readAllKey;
const done = [];

const bearer = (token, headers = {}) => ({ headers: { Authorization: `Bearer ${token}`, ...headers } });
const act = (token, id, action, headers) => app.req('POST', `/api/v1/servers/${id}/${action}`, bearer(token, headers));
const mint = (body) => app.req('POST', '/api/api-tokens', { cookie, body });
const powerEvents = (id) =>
  db.all("SELECT actor, type, summary, details_json FROM events WHERE server_id = ? AND type LIKE 'outside-%'", id);

let opCookie;
/** The cookie of an operator, made on first use. */
async function operator() {
  if (!opCookie) {
    await auth.createUser({ username: 'op', password: 'operatorpass1', role: 'operator' });
    const login = await app.req('POST', '/login', { body: { username: 'op', password: 'operatorpass1' } });
    opCookie = login.setCookie.map((c) => c.split(';')[0]).join('; ');
  }
  return opCookie;
}

test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
  app.seedServer(A);
  app.seedServer(B);
  for (const action of ['start', 'stop', 'restart']) {
    servers[`${action}Server`] = async (id, { actor }) => {
      done.push({ action, id, actor });
      db.run('UPDATE servers SET status = ? WHERE id = ?', action === 'stop' ? 'stopped' : 'starting', id);
    };
  }
  powerKey = (await mint({ label: 'Home automation', power: true, serverIds: [A] })).json.token;
  readKey = (await mint({ label: 'Dashboard', serverIds: [A] })).json.token;
  readAllKey = (await mint({ label: 'Everything', scopeAll: true })).json.token;
});
test.beforeEach(() => {
  done.length = 0;
  outsidePower._turns.clear();
  db.run("DELETE FROM events WHERE type LIKE 'outside-%'");
});
test.after(() => app.stop());

test('a key is read-only unless power is asked for by name', () => {
  assert.deepEqual(readKey.permissions, ['read']);
  assert.deepEqual(readAllKey.permissions, ['read']);
  assert.deepEqual(powerKey.permissions, ['read', 'power']);
});

for (const [action, state] of [
  ['start', 'starting'],
  ['stop', 'stopped'],
  ['restart', 'starting'],
]) {
  test(`${action}: runs the panel's own function, answers with the status, and history names the key`, async () => {
    const r = await act(powerKey.token, A, action);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.server.id, A);
    assert.equal(r.json.server.state, state);
    assert.equal('port_game' in r.json.server, false);
    const actor = 'API key "Home automation"';
    assert.deepEqual(done, [{ action, id: A, actor }]);
    const [event] = powerEvents(A);
    assert.equal(event.actor, actor);
    assert.deepEqual(JSON.parse(event.details_json), { action, tokenId: powerKey.id });
  });
}

test('the answer to a stop has no uptime or players of the run that just ended', async (t) => {
  const liveCache = require('../src/services/liveCache');
  const real = liveCache.get;
  t.after(() => {
    liveCache.get = real;
  });
  liveCache.get = (id) => ({
    ...real(id),
    stats: { cpuPct: 3, memUsedBytes: 1 },
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    players: { online: 2, max: 20, names: [] },
  });
  assert.equal((await act(powerKey.token, A, 'start')).json.server.uptimeSeconds >= 60, true);
  const { server } = (await act(powerKey.token, A, 'stop')).json;
  assert.deepEqual([server.state, server.uptimeSeconds, server.players, server.cpuPct], ['stopped', null, null, null]);
});

test('a server the key does not cover answers exactly like one that does not exist', async () => {
  const uncovered = await act(powerKey.token, B, 'stop');
  const missing = await act(powerKey.token, 'srv_missing', 'stop');
  const readOnlyUncovered = await act(readKey.token, B, 'stop');
  for (const r of [uncovered, missing, readOnlyUncovered]) {
    assert.equal(r.status, 404);
    assert.equal(r.text, missing.text);
  }
  assert.deepEqual(done, []);
  assert.equal(powerEvents(B).length, 0);
});

test('a read-only key gets a 403 on a server it can see, and nothing happens', async () => {
  for (const token of [readKey.token, readAllKey.token]) {
    const r = await act(token, A, 'restart');
    assert.equal(r.status, 403);
    assert.match(r.json.error, /only read/);
  }
  assert.deepEqual(done, []);
  assert.equal(powerEvents(A).length, 0);
});

test('a key made before keys had power stays read-only', async () => {
  // The row as the first version of the table wrote it, permissions left to the default.
  const made = apiTokens.createToken({ label: 'old', scopeAll: true }, { actor: 'admin' });
  const { token_hash: hash } = db.get('SELECT token_hash FROM api_tokens WHERE id = ?', made.id);
  db.run('DELETE FROM api_tokens WHERE id = ?', made.id);
  db.run(
    "INSERT INTO api_tokens (id, label, token_hash, token_prefix, scope_all, created_by) VALUES ('pat_old', 'old', ?, 'msm_xxxxxxxx', 1, 'admin')",
    hash
  );
  assert.equal((await app.req('GET', `/api/v1/servers/${A}`, bearer(made.token))).status, 200);
  assert.equal((await act(made.token, A, 'stop')).status, 403);
  assert.deepEqual(done, []);
});

test('power over every server is refused when a key is made, when it is changed, and when it is used', async () => {
  const r = await mint({ label: 'too much', power: true, scopeAll: true });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /picked one by one/);
  // scopeAll wins over a list, so this must not slip through either.
  assert.equal((await mint({ label: 'x', power: true, scopeAll: true, serverIds: [A] })).status, 400);
  assert.equal((await mint({ label: 'x', power: true, serverIds: [] })).status, 400);
  const change = await app.req('PUT', `/api/api-tokens/${readAllKey.id}/access`, {
    cookie,
    body: { power: true, scopeAll: true },
  });
  assert.equal(change.status, 400);
  // Even a row that says both does not count.
  db.run(`UPDATE api_tokens SET permissions_json = '["read","power"]' WHERE id = ?`, readAllKey.id);
  assert.equal((await act(readAllKey.token, A, 'stop')).status, 403);
  db.run(`UPDATE api_tokens SET permissions_json = '["read"]' WHERE id = ?`, readAllKey.id);
  assert.deepEqual(done, []);
});

test('a server made later is not covered by a key with power', async () => {
  app.seedServer('srv_later');
  assert.equal((await act(powerKey.token, 'srv_later', 'stop')).status, 404);
  db.run("DELETE FROM servers WHERE id = 'srv_later'");
});

test('has its own, lower limit per key, and says when to come back', async () => {
  for (let n = 0; n < 10; n += 1) assert.equal((await act(powerKey.token, A, 'start')).status, 200);
  const over = await act(powerKey.token, A, 'stop');
  assert.equal(over.status, 429);
  assert.ok(Number(over.headers.get('retry-after')) >= 1);
  assert.equal(done.length, 10);
  // Reading goes on, and another key has its own budget.
  assert.equal((await app.req('GET', `/api/v1/servers/${A}`, bearer(powerKey.token))).status, 200);
  assert.equal((await act(readKey.token, A, 'stop')).status, 403);
});

test('guessing servers uses up the same budget', async () => {
  for (let n = 0; n < 10; n += 1) assert.equal((await act(powerKey.token, `srv_guess${n}`, 'stop')).status, 404);
  assert.equal((await act(powerKey.token, A, 'stop')).status, 429);
});

test('only start, stop and restart exist, and only as POST', async () => {
  for (const action of ['kill', 'recreate', 'start/now', 'delete']) {
    assert.equal((await act(powerKey.token, A, action)).status, 405, action);
  }
  assert.equal((await app.req('DELETE', `/api/v1/servers/${A}`, bearer(powerKey.token))).status, 405);
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const r = await app.req(method, `/api/v1/servers/${A}/start`, bearer(powerKey.token));
    assert.deepEqual([r.status, r.headers.get('allow')], [405, 'POST'], method);
    assert.match(r.json.error, /only takes POST/);
  }
  const elsewhere = await app.req('POST', `/api/v1/servers/${A}`, bearer(powerKey.token));
  assert.deepEqual([elsewhere.status, elsewhere.headers.get('allow')], [405, 'GET']);
  assert.deepEqual(done, []);
});

test('no key, a wrong key, a cancelled key, and a signed-in browser get nowhere', async () => {
  assert.equal((await app.req('POST', `/api/v1/servers/${A}/stop`)).status, 401);
  assert.equal((await act('msm_nope', A, 'stop')).status, 401);
  assert.equal((await app.req('POST', `/api/v1/servers/${A}/stop`, { cookie })).status, 401);
  const gone = (await mint({ label: 'gone', power: true, serverIds: [A] })).json.token;
  await app.req('DELETE', `/api/api-tokens/${gone.id}`, { cookie });
  assert.equal((await act(gone.token, A, 'stop')).status, 401);
  await app.req('POST', '/api/settings/public-api', { cookie, body: { enabled: false } });
  assert.equal((await act(powerKey.token, A, 'stop')).status, 404);
  await app.req('POST', '/api/settings/public-api', { cookie, body: { enabled: true } });
  assert.deepEqual(done, []);
});

test('a busy server is a 409 that says so; a Docker failure keeps its details', async (t) => {
  const real = servers.stopServer;
  t.after(() => {
    servers.stopServer = real;
  });
  servers.stopServer = async () => {
    throw Object.assign(new Error('Cannot stop: a backup operation is in progress'), { status: 409, code: 'BUSY' });
  };
  const busy = await act(powerKey.token, A, 'stop');
  assert.equal(busy.status, 409);
  assert.equal(busy.json.code, 'BUSY');
  assert.match(powerEvents(A).at(-1).summary, /another action was running/);

  servers.stopServer = async () => {
    throw Object.assign(new Error('(HTTP code 404) no such container: /srv/secret'), { statusCode: 404 });
  };
  const failed = await act(powerKey.token, A, 'stop');
  assert.equal(failed.status, 502);
  assert.equal(/secret|container/.test(failed.text), false);
  assert.equal(powerEvents(A).at(-1).type, 'outside-power-failed');
});

test("the panel's own messages stay inside, except that the port is taken", async (t) => {
  const real = servers.startServer;
  t.after(() => {
    servers.startServer = real;
  });
  servers.startServer = async () => {
    throw Object.assign(new Error('Container name "admins-only" is already in use by another Docker container.'), {
      status: 409,
    });
  };
  const named = await act(powerKey.token, A, 'start');
  assert.equal(named.status, 502);
  assert.equal(named.text.includes('admins-only'), false);

  servers.startServer = async () => {
    throw Object.assign(new Error('Port 25599 is already in use on this machine.'), {
      status: 409,
      code: 'PORT_TAKEN',
    });
  };
  const port = await act(powerKey.token, A, 'start');
  assert.equal(port.status, 409);
  assert.match(port.json.error, /port of this server is in use/);
  assert.equal(port.text.includes('25599'), false);
});

test('which servers a key covers is for admins only, in every list and export', async () => {
  await app.req('PUT', `/api/api-tokens/${readKey.id}/access`, { cookie, body: { serverIds: [A] } });
  const op = await operator();
  const html = { Accept: 'text/html' };
  for (const type of ['api-token-created', 'api-token-changed']) {
    for (const path of ['/api/events/export?format=json', '/api/events/export?format=csv']) {
      assert.equal((await app.req('GET', path, { cookie })).text.includes(type), true, `admin ${path}`);
      const r = await app.req('GET', path, { cookie: op });
      assert.equal(r.status, 200);
      assert.equal(r.text.includes(type), false, `${type} ${path}`);
    }
  }
  assert.match((await app.req('GET', '/activity', { cookie, headers: html })).text, /"?Dashboard"?.{0,12} changed\./);
  for (const path of ['/activity', '/activity?type=api-token-changed', '/']) {
    let r = await app.req('GET', path, { cookie: op, headers: html });
    // An address from before the page's filters leads to the same filter there.
    if (r.status === 302) r = await app.req('GET', r.headers.get('location'), { cookie: op, headers: html });
    assert.equal(r.status, 200, path);
    // That a key was cancelled may be seen; it names no server.
    const told = [...r.text.matchAll(/Public API token[^<]*/g)].map((m) => m[0].trim());
    assert.deepEqual(
      [...new Set(told)].filter((x) => x !== 'Public API token revoked.'),
      [],
      path
    );
    assert.equal(/It can (only read|start)/.test(r.text), false, path);
  }
});

test('an admin can widen and narrow a key; the key itself stays the same', async () => {
  const change = (body) => app.req('PUT', `/api/api-tokens/${readKey.id}/access`, { cookie, body });
  const wider = await change({ power: true, serverIds: [A, B] });
  assert.equal(wider.status, 200, wider.text);
  assert.deepEqual(wider.json.token.scope, { all: false, serverIds: [A, B] });
  assert.equal(wider.text.includes(readKey.token), false);
  assert.equal((await act(readKey.token, B, 'stop')).status, 200);
  const event = db.get("SELECT summary FROM events WHERE type = 'api-token-changed' ORDER BY id DESC");
  assert.match(event.summary, /"Dashboard" changed\. It can start, stop, and restart 2 servers\./);

  assert.equal((await change({ serverIds: [A] })).status, 200);
  assert.equal((await act(readKey.token, A, 'stop')).status, 403);
  assert.equal((await act(readKey.token, B, 'stop')).status, 404);
  assert.equal((await change({ power: true, serverIds: ['srv_missing'] })).status, 404);
});

test('only an admin makes or widens a key', async () => {
  const op = await operator();
  const body = { label: 'mine', power: true, serverIds: [A] };
  assert.equal((await app.req('POST', '/api/api-tokens', { cookie: op, body })).status, 403);
  assert.equal((await app.req('PUT', `/api/api-tokens/${readKey.id}/access`, { cookie: op, body })).status, 403);
  assert.equal(apiTokens.listTokens().find((k) => k.id === readKey.id).permissions.length, 1);
});

test('the cookie guard does not stand in the way of a key, wherever the call comes from', async (t) => {
  // Under this setting the guard refuses a POST without an Origin. A key is no cookie.
  const config = require('../src/config');
  const before = config.cookieSameSite;
  config.cookieSameSite = 'none';
  t.after(() => {
    config.cookieSameSite = before;
  });
  assert.equal((await act(powerKey.token, A, 'start')).status, 200);
  assert.equal((await act(powerKey.token, A, 'stop', { Origin: 'https://elsewhere.example' })).status, 200);
});
