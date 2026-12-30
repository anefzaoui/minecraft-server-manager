'use strict';

// A port can look free when the panel picks it and be busy when Docker binds it (#117): an outgoing
// connection took it meanwhile (Linux hands those 32768-60999), or a program on the host holds it
// where a panel in a container can't see. A server whose ports the panel picked moves to the next
// free ones on its first start; a port a person chose never changes, nor one the server has run on.
//
// Docker and the OS probe are stand-ins; the error texts are what real daemons answer.
const BASE = 41000;
process.env.PORT_GAME_START = String(BASE);
process.env.PORT_BEDROCK_START = '42500';
const P = (n) => BASE + n;
const R = (n) => BASE + n + 1000;

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
require('../src/db/migrate').migrate();
const db = require('../src/db');
const containers = require('../src/docker/containers');
const images = require('../src/docker/images');
const ports = require('../src/services/ports');
const servers = require('../src/services/servers');

const inUse = (port, inner = '25565/tcp') =>
  '(HTTP code 500) server error - failed to set up container networking: driver failed programming external ' +
  'connectivity on endpoint msm-srv_x (2c2c3b3388e9): failed to bind host port for ' +
  `0.0.0.0:${port}:172.17.0.3:${inner}: address already in use `;

/** Docker for one server: `busy` ports can't be bound, whatever the panel's own probe says. */
function mockDocker(t, busy = []) {
  const held = new Set(busy);
  const built = [];
  let exists = false;
  let up = false;
  const docker = { built, held, started: 0, fail: null, isUp: () => up, crash: () => (up = false) };
  t.mock.method(containers, 'inspectStatus', async () => ({ exists, status: up ? 'running' : 'stopped' }));
  t.mock.method(containers, 'removeContainer', async () => {
    exists = false;
    up = false;
  });
  t.mock.method(images, 'ensureImage', async () => {});
  t.mock.method(images, 'ensureRecentImage', async () => {});
  t.mock.method(containers, 'createContainer', async (spec) => {
    built.push(spec.ports);
    exists = true;
    return `cid-${built.length}`;
  });
  t.mock.method(containers, 'startContainer', async () => {
    docker.started++;
    if (docker.fail) throw Object.assign(new Error(docker.fail), { statusCode: 500 });
    const { game, rcon, bedrock } = built.at(-1);
    for (const [port, inner] of [
      [game, '25565/tcp'],
      [rcon, '25575/tcp'],
      [bedrock, '19132/udp'],
    ]) {
      if (held.has(port)) throw Object.assign(new Error(inUse(port, inner)), { statusCode: 500 });
    }
    up = true;
  });
  return docker;
}

const input = (extra = {}) => ({
  name: 'Port test',
  type: 'VANILLA',
  mcVersion: '1.21.1',
  heapMb: 1024,
  containerMemoryMb: 1536,
  autoBackup: false,
  ...extra,
});
const row = (id) => ({
  ...db.get('SELECT port_game, port_rcon, port_bedrock, pending_recreate, status FROM servers WHERE id = ?', id),
});
const onlyId = () => db.get('SELECT id FROM servers').id;
const summaries = (id) =>
  db.all('SELECT summary FROM events WHERE server_id = ? ORDER BY id', id).map((e) => e.summary);

test.beforeEach((t) => {
  db.run('DELETE FROM servers');
  db.run('DELETE FROM events');
  ports.clearPortCache();
  t.mock.method(ports, 'probe', async () => true);
});

test('a port that turns out busy at the first start is swapped for the next free one', async (t) => {
  const docker = mockDocker(t, [P(0)]);
  const server = await servers.createServer(input(), { start: true });
  assert.equal(server.port_game, P(1), 'the caller gets the port the server really runs on');
  assert.deepEqual(row(server.id), {
    port_game: P(1),
    port_rcon: R(1),
    port_bedrock: null,
    pending_recreate: 0,
    status: 'starting',
  });
  assert.deepEqual(docker.built.at(-1), { game: P(1), rcon: R(1), bedrock: null });
  assert.ok(docker.isUp());
  assert.ok(
    summaries(server.id).includes(
      `Port ${P(0)} was already in use on this machine, so the server moved from game port ${P(0)} to ${P(1)} before its first start.`
    ),
    summaries(server.id).join('\n')
  );
});

test('the wizard way: created first, started in a second step, several busy ports in a row', async (t) => {
  const docker = mockDocker(t, [P(0), P(1), R(2)]);
  const { id, port_game: first } = await servers.createServer(input());
  assert.equal(first, P(0));
  await servers.startServer(id);
  assert.equal(row(id).port_game, P(3));
  assert.equal(docker.started, 4);
  assert.ok(docker.isUp());
  assert.ok(
    summaries(id).some((s) => s.startsWith(`Port ${R(2)} was already in use`)),
    'names the port that was busy, also when it is the RCON one'
  );
});

test('a busy Bedrock port moves on its own; the game port stays', async (t) => {
  mockDocker(t, [42500]);
  const { id } = await servers.createServer(input({ withBedrock: true }), { start: true });
  assert.equal(row(id).port_game, P(0));
  assert.equal(row(id).port_bedrock, 42501);
  assert.ok(
    summaries(id).includes(
      'Port 42500 was already in use on this machine, so the server moved from Bedrock port 42500 to 42501 before its first start.'
    ),
    summaries(id).join('\n')
  );
});

test('a port the person chose is never changed: the start fails and says so', async (t) => {
  const docker = mockDocker(t, [P(0)]);
  await assert.rejects(
    servers.createServer(input({ portGame: P(0) }), { start: true }),
    /is already in use on this machine\. Pick another port/
  );
  assert.equal(row(onlyId()).port_game, P(0));
  assert.equal(docker.built.length, 1);
  assert.equal(docker.started, 1);
});

test('a port confirmed on the Game Port card counts as chosen, even when it is the same one', async (t) => {
  const docker = mockDocker(t, [P(0)]);
  const { id } = await servers.createServer(input());
  await servers.changeGamePort(id, P(0));
  await assert.rejects(servers.startServer(id), /is already in use on this machine\. Pick another port/);
  assert.equal(row(id).port_game, P(0));
  assert.equal(docker.built.length, 1);
});

test('a refused change on the Game Port card leaves the ports as picked by the panel', async (t) => {
  mockDocker(t, [P(0)]);
  const { id } = await servers.createServer(input());
  await assert.rejects(servers.changeGamePort(id, 80), /Pick a game port from/);
  await servers.startServer(id);
  assert.equal(row(id).port_game, P(1));
});

test('once a server has run on its port, a later clash does not move it', async (t) => {
  const docker = mockDocker(t);
  const { id } = await servers.createServer(input(), { start: true });
  docker.crash();
  docker.held.add(P(0));
  await assert.rejects(servers.startServer(id), /is already in use on this machine\. Pick another port/);
  assert.equal(row(id).port_game, P(0), 'players already have this address');
});

test('it stops trying after a few ports, and says which port is taken', async (t) => {
  const docker = mockDocker(
    t,
    Array.from({ length: 200 }, (_, n) => P(n))
  );
  await assert.rejects(
    servers.createServer(input(), { start: true }),
    /is already in use on this machine\. Pick another port/
  );
  assert.ok(docker.started > 1 && docker.started <= 11, `${docker.started} starts`);
  assert.deepEqual(docker.built.at(-1).game, row(onlyId()).port_game, 'the row and the container agree');
});

test('any other failure to start changes no port', async (t) => {
  const docker = mockDocker(t);
  docker.fail = '(HTTP code 500) server error - failed to create shim task: exec format error';
  await assert.rejects(servers.createServer(input(), { start: true }), /exec format error/);
  assert.equal(docker.started, 1);
  assert.equal(row(onlyId()).port_game, P(0));
});

test('clashingPort reads which host port Docker could not bind', () => {
  const list = [25575, 26575, null];
  const answers = {
    // Docker 28 (Linux and Docker Desktop), for the RCON port: 25575 is also the port inside the container.
    [inUse(26575, '25575/tcp')]: 26575,
    'driver failed programming external connectivity on endpoint b (6344699237bf): Bind for 0.0.0.0:26575 failed: port is already allocated': 26575,
    'driver failed programming external connectivity on endpoint x (ab12): Error starting userland proxy: listen tcp4 0.0.0.0:25575: bind: address already in use': 25575,
    'Error starting userland proxy: listen tcp6 [::]:25575: bind: address already in use': 25575,
    'Ports are not available: exposing port TCP 0.0.0.0:25575 -> 127.0.0.1:0: listen tcp 0.0.0.0:25575: bind: Only one usage of each socket address (protocol/network address/port) is normally permitted.': 25575,
    // Another port of the same server (an extra mapping, the live map): not one of these.
    [inUse(8100, '25575/tcp')]: null,
    'Bind for 0.0.0.0:257 failed: port is already allocated': null,
    'No such image: itzg/minecraft-server:java21': null,
    'listen tcp4 0.0.0.0:25575: bind: permission denied': null,
  };
  for (const [message, port] of Object.entries(answers)) {
    assert.equal(ports.clashingPort(new Error(message), list), port, message);
  }
  assert.equal(ports.clashingPort(undefined, list), null);
});

test('the wizard sends a port only when the person set one', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'lib', 'portChoice.js'), 'utf8');
  const { chosenPort } = await import(`data:text/javascript,${encodeURIComponent(src)}`);
  assert.equal(chosenPort({ value: '25566', suggested: '25566', touched: false }), undefined, 'left as suggested');
  assert.equal(chosenPort({ value: '25566', suggested: '25566', touched: true }), 25566, 'typed, so it is a choice');
  assert.equal(chosenPort({ value: '25570', suggested: '25566', touched: false }), 25570, 'refilled by the browser');
  assert.equal(chosenPort({ value: ' ', suggested: '25566', touched: true }), undefined, 'emptied');
});
