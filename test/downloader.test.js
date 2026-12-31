'use strict';

// How one file comes in: the panel's own downloader goes on after a cut and never glues two
// different files together, large files go to Mister Download Manager, and whatever happens there
// ends in a whole file or a clear error.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { ChildProcess } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { fetchFile } = require('../src/services/downloader');
const { startGuardProxy, parseAuthority } = require('../src/utils/guardProxy');
const mdm = require('../src/services/mdm');

const FAKE = path.join(__dirname, 'fixtures', 'fake-mdm.js');
const fake = (mode) => ({ file: process.execPath, args: [FAKE, mode] });
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const DATA = crypto.randomBytes(300_000);

let server;
let base;
let requests = [];
/** What the next requests get: (req, res, number of the request, from 0). */
let answer;
let dir;

test.before(async () => {
  server = http.createServer((req, res) => {
    requests.push({ range: req.headers.range, ifRange: req.headers['if-range'], agent: req.headers['user-agent'] });
    answer(req, res, requests.length - 1);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => {
  server.closeAllConnections();
  server.close();
});
test.beforeEach(() => {
  requests = [];
  answer = whole;
  mdm.use(null);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msm-dl-'));
});
test.afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

/** The rest of DATA from where the request asks, `cut` bytes of it at most. */
function serve(req, res, { cut = Infinity, etag = '"v1"', data = DATA, ranges = true } = {}) {
  const from = ranges && req.headers['if-range'] === etag ? Number(/\d+/.exec(req.headers.range)[0]) : 0;
  const body = data.subarray(from);
  res.writeHead(from ? 206 : 200, {
    'content-length': body.length,
    etag,
    ...(from && { 'content-range': `bytes ${from}-${data.length - 1}/${data.length}` }),
  });
  if (cut < body.length) res.write(body.subarray(0, cut), () => setTimeout(() => res.destroy(), 20));
  else res.end(body);
}
const whole = (req, res) => serve(req, res);
const get = (options = {}) =>
  fetchFile(`${base}/mods/a.jar`, dir, {
    maxBytes: 10 ** 9,
    allowPrivate: true,
    retryMs: 1,
    idleMs: 3000,
    ...options,
  });

test('a small file: one request, its digests, the panel named by its version', async () => {
  mdm.use(fake('ok'));
  const seen = [];
  const got = await get({ algorithms: ['sha256', 'md5'], onProgress: (p) => seen.push(p) });
  assert.equal(got.via, 'panel');
  assert.equal(got.size, DATA.length);
  assert.equal(got.digests.sha256, sha256(DATA));
  assert.equal(got.digests.md5, crypto.createHash('md5').update(DATA).digest('hex'));
  assert.deepEqual(seen.at(-1), { receivedBytes: DATA.length, totalBytes: DATA.length });
  assert.equal(requests.length, 1);
  assert.match(requests[0].agent, /^MinecraftServerManager\/\d+\.\d+\.\d+$/);
});

test('a cut connection goes on where it stopped', async () => {
  answer = (req, res, n) => serve(req, res, { cut: n < 2 ? 100_000 : Infinity });
  const got = await get();
  assert.equal(got.digests.sha256, sha256(DATA));
  assert.equal(requests.length, 3);
  assert.ok(Number(/\d+/.exec(requests[2].range)[0]) > 0);
  assert.equal(requests[2].ifRange, '"v1"');
});

test('a file that changed on the server in between is fetched whole, never glued together', async () => {
  const other = crypto.randomBytes(300_000);
  answer = (req, res, n) =>
    n === 0 ? serve(req, res, { cut: 90_000 }) : serve(req, res, { etag: '"v2"', data: other });
  assert.equal((await get()).digests.sha256, sha256(other));
});

test('a server that knows no ranges, or names no version, is asked for the whole file again', async () => {
  answer = (req, res, n) => serve(req, res, { cut: n === 0 ? 90_000 : Infinity, ranges: false });
  assert.equal((await get()).digests.sha256, sha256(DATA));
  requests = [];
  answer = (req, res, n) => {
    res.writeHead(200, { 'content-length': DATA.length });
    if (n === 0) res.write(DATA.subarray(0, 90_000), () => setTimeout(() => res.destroy(), 20));
    else res.end(DATA);
  };
  assert.equal((await get()).digests.sha256, sha256(DATA));
  assert.equal(requests[1].range, undefined);
});

test('a connection that goes quiet is given up and taken up again', async () => {
  answer = (req, res, n) => {
    if (n > 0) return serve(req, res);
    res.writeHead(200, { 'content-length': DATA.length, etag: '"v1"' });
    res.write(DATA.subarray(0, 50_000));
  };
  assert.equal((await get({ idleMs: 300 })).digests.sha256, sha256(DATA));
});

test('a server in trouble is asked again; one that says no is not', async () => {
  answer = (req, res, n) => (n < 2 ? res.writeHead(503).end() : serve(req, res));
  assert.equal((await get()).size, DATA.length);
  requests = [];
  answer = (_req, res) => res.writeHead(404).end();
  await assert.rejects(get(), /Download failed: HTTP 404/);
  assert.equal(requests.length, 1);
});

test('a download that keeps breaking off ends in a clear error', async () => {
  answer = (_req, res) => {
    res.writeHead(200, { 'content-length': DATA.length });
    res.flushHeaders();
    setTimeout(() => res.destroy(), 5);
  };
  await assert.rejects(get(), (err) => err.status === 502 && /kept breaking off/.test(err.message));
  assert.equal(requests.length, 5);
});

test('the limits hold: a refused size writes nothing, a lying one is stopped', async () => {
  await assert.rejects(
    get({
      checkSize: () => {
        throw Object.assign(new Error('Over the quota.'), { status: 507 });
      },
    }),
    /Over the quota/
  );
  assert.deepEqual(fs.readdirSync(dir), []);
  answer = (_req, res) => {
    res.writeHead(200);
    res.end(DATA);
  };
  await assert.rejects(get({ maxBytes: 100_000 }), (err) => err.status === 413);
});

test('a private address is refused before anything is asked of it', async () => {
  await assert.rejects(get({ allowPrivate: false }), (err) => err.status === 400);
  assert.equal(requests.length, 0);
});

test('a large file goes through Mister Download Manager, and only through the guarded way', async () => {
  mdm.use(fake('ok'));
  const seen = [];
  const got = await get({ mdmFrom: 1000, onProgress: (p) => seen.push(p) });
  assert.equal(got.via, 'mdm');
  assert.equal(got.digests.sha256, sha256(DATA));
  assert.equal(seen.at(-1).receivedBytes, DATA.length);
});

test('it gets none of the panel’s settings', async () => {
  process.env.CF_API_KEY = 'a-key';
  try {
    mdm.use(fake('env'));
    const target = path.join(dir, 'own');
    fs.mkdirSync(target);
    const file = await mdm.download(`${base}/x`, target, { userAgent: 'test', allowPrivate: true });
    const env = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(env.CF_API_KEY, undefined);
    assert.equal(env.DATA_DIR, undefined);
    assert.equal(env.MDM_DATA_DIR, path.join(target, 'mdm'));
  } finally {
    delete process.env.CF_API_KEY;
  }
});

test('whatever goes wrong with it, the panel downloads the file itself', async () => {
  for (const mode of ['broken', 'elsewhere']) {
    mdm.use(fake(mode));
    const got = await get({ mdmFrom: 1000 });
    assert.equal(got.via, 'panel', mode);
    assert.equal(got.digests.sha256, sha256(DATA), mode);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
  }
  mdm.use({ file: path.join(dir, 'not-there'), args: [] });
  assert.equal((await get({ mdmFrom: 1000 })).via, 'panel');
});

test('a stopped download is over when its program has ended, however long that takes', async (t) => {
  mdm.use(fake('stuck'));
  const own = path.join(dir, 'own');
  fs.mkdirSync(own);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let child;
  const kill = t.mock.method(ChildProcess.prototype, 'kill', function () {
    child = this; // a busy computer: the program goes on for a while
    return true;
  });
  let over = false;
  let result;
  await new Promise((started) => {
    result = mdm
      .download(`${base}/x`, own, { userAgent: 'test', allowPrivate: true, stallMs: 1500, onProgress: started })
      .catch((err) => err)
      .finally(() => (over = true));
  });
  t.mock.timers.tick(1500);
  t.mock.timers.tick(60_000);
  await new Promise(setImmediate);
  const tooEarly = over;
  kill.mock.restore();
  const ended = new Promise((r) => child.once('exit', r));
  child.kill('SIGKILL');
  await ended;
  assert.equal(tooEarly, false, 'it said it was over while its program still ran in the folder');
  assert.match((await result).message, /got stuck/);
});
test('what a refused download still says while it ends counts for nothing', async (t) => {
  mdm.use(fake('ok'));
  const own = path.join(dir, 'own');
  fs.mkdirSync(own);
  let child;
  t.mock.method(ChildProcess.prototype, 'kill', function () {
    child = this; // it goes on to its own end, and reports every part of the file
    return true;
  });
  let told = 0;
  const onProgress = () => {
    told += 1;
    throw new Error('too large');
  };
  const closed = mdm
    .download(`${base}/x`, own, { userAgent: 'test', allowPrivate: true, onProgress })
    .catch((err) => err);
  assert.match((await closed).message, /too large/);
  if (!child.stdout.destroyed) await new Promise((r) => child.once('close', r));
  assert.equal(told, 1);
});
test('stuck, it is stopped', async () => {
  mdm.use(fake('stuck'));
  const own = path.join(dir, 'own');
  fs.mkdirSync(own);
  await assert.rejects(
    mdm.download(`${base}/x`, own, { userAgent: 'test', allowPrivate: true, stallMs: 1500 }),
    /got stuck/
  );
});

test('the size limit stops it too, without a second try', async () => {
  mdm.use(fake('ok'));
  await assert.rejects(get({ mdmFrom: 1000, maxBytes: 1000 }), (err) => err.status === 413);
});

test('the proxy: its password, private addresses, and nothing left open after it closes', async () => {
  const ask = (proxy, { password = proxy.password, target = `${base}/x`, method = 'GET' } = {}) =>
    new Promise((resolve, reject) => {
      const at = new URL(proxy.url);
      const login = Buffer.from(`${at.username}:${password}`).toString('base64');
      const req = http.request({
        host: at.hostname,
        port: at.port,
        method,
        path: target,
        headers: { 'proxy-authorization': `Basic ${login}` },
      });
      req.on('response', (res) => resolve({ status: res.statusCode, res: res.resume() }));
      req.on('connect', (res, socket) => resolve({ status: res.statusCode, socket }));
      req.on('error', reject);
      req.end();
    });
  const authority = new URL(base).host;

  const open = await startGuardProxy({ allowPrivate: true });
  assert.equal((await ask(open)).status, 200);
  assert.equal((await ask(open, { password: 'wrong' })).status, 407);
  assert.equal((await ask(open, { password: 'wrong', method: 'CONNECT', target: authority })).status, 407);
  const tunnel = await ask(open, { method: 'CONNECT', target: authority });
  assert.equal(tunnel.status, 200);
  const closed = new Promise((resolve) => tunnel.socket.on('close', resolve));
  tunnel.socket.on('error', () => {});
  open.close();
  await closed;
  await assert.rejects(ask(open));

  const guarded = await startGuardProxy();
  try {
    assert.equal(guarded.refusal(), null);
    assert.equal((await ask(guarded)).status, 403);
    for (const target of [authority, '169.254.169.254:80', '[::1]:80', '[::ffff:127.0.0.1]:80', '2130706433:80']) {
      assert.equal((await ask(guarded, { method: 'CONNECT', target })).status, 403, target);
    }
    assert.match(guarded.refusal().message, /private or internal|ambiguous/);
  } finally {
    guarded.close();
  }
  assert.deepEqual(parseAuthority('cdn.modrinth.com:443'), { host: 'cdn.modrinth.com', port: 443 });
  for (const bad of ['', 'host', 'host:0', 'host:99999', 'a@b:80', 'a/b:80']) assert.equal(parseAuthority(bad), null);
});
