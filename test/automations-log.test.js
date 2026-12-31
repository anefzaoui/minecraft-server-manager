'use strict';

// From a line in the server's log to an automation, through the real log reader.
// Fabric, Forge, NeoForge and Vanilla write one kind of line, Paper, Purpur and
// Spigot another; a join has to count in both.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
require('../src/db/migrate').migrate();
const db = require('../src/db');
const logs = require('../src/docker/logs');
const containers = require('../src/docker/containers');

const stream = new PassThrough();
logs.followLogs = async () => ({ stream, stop: () => stream.destroy() });
logs.fetchLogs = async () => '';

const given = [];
let onGive = () => {};
containers.inspectStatus = async () => ({ exists: true, status: 'running' });
containers.execCaptureChecked = async (id, args) => {
  if (args[2] === 'give') {
    given.push(args[3]);
    onGive(args[3]);
  }
  return { stdout: '', exitCode: 0 };
};

const ingest = require('../src/analytics/ingest');
const automations = require('../src/automations');
const engine = require('../src/automations/engine');

const ID = 'srv_autolog';
let second = 0;
const write = (rest) => {
  second += 1;
  stream.write(`2026-03-15T12:00:${String(second).padStart(2, '0')}.000Z ${rest}\n`);
};

/** Write the lines, then a join that is always read. When that one got its bread, the others had their turn. */
async function readThrough(lines, last) {
  const done = new Promise((resolve) => (onGive = (name) => name === last && resolve(undefined)));
  for (const line of lines) write(line);
  write(`[12:00:30] [Server thread/INFO]: ${last} joined the game`);
  await done;
}

test.before(async () => {
  engine.configure({ joinDelayMs: 0, joinRetryMs: [] });
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status)
     VALUES (?, 'Log', 'PAPER', 25787, 26787, 'x', 1024, 1536, 'running')`,
    ID
  );
  const admin = await require('../src/services/auth').createUser(
    { username: 'boss', password: 'bosspassword1', role: 'admin' },
    { actor: 'test' }
  );
  automations.create(ID, { event: 'player-join', action: 'command', command: 'give {player} bread' }, admin);
  await ingest.startIngest();
});

test.after(() => ingest.stopIngest());

test('a join written the Vanilla, Fabric and Forge way sets an automation off', async () => {
  await readThrough(
    [
      '[12:00:01] [Server thread/INFO]: Fay joined the game',
      '[12:00:02] [Server thread/INFO] [minecraft/MinecraftServer]: Nell joined the game',
    ],
    'Last1'
  );
  assert.deepEqual(given.splice(0), ['Fay', 'Nell', 'Last1']);
});

test('a join written the Paper, Purpur and Spigot way sets an automation off', async () => {
  await readThrough(['[12:00:03 INFO]: Pip joined the game'], 'Last2');
  assert.deepEqual(given.splice(0), ['Pip', 'Last2']);
});
