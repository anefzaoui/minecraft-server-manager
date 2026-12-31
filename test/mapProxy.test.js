'use strict';

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const app = require('./helpers/app');
const db = require('../src/db');

let base;
let cookie;

/** A plain request, with a cookie only when given, and no redirect followed. */
async function get(path, headers = {}) {
  const r = await fetch(base + path, { headers, redirect: 'manual' });
  return { status: r.status, headers: r.headers, text: await r.text(), location: r.headers.get('location') || '' };
}

/** What a frame does: ask with the session, then follow to its own address without one. */
async function openFrame(id, who = cookie) {
  const r = await get(`/map/${id}/frame`, { cookie: who });
  assert.equal(r.status, 302);
  assert.match(r.location, /^\/map-view\/[A-Za-z0-9_-]{43}\/$/);
  return r.location;
}

async function login(username, role) {
  const password = `${username}-pass-123`;
  await require('../src/services/auth').createUser({ username, password, role }, { actor: 'test' });
  const r = await app.req('POST', '/login', { body: { username, password } });
  return (r.setCookie || []).map((c) => c.split(';')[0]).join('; ');
}

test.before(async () => {
  base = await app.start();
  cookie = await app.adminCookie();
});

test.after(async () => {
  await app.stop();
});

/** Enable "BlueMap" on a seeded server, pointed at a given host port. */
function enableMap(serverId, hostPort) {
  db.run(
    "INSERT INTO integrations (server_id, kind, enabled, config_json) VALUES (?, 'bluemap', 1, ?)",
    serverId,
    JSON.stringify({ hostPort })
  );
}

function listenOnFreePort(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

let port = 25700;
function seed(id) {
  app.seedServer(id);
  port += 1;
  db.run('UPDATE servers SET port_game = ?, port_rcon = ? WHERE id = ?', port, port + 1000, id);
  return id;
}

/** A pretend map that says which file it was asked for. */
async function withMap(id, fn) {
  const seen = [];
  const upstream = await listenOnFreePort((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    res.setHeader('Set-Cookie', 'bluemap=1');
    if (req.url === '/settings.json') return res.end('{"useCookies":true,"maps":["world"]}');
    res.end(req.url === '/' ? '<html><head><title>Map</title></head></html>' : `map says ${req.url}`);
  });
  enableMap(id, upstream.address().port);
  try {
    await fn(seen);
  } finally {
    upstream.closeAllConnections();
    await new Promise((r) => upstream.close(r));
  }
}

test('without a map, or without the server, there is nothing', async () => {
  const id = seed('srv_map01');
  for (const path of [`/map/${id}/`, `/map/${id}/frame`, `/map/${id}/renew`, '/map/nope/', '/map/nope/frame']) {
    assert.equal((await get(path, { cookie })).status, 404, path);
  }
});

test('the frame gets its own address, and needs no session there', async () => {
  const id = seed('srv_map02');
  await withMap(id, async (seen) => {
    const view = await openFrame(id);
    const page = await get(`${view}?x=1`, { cookie: 'other=1', authorization: 'Bearer secret' });
    assert.equal(page.status, 200);
    assert.match(page.text, /<title>Map<\/title>/);
    assert.equal(seen[0].headers.cookie, undefined);
    assert.equal(seen[0].headers.authorization, undefined);
    assert.equal(await openFrame(id), view, 'a second look in the same session is the same view');
    assert.equal(seen.length, 1, 'both reached the map through the address found first');
  });
});

test('it is closed off, and BlueMap is told not to look for storage', async () => {
  const id = seed('srv_map03');
  await withMap(id, async () => {
    const view = await openFrame(id);
    for (const path of [
      view,
      `${view}assets/a.js`,
      `${view}sql.php`,
      `${view}settings.json`,
      '/map-view/',
      '/map-view/x/',
    ]) {
      const r = await get(path);
      const csp = String(r.headers.get('content-security-policy'));
      assert.match(csp, /(^|; )sandbox allow-scripts allow-downloads allow-popups(;|$)/, path);
      assert.doesNotMatch(csp, /allow-same-origin/, path);
      assert.equal(r.headers.get('access-control-allow-origin'), '*', path);
      assert.equal(r.headers.get('access-control-allow-credentials'), null, path);
      assert.equal(r.headers.get('set-cookie'), null, path);
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer', path);
    }
    assert.deepEqual(JSON.parse((await get(`${view}settings.json`)).text), { useCookies: false, maps: ['world'] });
  });
});

test('BlueMap finds a storage in its closed-off frame, before its own script runs', async () => {
  const id = seed('srv_map09');
  await withMap(id, async () => {
    const page = await get(await openFrame(id));
    const [, nonce, script] = /<head><script nonce="([^"]+)">([\s\S]*?)<\/script><title>/.exec(page.text) || [];
    assert.ok(script, page.text);
    assert.ok(String(page.headers.get('content-security-policy')).includes(`'nonce-${nonce}'`));
    // What the browser does there: only touching the storage throws.
    const window = {};
    for (const name of ['localStorage', 'sessionStorage']) {
      Object.defineProperty(window, name, {
        configurable: true,
        get() {
          throw new Error('The document is sandboxed.');
        },
      });
    }
    require('node:vm').runInNewContext(script, { window });
    for (const store of [window.localStorage, window.sessionStorage]) {
      assert.equal(store.getItem('a'), null);
      store.setItem('a', 1);
      assert.deepEqual([store.getItem('a'), store.length, store.key(0)], ['1', 1, 'a']);
      store.removeItem('a');
      assert.equal(store.length, 0);
    }
  });
});

test("only the map's own files are reachable, as on the public link", async () => {
  const id = seed('srv_map04');
  await withMap(id, async (seen) => {
    const view = await openFrame(id);
    for (const path of ['sql.php', 'other', 'maps/world/live/sse', 'assets/..%2f..%2fsql.php']) {
      assert.equal((await get(view + path)).status, 404, path);
    }
    assert.equal(seen.length, 0);
    assert.equal((await fetch(base + view, { method: 'POST' })).status, 405);
  });
});

test('signing out, losing the right, or turning the map off ends it at once', async () => {
  const permissions = require('../src/services/permissions');
  const id = seed('srv_map05');
  await withMap(id, async () => {
    const viewer = await login('map-viewer', 'viewer');
    const view = await openFrame(id, viewer);
    assert.equal((await get(view)).status, 200);

    let may = false;
    const real = permissions.can;
    permissions.can = (user, ...rest) => (user.username === 'map-viewer' ? may : real(user, ...rest));
    try {
      assert.equal((await get(view)).status, 404, 'the right to see the server is gone');
      may = true;
      assert.equal((await get(view)).status, 200, 'and back');
    } finally {
      permissions.can = real;
    }

    db.run("UPDATE integrations SET enabled = 0 WHERE server_id = ? AND kind = 'bluemap'", id);
    assert.equal((await get(view)).status, 404);
    db.run("UPDATE integrations SET enabled = 1 WHERE server_id = ? AND kind = 'bluemap'", id);

    const mine = await openFrame(id);
    assert.notEqual(mine, view);
    // A session that ran out is over too, before anybody cleans it up.
    const spare = await login('map-viewer-2', 'viewer');
    const old = await openFrame(id, spare);
    db.run(
      "UPDATE sessions SET expires_at = '2020-01-01T00:00:00.000Z' WHERE user_id = (SELECT id FROM users WHERE username = 'map-viewer-2')"
    );
    assert.equal((await get(old)).status, 404);
    assert.equal((await app.req('POST', '/logout', { cookie: viewer })).status < 400, true);
    assert.equal((await get(view)).status, 404);
    assert.equal((await get(mine)).status, 200, "somebody else's view goes on");
    assert.equal((await get(`/map/${id}/frame`, { cookie: viewer })).location.startsWith('/login'), true);
  });
});

test('an address ends by itself unless the page around it keeps it alive', async (t) => {
  const { TTL_MS } = require('../src/web/mapFrames');
  const id = seed('srv_map06');
  await withMap(id, async () => {
    const view = await openFrame(id);
    const renew = async () => JSON.parse((await get(`/map/${id}/renew`, { cookie })).text).renewed;
    let ahead = 0;
    const real = Date.now;
    t.mock.method(Date, 'now', () => real() + ahead);
    ahead = TTL_MS - 5000;
    assert.equal(await renew(), true);
    ahead = 2 * TTL_MS - 10_000;
    assert.equal((await get(view)).status, 200);
    ahead = 2 * TTL_MS;
    assert.equal((await get(view)).status, 404);
    assert.equal(await renew(), false, 'the page then asks for a new address');
    assert.notEqual(await openFrame(id), view);
  });
});

test('a map that does not answer says so (502, not a hang)', async () => {
  const id = seed('srv_map07');
  const srv = await listenOnFreePort(() => {});
  const deadPort = srv.address().port;
  await new Promise((resolve) => srv.close(resolve)); // free the port, guaranteed nothing listens there
  enableMap(id, deadPort);
  const r = await get(await openFrame(id));
  assert.equal(r.status, 502);
  assert.match(r.text, /not responding/);
});

test('full size is a page of the panel around the same frame', async () => {
  const id = seed('srv_map08');
  await withMap(id, async (seen) => {
    const r = await get(`/map/${id}/`, { cookie });
    assert.equal(r.status, 200);
    assert.match(r.text, new RegExp(`<iframe src="/map/${id}/frame"`));
    assert.equal(seen.length, 0);
    assert.equal((await get(`/map/${id}/`)).location.startsWith('/login'), true);
  });
});

test("an address that can't be read is answered like an ended view, and asking too often ends", async (t) => {
  for (const path of ['/map-view/%zz/', '/map-view/%zz/a', `/map-view/${'a'.repeat(43)}/%zz`]) {
    const r = await get(path);
    assert.equal(r.status, 404, path);
    assert.match(String(r.headers.get('content-security-policy')), /sandbox allow-scripts/, path);
  }
  const { mapFrameLimiter } = require('../src/web/middleware/rateLimit');
  const { rateLimit } = require('../src/config');
  t.after(() => mapFrameLimiter.resetKey('127.0.0.1'));
  // In front of everything: the request after the limit gets no further than this.
  let passed = 0;
  let refused = 0;
  const req = /** @type {any} */ ({ ip: '127.0.0.1', headers: {}, app: { get: () => false } });
  const res = /** @type {any} */ ({
    setHeader() {},
    status: (n) => ((refused += n === 429 ? 1 : 0), res),
    type: () => res,
    send: () => res,
  });
  for (let i = 0; i <= rateLimit.publicMapPerMin; i += 1) await mapFrameLimiter(req, res, () => (passed += 1));
  assert.ok(refused > 0 && passed <= rateLimit.publicMapPerMin);
  assert.equal((await get('/map-view/x/')).status, 429);
});

test('the log never gets the address of a view', () => {
  const requestLog = require('../src/web/middleware/requestLog');
  const res = /** @type {any} */ ({
    setHeader: () => assert.fail('it would be logged'),
    on: () => assert.fail('it would be logged'),
  });
  let passed = 0;
  requestLog(/** @type {any} */ ({ path: `/map-view/${'a'.repeat(43)}/`, headers: {} }), res, () => (passed += 1));
  assert.equal(passed, 1);
});

test('the icon browsers ask for by themselves is there, signed in or not', async () => {
  for (const headers of [{}, { cookie }]) {
    const r = await get('/favicon.ico', headers);
    assert.equal(r.status, 301);
    assert.equal(r.location, '/favicon.svg');
  }
  assert.equal((await get('/favicon.svg')).status, 200);
});
