'use strict';

// A server somebody turned off stays off, whatever its exit code looks like and
// however often the panel restarts. One that crashed comes back. The intent is
// kept with the server (servers.stay_off). Docker is a stand-in here.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
require('../src/db/migrate').migrate();
const db = require('../src/db');
require('../src/docker/logs').fetchLogs = async () => '';

const containers = require('../src/docker/containers');
// Docker's own answer after a Force Stop: exit code 137, which reads as a crash.
let docker = { exists: true, status: 'running' };
const dead = () => (docker = { exists: true, status: 'crashed', exitCode: 137, finishedAt: new Date().toISOString() });
let fail = null;
const act = (then) => async () => {
  if (fail) throw fail;
  then();
};
containers.inspectStatus = async () => docker;
containers.killContainer = act(dead);
containers.stopContainer = act(dead);
containers.startContainer = act(() => (docker = { exists: true, status: 'running' }));
containers.ensureOwnership = async () => {};

const servers = require('../src/services/servers');
const { handleEvent } = require('../src/docker/watcher');
const row = (id) => db.get('SELECT * FROM servers WHERE id = ?', id);

let port = 27100;
function up(id) {
  port += 2;
  db.run(
    `INSERT INTO servers (id, display_name, type, mc_version, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status, auto_restart)
     VALUES (?, ?, 'PAPER', '1.21.4', ?, ?, 'x', 1024, 1536, 'running', 1)`,
    id,
    id,
    port,
    port + 1
  );
  docker = { exists: true, status: 'running' };
  return id;
}

/** What the panel does when it comes up: read the statuses, then bring back what crashed. */
async function comesBackAtBoot(id) {
  await servers.refreshStatuses({ boot: true });
  return servers.wantsCrashRestart(row(id), row(id).status);
}
const forgetHistory = (id) => db.run('DELETE FROM events WHERE server_id = ?', id);

for (const [name, off] of [
  ['Force Stop', 'killServer'],
  ['Stop', 'stopServer'],
]) {
  test(`${name}: off after a panel restart, also once its history was cleaned up`, async () => {
    const id = up(`srv_off_${off}`);
    await servers[off](id, { actor: 'tester' });
    assert.equal(await comesBackAtBoot(id), false);
    forgetHistory(id);
    assert.equal(await comesBackAtBoot(id), false, 'nothing but the exit code is left');
    assert.equal(row(id).status, 'stopped', 'and it does not read as crashed');
  });

  test(`${name}: the panel goes down before it saw the end of it`, async (t) => {
    const id = up(`srv_cut_${off}`);
    t.mock.method(containers, off === 'killServer' ? 'killContainer' : 'stopContainer', () => {
      dead();
      return new Promise(() => {}); // the panel never gets to the line after this
    });
    void servers[off](id, { actor: 'tester' });
    await new Promise((done) => setImmediate(done));
    assert.equal(row(id).status, 'running', 'the panel still thinks it runs');
    assert.equal(await comesBackAtBoot(id), false);
    assert.equal(row(id).status, 'stopped');
  });

  test(`${name}: when it fails, the server still counts as on`, async () => {
    const id = up(`srv_fail_${off}`);
    fail = new Error('Docker did not answer.');
    await assert.rejects(servers[off](id, { actor: 'tester' }));
    fail = null;
    assert.equal(row(id).stay_off, 0);
  });
}

test('a crash while the panel was down brings the server back, also after an earlier stop and start', async () => {
  const id = up('srv_crash');
  dead();
  assert.equal(await comesBackAtBoot(id), true);

  await servers.killServer(id, { actor: 'tester' });
  assert.equal(row(id).stay_off, 1);
  await servers.startServer(id, { actor: 'tester' });
  assert.equal(row(id).stay_off, 0, 'a start takes it back');
  forgetHistory(id);
  dead();
  assert.equal(await comesBackAtBoot(id), true);
});

test('a restart is not a stop: cut off halfway, the server still comes back', async (t) => {
  const id = up('srv_restart');
  t.mock.method(containers, 'stopContainer', () => {
    dead();
    return new Promise(() => {});
  });
  void servers.restartServer(id, { actor: 'tester' });
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(docker.status, 'crashed', 'it got as far as the stop');
  assert.equal(await comesBackAtBoot(id), true);
});

test('a stop that ended with an error code is a crash in the history, and still a stop', async () => {
  const id = up('srv_bad_end');
  await servers.stopServer(id, { actor: 'tester' });
  await handleEvent({ Action: 'die', Actor: { Attributes: { [containers.LABEL]: id, exitCode: '255' } } });
  assert.equal(row(id).status, 'crashed');
  assert.equal(await comesBackAtBoot(id), false);
});

test('stopped or started from outside the panel', async () => {
  const id = up('srv_outside');
  const say = (Action, exitCode) =>
    handleEvent({ Action, Actor: { Attributes: { [containers.LABEL]: id, ...(exitCode ? { exitCode } : {}) } } });
  await say('die', '143');
  assert.equal(row(id).stay_off, 1, 'docker stop is a stop');
  await say('start');
  assert.equal(row(id).stay_off, 0);
  db.run('UPDATE servers SET stay_off = 1 WHERE id = ?', id);
  await servers.refreshStatuses({ boot: true });
  assert.equal(row(id).stay_off, 0, 'it was started while the panel was down');
});

test('the update marks servers that were turned off before it, and only those', () => {
  const old = new DatabaseSync(':memory:');
  old.exec(`CREATE TABLE servers (id TEXT, status TEXT);
    CREATE TABLE events (id INTEGER PRIMARY KEY, server_id TEXT, type TEXT);
    INSERT INTO servers VALUES ('killed', 'crashed'), ('crashed', 'crashed'), ('again', 'running'), ('new', 'stopped');
    INSERT INTO events (server_id, type) VALUES ('killed', 'started'), ('killed', 'killed'), ('killed', 'login'),
      ('crashed', 'stopped'), ('crashed', 'started'), ('crashed', 'crashed'), ('again', 'killed'), ('again', 'started');`);
  require('../src/db/migrations/044_stay_off').up(old);
  assert.deepEqual(
    old
      .prepare('SELECT id, status, stay_off FROM servers')
      .all()
      .map((r) => Object.values(r).join(' ')),
    ['killed stopped 1', 'crashed crashed 0', 'again running 0', 'new stopped 0']
  );
  old.close();
});
