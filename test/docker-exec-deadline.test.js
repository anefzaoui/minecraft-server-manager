'use strict';

// execRaw must give up on a wedged Docker daemon within its timeout even when
// the hang is in creating/starting the exec (not just in the output stream) -
// otherwise every route that runs an rcon-cli command hangs with it.

require('./helpers/env');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/db/migrate').migrate(); // containerRef() reads the servers table

// Stub the Docker client BEFORE containers.js destructures getDocker at load.
const connect = require('../src/docker/connect');
let mode = 'hang-exec';
connect.getDocker = () => ({
  getContainer: () => ({
    exec: async () => {
      if (mode === 'hang-exec') return new Promise(() => {});
      if (mode.startsWith('exit-')) {
        const stream = new EventEmitter();
        stream.destroy = () => {};
        const inspect =
          mode === 'exit-unknown'
            ? async () => Promise.reject(new Error('gone'))
            : async () => ({ ExitCode: Number(mode.slice(5)) });
        return { start: async () => (setImmediate(() => stream.emit('end')), stream), inspect };
      }
      return { start: async () => new Promise(() => {}), inspect: async () => ({ ExitCode: 0 }) };
    },
  }),
  modem: { demuxStream() {} },
});
const containers = require('../src/docker/containers');

test('a daemon that never answers exec creation times out', async () => {
  mode = 'hang-exec';
  const t0 = Date.now();
  await assert.rejects(() => containers.execCapture('srv_x', ['rcon-cli', 'list'], { timeoutMs: 300 }), /timed out/);
  assert.ok(Date.now() - t0 < 2000, 'gave up promptly');
});

test('a daemon that never starts the exec stream times out', async () => {
  mode = 'hang-start';
  const t0 = Date.now();
  await assert.rejects(
    () => containers.execCaptureChecked('srv_x', ['rcon-cli', 'list'], { timeoutMs: 300 }),
    /timed out/
  );
  assert.ok(Date.now() - t0 < 2000, 'gave up promptly');
});

test('a console command that never reached the server is a failure, in words', async () => {
  mode = 'exit-1';
  await assert.rejects(() => containers.execCapture('srv_x', ['rcon-cli', 'save-off']), {
    status: 503,
    message: "The server's console did not answer. If it is still starting, try again in a moment.",
  });
  // The exit code of any other program is its caller's business.
  assert.equal(await containers.execCapture('srv_x', ['cat', '/data/x']), '');
  assert.equal((await containers.execCaptureChecked('srv_x', ['rcon-cli', 'list'])).exitCode, 1);
});

test('a command that ran, or whose exit code is unknown, gives its output', async () => {
  for (const known of ['exit-0', 'exit-unknown']) {
    mode = known;
    assert.equal(await containers.execCapture('srv_x', ['rcon-cli', 'list']), '');
  }
});
