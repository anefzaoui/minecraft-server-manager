'use strict';

// The public map link: /live-map/<slug>/ without signing in. What matters most
// is what it does NOT do, so most of this is about paths, states and headers.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const app = require('./helpers/app');
const db = require('../src/db');
const publicMap = require('../src/integrations/publicMap');
const statusPage = require('../src/integrations/statusPage');
const { upstreamPath } = require('../src/web/mapFiles');

let base;
let cookie;
let mapServer;
/** What the pretend map's own settings.json says. @type {any} */
let mapSettings = { useCookies: true, maps: ['world'] };
/** Every request the pretend map got. */
const seen = [];

/** A plain request: no path clean-up, no redirects followed, no cookies unless given. */
function raw(path, { method = 'GET', headers = {} } = {}) {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const r = http.request({ host: u.hostname, port: u.port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() })
      );
      res.on('error', reject);
    });
    r.on('error', reject);
    r.end();
  });
}

async function login(username, role) {
  const password = `${username}-pass-123`;
  await require('../src/services/auth').createUser({ username, password, role }, { actor: 'test' });
  const r = await app.req('POST', '/login', { body: { username, password } });
  return (r.setCookie || []).map((c) => c.split(';')[0]).join('; ');
}

const setStatus = (id, status) => db.run('UPDATE servers SET status = ? WHERE id = ?', status, id);

test.before(async () => {
  base = await app.start();
  cookie = await app.adminCookie();
  mapServer = http.createServer((req, res) => {
    seen.push({ url: req.url, method: req.method, headers: req.headers });
    if (req.url === '/maps/world/settings.json') {
      res.writeHead(302, { Location: 'http://192.0.2.1/elsewhere' });
      return res.end();
    }
    if (req.url === '/settings.json') return res.end(JSON.stringify(mapSettings));
    if (req.headers['if-none-match'] === '"v1"') return res.writeHead(304).end();
    res.writeHead(200, {
      'Content-Type': req.url === '/' ? 'text/html' : 'application/json',
      'Set-Cookie': 'bluemap=1',
      'Cache-Control': 'public, max-age=86400',
      'X-Internal': 'yes',
      ETag: '"v1"',
    });
    res.end(req.url === '/' ? '<!doctype html><html><head><title>Map</title></head></html>' : `map says ${req.url}`);
  });
  await new Promise((r) => mapServer.listen(0, '127.0.0.1', r));
  app.seedServer('srv_pm_a');
  setStatus('srv_pm_a', 'running');
  db.run(
    "INSERT INTO integrations (server_id, kind, enabled, config_json) VALUES ('srv_pm_a', 'bluemap', 1, ?)",
    JSON.stringify({ hostPort: mapServer.address().port })
  );
});
test.after(async () => {
  mapServer.closeAllConnections();
  await new Promise((r) => mapServer.close(r));
  await app.stop();
});
test.beforeEach(() => {
  seen.length = 0;
});

test('off by default, and off, unknown and odd addresses all get the same answer', async () => {
  assert.equal(publicMap.getPublicMap('srv_pm_a').enabled, false);
  publicMap.setPublicMap('srv_pm_a', { enabled: true, slug: 'my-map' });
  publicMap.setPublicMap('srv_pm_a', { enabled: false });
  const strip = (r) => ({
    status: r.status,
    text: r.text.replace(/nonce="[^"]+"/g, ''),
    type: r.headers['content-type'],
  });
  const off = strip(await raw('/live-map/my-map/'));
  assert.equal(off.status, 404);
  for (const p of [
    '/live-map/never-was/',
    '/live-map/my-map',
    '/live-map/my-map/settings.json',
    '/live-map/',
    '/live-map/A%20b/',
  ]) {
    assert.deepEqual(strip(await raw(p)), off, p);
  }
  assert.equal(seen.length, 0);
});

test('switched on, it serves the map without a cookie and without anything of the visitor', async () => {
  publicMap.setPublicMap('srv_pm_a', { enabled: true, slug: 'my-map' });
  const page = await raw('/live-map/my-map/?x=1', {
    headers: { Cookie: `${cookie}; other=1`, Authorization: 'Bearer secret', 'X-Forwarded-For': '192.0.2.7' },
  });
  assert.equal(page.status, 200);
  assert.match(page.text, /<title>Map<\/title>/);
  assert.equal(page.headers['set-cookie'], undefined);
  assert.equal(page.headers['x-internal'], undefined);
  assert.match(page.headers['cache-control'], /no-cache/);
  assert.match(page.headers['x-robots-tag'], /noindex/);
  assert.equal(seen[0].url, '/', 'the query is dropped');
  for (const h of ['cookie', 'authorization', 'x-forwarded-for']) assert.equal(seen[0].headers[h], undefined, h);
  // The page is changed here, so it has to be whole; every other file may answer "not changed".
  const again = { headers: { 'If-None-Match': '"v1"' } };
  assert.equal((await raw('/live-map/my-map/', again)).status, 200);
  assert.equal((await raw('/live-map/my-map/assets/index.js', again)).status, 304);
  const slash = await raw('/live-map/my-map?next=//evil.example');
  assert.equal(slash.status, 302);
  assert.equal(slash.headers.location, '/live-map/my-map/');
});

test("only the map's own files are reachable", () => {
  const ok = {
    '/': '/',
    '/index.html': '/index.html',
    '/settings.json': '/settings.json',
    '/assets/index-a1.js': '/assets/index-a1.js',
    '/lang/en.conf': '/lang/en.conf',
    '/maps/world/settings.json': '/maps/world/settings.json',
    '/maps/world/textures.json.gz': '/maps/world/textures.json.gz',
    '/maps/world/tiles/0/x-1/2/z3.prbm': '/maps/world/tiles/0/x-1/2/z3.prbm',
    '/maps/world/live/players.json': '/maps/world/live/players.json',
    '/maps/world/assets/playerheads/a%20b.png': '/maps/world/assets/playerheads/a%20b.png',
  };
  for (const [asked, want] of Object.entries(ok)) assert.equal(upstreamPath(asked), want, asked);
  // prettier-ignore
  const bad = [
    '/sql.php', '/assets/sql.php', '/assets/x.PHP', '/anything', '/maps', '/maps/', '/maps/world', '/maps/world/',
    '/maps/world/live/sse', '/maps/world/live/other.json', '/maps/world/rstate/x', '/assets/../sql.php',
    '/assets/..%2fsql.php', '/assets/%2e%2e/sql.php', '/assets/%252e%252e/x', '/assets/..%5cx', '/assets//x',
    '/assets/.git/config', '/assets/a%00b', '/assets/a%0d%0aHost:%20evil', '/assets/%', '/assets/%zz',
    '//evil.example/assets/x', 'http://evil.example/', '/assets/' + 'a/'.repeat(60), '/assets/' + 'a'.repeat(2000),
  ];
  for (const p of bad) assert.equal(upstreamPath(p), null, p);
});

test('paths that climb out never reach the map or the panel', async () => {
  for (const p of [
    '/live-map/my-map/../../healthz',
    '/live-map/my-map/%2e%2e/%2e%2e/api/v1/servers',
    '/live-map/my-map/assets/..%2f..%2fsql.php',
    '/live-map/my-map/sql.php',
    '/live-map/my-map/maps/world/live/sse',
    '/live-map/my-map//evil.example/',
  ]) {
    const r = await raw(p);
    assert.equal(r.status, 404, p);
    assert.match(r.text, /Map Not Found/, p);
  }
  assert.equal(seen.length, 0);
});

test("a redirect from the map's server is not passed on", async () => {
  const r = await raw('/live-map/my-map/maps/world/settings.json');
  assert.equal(r.status, 404);
  assert.equal(r.headers.location, undefined);
});

test('only reading is allowed, and it says so the same way for any address', async () => {
  for (const slug of ['my-map', 'never-was']) {
    const r = await raw(`/live-map/${slug}/`, { method: 'POST' });
    assert.equal(r.status, 405);
  }
  assert.equal((await raw('/live-map/my-map/', { method: 'HEAD' })).status, 200);
});

test('a server that is not up is never asked: its address may belong to something else by now', async () => {
  for (const status of ['stopped', 'crashed', 'over-quota']) {
    setStatus('srv_pm_a', status);
    const r = await raw('/live-map/my-map/');
    assert.equal(r.status, 503);
    assert.doesNotMatch(r.text, /srv_pm_a/);
  }
  assert.equal(seen.length, 0);
  setStatus('srv_pm_a', 'running');
});

/** Closed off, and readable by the closed-off page, with nothing that depends on a cookie. */
function assertClosedOff(r, what) {
  const csp = r.headers['content-security-policy'];
  assert.match(csp, /(^|; )sandbox allow-scripts allow-downloads allow-popups(;|$)/, what);
  assert.doesNotMatch(csp, /allow-same-origin|script-src[^;]*(unsafe-inline|https?:|\*)/, what);
  assert.match(csp, /script-src 'self' 'unsafe-eval' /, "BlueMap's translations need it");
  assert.equal(r.headers['access-control-allow-origin'], '*', what);
  assert.equal(r.headers['access-control-allow-credentials'], undefined, what);
  assert.equal(r.headers['set-cookie'], undefined, what);
}

test('the map runs in its own closed-off frame, whatever the answer is', async () => {
  const answers = {
    'the page': [200, '/live-map/my-map/'],
    'a file': [200, '/live-map/my-map/assets/index.js'],
    'the settings': [200, '/live-map/my-map/settings.json'],
    'the way to the page': [302, '/live-map/my-map'],
    'a file it has not': [404, '/live-map/my-map/other'],
    'an unknown map': [404, '/live-map/never-was/'],
    'no map at all': [404, '/live-map/'],
  };
  for (const [what, [status, url]] of Object.entries(answers)) {
    const r = await raw(url);
    assert.equal(r.status, status, what);
    assertClosedOff(r, what);
  }
  assertClosedOff(await raw('/live-map/my-map/', { method: 'POST' }), 'not reading');
  setStatus('srv_pm_a', 'stopped');
  const down = await raw('/live-map/my-map/');
  setStatus('srv_pm_a', 'running');
  assert.equal(down.status, 503);
  assertClosedOff(down, 'a stopped server');
  assert.doesNotMatch(down.text, /\/js\/app\.js/, 'nothing in it that the closed-off frame would refuse');
});

test('BlueMap is told not to look for storage, which the closed-off frame has not', async (t) => {
  const now = Date.now;
  let ahead = 0;
  t.mock.method(Date, 'now', () => now() + ahead);
  const r = await raw('/live-map/my-map/settings.json', { headers: { 'Accept-Encoding': 'gzip', Range: 'bytes=0-3' } });
  assert.deepEqual(JSON.parse(r.text), { useCookies: false, maps: ['world'] });
  assert.equal(seen[0].headers['accept-encoding'], undefined, 'it has to be read here');
  assert.equal(seen[0].headers.range, undefined);
  assert.equal((await raw('/live-map/my-map/settings.json', { method: 'HEAD' })).status, 200);
  // On a server of its own: the panel's clock is moved for it.
  db.run("UPDATE servers SET port_game = 25710, port_rcon = 26710 WHERE id = 'srv_pm_a'");
  app.seedServer('srv_pm_odd');
  setStatus('srv_pm_odd', 'running');
  db.run(
    "INSERT INTO integrations (server_id, kind, enabled, config_json) VALUES ('srv_pm_odd', 'bluemap', 1, ?)",
    JSON.stringify({ hostPort: mapServer.address().port })
  );
  publicMap.setPublicMap('srv_pm_odd', { enabled: true, slug: 'odd-map' });
  for (const odd of ['text', null, ['a']]) {
    mapSettings = odd;
    const bad = await raw('/live-map/odd-map/settings.json');
    assert.equal(bad.status, 503, JSON.stringify(odd));
    ahead += 5100; // a map that answers wrongly rests like one that doesn't answer
  }
  mapSettings = { useCookies: true, maps: ['world'] };
  db.run("DELETE FROM servers WHERE id = 'srv_pm_odd'");
});

test('switching off or turning the live map off stops it at once', async () => {
  assert.equal((await raw('/live-map/my-map/settings.json')).status, 200);
  publicMap.setPublicMap('srv_pm_a', { enabled: false });
  assert.equal((await raw('/live-map/my-map/settings.json')).status, 404);
  publicMap.setPublicMap('srv_pm_a', { enabled: true, slug: 'my-map' });
  db.run("UPDATE integrations SET enabled = 0 WHERE server_id = 'srv_pm_a' AND kind = 'bluemap'");
  assert.equal((await raw('/live-map/my-map/')).status, 404);
  db.run("UPDATE integrations SET enabled = 1 WHERE server_id = 'srv_pm_a' AND kind = 'bluemap'");
  assert.equal((await raw('/live-map/my-map/')).status, 200);
});

test('turning the live map off switches the public link off for good', async () => {
  await require('../src/services/map').disableMap('srv_pm_a', { actor: 'test' });
  assert.deepEqual(publicMap.getPublicMap('srv_pm_a'), { enabled: false, slug: 'my-map', path: '/live-map/my-map/' });
  db.run("UPDATE integrations SET enabled = 1 WHERE server_id = 'srv_pm_a' AND kind = 'bluemap'");
  assert.equal((await raw('/live-map/my-map/')).status, 404);
});

test('a map that stops answering is reported kindly and not asked again for a moment', async () => {
  publicMap.setPublicMap('srv_pm_a', { enabled: true, slug: 'my-map' });
  const port = mapServer.address().port;
  mapServer.closeAllConnections();
  await new Promise((r) => mapServer.close(r));
  const down = await raw('/live-map/my-map/');
  assert.equal(down.status, 503);
  assert.match(down.text, /Up Right Now/);
  assert.doesNotMatch(down.text, /127\.0\.0\.1|MAP_PROXY/);
  await new Promise((r) => mapServer.listen(port, '127.0.0.1', r));
  assert.equal((await raw('/live-map/my-map/')).status, 503, 'still resting');
  assert.equal(seen.length, 0);
});

test('its address is separate from the status page', () => {
  statusPage.setStatusPage('srv_pm_a', { enabled: true, slug: 'same-name' });
  publicMap.setPublicMap('srv_pm_a', { enabled: true, slug: 'same-name' });
  statusPage.setStatusPage('srv_pm_a', { enabled: false });
  assert.equal(publicMap.findBySlug('same-name'), 'srv_pm_a');
  assert.equal(statusPage.findBySlug('same-name'), null);
});

test('admins and operators can switch it, viewers cannot, and strangers reach nothing', async () => {
  const url = '/api/servers/srv_pm_a/integrations/public-map';
  const operator = await login('pm-operator', 'operator');
  const viewer = await login('pm-viewer', 'viewer');
  const on = { enabled: true, slug: 'by-role' };
  assert.equal((await app.req('POST', url, { cookie, body: on })).status, 200);
  assert.equal((await app.req('POST', url, { cookie: operator, body: { enabled: false } })).status, 200);
  assert.equal((await app.req('POST', url, { cookie: viewer, body: on })).status, 403);
  assert.equal(publicMap.getPublicMap('srv_pm_a').enabled, false);
  assert.ok([401, 302, 403].includes((await app.req('POST', url, { body: on })).status));
  assert.equal((await app.req('POST', url, { cookie, body: { enabled: true } })).status, 400);
  const wrong = await app.req('POST', url, { cookie, body: { enabled: true, slug: 'No Good' } });
  assert.equal(wrong.status, 400);
  assert.match(wrong.text, /map address/i);
  assert.throws(
    () => publicMap.setPublicMap('srv_pm_a', { enabled: true, slug: 'No Good' }),
    /The map address must be/
  );
  // Without a live map there is nothing to share.
  db.run("UPDATE servers SET port_game = 25701, port_rcon = 26701 WHERE id = 'srv_pm_a'");
  app.seedServer('srv_pm_b');
  assert.equal(
    (await app.req('POST', '/api/servers/srv_pm_b/integrations/public-map', { cookie, body: on })).status,
    409
  );
  // A deleted server's link is as unknown as one that never was.
  db.run(
    "INSERT INTO integrations (server_id, kind, enabled, config_json) VALUES ('srv_pm_b', 'bluemap', 1, '{\"hostPort\":1}')"
  );
  publicMap.setPublicMap('srv_pm_b', { enabled: true, slug: 'soon-gone' });
  assert.equal((await raw('/live-map/soon-gone/')).status, 503);
  db.run("DELETE FROM servers WHERE id = 'srv_pm_b'");
  assert.equal((await raw('/live-map/soon-gone/')).status, 404);
});
