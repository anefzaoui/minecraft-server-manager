'use strict';

// The server image up to release 2026.12.2: a new server starts on a current copy
// of it, and the new settings that would break the panel never reach it.

const app = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db');
const connect = require('../src/docker/connect');
const images = require('../src/docker/images');
const servers = require('../src/services/servers');

const DAY = 24 * 60 * 60 * 1000;

/** A stand-in daemon with one local image (or none) that records pulls. */
function fakeDaemon(t, { created, pullFails = false }) {
  const pulls = [];
  const docker = connect.getDocker();
  t.mock.method(docker, 'getImage', () => ({
    inspect: async () => {
      if (!created) throw Object.assign(new Error('no such image'), { statusCode: 404 });
      return { Id: 'sha256:local', Created: created };
    },
  }));
  t.mock.method(docker, 'pull', (ref, cb) => {
    pulls.push(ref);
    if (pullFails) cb(new Error('registry unreachable'));
    else cb(null, {});
  });
  t.mock.method(docker.modem, 'followProgress', (_stream, done) => done(null));
  return pulls;
}

test('a new server pulls again when the local image is more than a week old', async (t) => {
  const pulls = fakeDaemon(t, { created: new Date(Date.now() - 30 * DAY).toISOString() });
  await images.ensureRecentImage('repo:java21');
  assert.deepEqual(pulls, ['repo:java21']);
});

test('a recent local image is used as it is', async (t) => {
  const pulls = fakeDaemon(t, { created: new Date(Date.now() - 2 * DAY).toISOString() });
  await images.ensureRecentImage('repo:java21');
  assert.deepEqual(pulls, []);
});

test('an old local image still serves when the registry is unreachable, a missing one does not', async (t) => {
  fakeDaemon(t, { created: new Date(Date.now() - 30 * DAY).toISOString(), pullFails: true });
  await images.ensureRecentImage('repo:java21');
  t.mock.restoreAll();
  fakeDaemon(t, { created: null, pullFails: true });
  await assert.rejects(images.ensureRecentImage('repo:java21'), /registry unreachable/);
});

test('settings that would empty the config folder or replace the runner never reach the container', () => {
  const id = app.seedServer('srv_env');
  const extra = { REMOVE_OLD_CONFIGS: 'true', SERVER_RUNNER: '/data/x', MOTD: 'hi' };
  db.run('UPDATE servers SET env_json = ? WHERE id = ?', JSON.stringify(extra), id);
  const { env } = servers.previewServerSpec(id);
  assert.equal(env.REMOVE_OLD_CONFIGS, undefined);
  assert.equal(env.SERVER_RUNNER, undefined);
  assert.equal(env.MOTD, 'hi');
});
