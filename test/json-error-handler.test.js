'use strict';

// What an API answer says about an error: our own sentences always, a system error's text never.

const h = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const httpError = require('../src/utils/httpError');
const { makeJsonErrorHandler } = require('../src/web/middleware/jsonErrorHandler');

let cookie;
test.before(async () => {
  await h.start();
  cookie = await h.adminCookie();
});
test.after(() => h.stop());

const HIDDEN = 'Something went wrong on the server. Check the panel logs for details.';

function answer(err) {
  let status;
  let body;
  const res = { headersSent: false, status: (s) => ((status = s), res), json: (b) => (body = b) };
  makeJsonErrorHandler('test')(err, { method: 'GET', originalUrl: '/x', path: '/x' }, res, () => {});
  return { status, error: body.error };
}

test('a sentence written for people is shown on a 5xx too', () => {
  const full = 'Not enough disk space for a backup (~2.0 GB needed).';
  assert.deepEqual(answer(httpError(507, full)), { status: 507, error: full });
  assert.deepEqual(answer(httpError(502, 'Modrinth is not responding.')), {
    status: 502,
    error: 'Modrinth is not responding.',
  });
});

test("an unexpected error's own text stays hidden", () => {
  const raw = new Error("ENOENT: no such file or directory, open '/home/me/data/panel.db'");
  assert.deepEqual(answer(raw), { status: 500, error: HIDDEN });
  assert.deepEqual(answer(Object.assign(new Error('SQLITE_BUSY'), { status: 502 })), { status: 502, error: HIDDEN });
});

test('Docker being away is a 503 with a sentence, on every route that needs it', async () => {
  const away = { status: 503, error: 'Docker is not reachable. Is Docker running?' };
  for (const text of ['connect ENOENT //./pipe/docker_engine', 'connect ENOENT /var/run/docker.sock']) {
    assert.deepEqual(answer(new Error(text)), away);
  }
  // A socket proxy by name; another name that can't be found is something else.
  const { DOCKER_HOST } = process.env;
  process.env.DOCKER_HOST = 'tcp://socket-proxy:2375';
  assert.deepEqual(answer(new Error('getaddrinfo ENOTFOUND socket-proxy')), away);
  assert.equal(answer(new Error('getaddrinfo ENOTFOUND example.com')).status, 500);
  process.env.DOCKER_HOST = DOCKER_HOST;
  // A status somebody chose stays.
  assert.equal(answer(httpError(502, 'connect ECONNREFUSED 127.0.0.1:1')).status, 502);

  // The test's Docker address is one where nothing listens.
  const r = await h.req('GET', '/api/docker/networks', { cookie });
  assert.deepEqual([r.status, r.json], [503, { ok: false, error: away.error }]);
});

test('starting a server that was deleted says so', async () => {
  h.seedServer('srv_gone');
  require('../src/db').run("UPDATE servers SET deleted_at = '2026-01-01T00:00:00Z' WHERE id = 'srv_gone'");
  for (const action of ['start', 'stop', 'restart']) {
    assert.equal((await h.req('POST', `/api/servers/srv_gone/${action}`, { cookie })).status, 404, action);
  }
});
