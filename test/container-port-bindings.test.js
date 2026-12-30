'use strict';

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { portBindings } = require('../src/docker/containers');

const ROOT = path.resolve(__dirname, '..');

test('without GAME_BIND_HOST every binding leaves HostIp to the Docker daemon', () => {
  const b = portBindings({ game: 25566, rcon: 26566, bedrock: 19133 }, [{ container: '8100/tcp', host: 8123 }], '');
  assert.deepEqual(b, {
    '25565/tcp': [{ HostPort: '25566' }],
    '25565/udp': [{ HostPort: '25566' }],
    '25575/tcp': [{ HostPort: '26566' }],
    '19132/udp': [{ HostPort: '19133' }],
    '8100/tcp': [{ HostPort: '8123' }],
  });
});

test('GAME_BIND_HOST goes on the player ports only, never on RCON or BlueMap', () => {
  const b = portBindings(
    { game: 25566, rcon: 26566, bedrock: 19133 },
    [{ container: '8100/tcp', host: 8123 }],
    '0.0.0.0'
  );
  assert.deepEqual(b['25565/tcp'], [{ HostIp: '0.0.0.0', HostPort: '25566' }]);
  assert.deepEqual(b['25565/udp'], [{ HostIp: '0.0.0.0', HostPort: '25566' }]);
  assert.deepEqual(b['19132/udp'], [{ HostIp: '0.0.0.0', HostPort: '19133' }]);
  assert.deepEqual(b['25575/tcp'], [{ HostPort: '26566' }]);
  assert.deepEqual(b['8100/tcp'], [{ HostPort: '8123' }]);
});

test('an admin-added (public) extra port follows GAME_BIND_HOST, like the game port', () => {
  const extras = [
    { container: '8100/tcp', host: 8123 },
    { container: '24454/udp', host: 24454, public: true },
  ];
  const b = portBindings({ game: 25566, rcon: 26566 }, extras, '0.0.0.0');
  assert.deepEqual(b['24454/udp'], [{ HostIp: '0.0.0.0', HostPort: '24454' }]);
  assert.deepEqual(b['8100/tcp'], [{ HostPort: '8123' }]);
  assert.deepEqual(portBindings({ game: 25566, rcon: 26566 }, extras, '')['24454/udp'], [{ HostPort: '24454' }]);
});

test('no Bedrock port means no Bedrock binding', () => {
  const b = portBindings({ game: 25565, rcon: 26565, bedrock: null }, [], '0.0.0.0');
  assert.deepEqual(Object.keys(b).sort(), ['25565/tcp', '25565/udp', '25575/tcp']);
});

function loadConfig(value) {
  return spawnSync(
    process.execPath,
    ['-e', "console.log(JSON.stringify(require('./src/config').ports.gameBindHost))"],
    {
      cwd: ROOT,
      env: { ...process.env, SESSION_SECRET: 'valid-session-secret-abcdef123456', GAME_BIND_HOST: value },
      encoding: 'utf8',
    }
  );
}

test('GAME_BIND_HOST accepts IPv4 and IPv6 literals and defaults to blank', () => {
  assert.equal(loadConfig('').stdout.trim(), '""');
  assert.equal(loadConfig(' 0.0.0.0 ').stdout.trim(), '"0.0.0.0"');
  assert.equal(loadConfig('::').stdout.trim(), '"::"');
});

test('a GAME_BIND_HOST that is not an IP address fails fast with a clear message', () => {
  const res = loadConfig('mc.example.com');
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /GAME_BIND_HOST must be an IP address/);
});
