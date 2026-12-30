'use strict';

// Java comes with the server image. A server whose image is from before a critical Java
// fix is told so whatever its update policy is, until it is rebuilt on a fixed image.

const app = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db');
const images = require('../src/docker/images');
const containers = require('../src/docker/containers');
const advisory = require('../src/config/javaAdvisory');

const DAY = 24 * 60 * 60 * 1000;
const fixed = Date.parse(advisory.fixedSince);
const builtAt = { old: fixed - 30 * DAY, older: fixed - 60 * DAY, new: fixed + 5 * DAY, newer: fixed + 9 * DAY };
let onHost = 'old'; // image the container was built from
let latest = 'new'; // image the tag points to
images.pullImage = async () => {};
images.imageId = async () => latest;
images.imageBuiltAt = async (id) => builtAt[id] ?? NaN;
containers.inspectStatus = async () => ({ exists: true, status: 'exited', imageId: onHost });
const checker = require('../src/updates/checker');

const ID = 'srv_java';
let cookie;

test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
  app.seedServer(ID);
  db.run("UPDATE servers SET container_id = 'c1', mc_version = 'LATEST', update_policy = 'manual' WHERE id = ?", ID);
});
test.after(() => app.stop());

const check = async (from, to) => {
  [onHost, latest] = [from, to];
  return checker.checkAll({ actor: 'tester' });
};
const overview = async (as = cookie) =>
  (await app.req('GET', `/servers/${ID}`, { cookie: as, headers: { Accept: 'text/html' } })).text;

test('a server on the manual policy is told, on the Updates page, in the count and on its Overview', async () => {
  const findings = await check('old', 'new');
  assert.equal(findings.length, 1);
  assert.equal(checker.countOutdated(), 1);
  assert.equal(checker.listOutdated()[0].security, advisory.id);
  assert.match(await overview(), new RegExp(`data-java-fix="${ID}"`));
  const page = (await app.req('GET', '/updates', { cookie, headers: { Accept: 'text/html' } })).text;
  assert.match(page, /Java security fix/);
});

test('ignoring that update silences it, a newer image brings it back', async () => {
  checker.setUpdateIgnored('image', ID, { ignore: true });
  assert.equal(checker.countOutdated(), 0);
  assert.doesNotMatch(await overview(), /data-java-fix/);
  assert.equal((await check('old', 'newer')).length, 1);
  assert.match(await overview(), /data-java-fix/);
});

test('someone who cannot change the server is not shown the notice', async () => {
  const body = { username: 'vera', password: 'supersecret123', role: 'viewer' };
  await app.req('POST', '/api/users', { cookie, body });
  const r = await app.req('POST', '/login', { body });
  const viewer = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  const page = await overview(viewer);
  assert.match(page, /Test Server/);
  assert.doesNotMatch(page, /data-java-fix/);
});

test('an ordinary image update stays quiet on the manual policy', async () => {
  for (const [from, to] of [
    ['new', 'newer'],
    ['older', 'old'],
    ['gone', 'newer'],
  ]) {
    assert.deepEqual(await check(from, to), [], `${from} to ${to}`);
    assert.equal(checker.countOutdated(), 0);
    assert.equal(checker.pendingJavaFix(ID), null);
  }
});

test('rebuilding the server ends the notice at once, without another check', async () => {
  await check('old', 'newer');
  assert.ok(checker.pendingJavaFix(ID));
  images.ensureImage = async () => {};
  for (const fn of ['stopContainer', 'removeContainer', 'startContainer', 'chownDataDir'])
    containers[fn] = async () => {};
  containers.createContainer = async () => 'c2';
  await require('../src/services/servers').recreateServer(ID, { actor: 'tester' });
  assert.equal(checker.pendingJavaFix(ID), null);
  assert.equal(checker.countOutdated(), 0);
});
