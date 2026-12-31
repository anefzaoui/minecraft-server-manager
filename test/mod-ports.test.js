'use strict';

// Which installed mods need a port of their own, and which one (services/modPorts.js).

const app = require('./helpers/app');
const { dir } = require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../src/db');
const ports = require('../src/services/ports');
const { neededPorts, portInAddress } = require('../src/services/modPorts');
const [voice] = require('../src/config/mod-ports');

const ID = 'srv_voice';
const file = (rel, text = 'x') => {
  const abs = path.join(dir, 'servers', ID, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
};
const needed = (extraPorts = []) => neededPorts({ id: ID, extraPorts });

test.before(app.start);
test.after(app.stop);
test.beforeEach((t) => {
  fs.rmSync(path.join(dir, 'servers', ID), { recursive: true, force: true });
  ports.clearPortCache();
  t.mock.method(ports, 'probe', async () => true);
});

test('the jar names Simple Voice Chat ships under are known, its add-ons are not', () => {
  for (const jar of [
    'voicechat-bukkit-2.6.28.jar',
    'voicechat-fabric-2.6.28+26.4.1.jar',
    'voicechat-neoforge-2.6.28+26.4.1.jar',
    'voicechat-forge-1.20.1-2.5.1.jar',
    'voicechat-quilt-2.6.28+26.3.jar',
  ]) {
    assert.ok(voice.jar.test(jar), jar);
  }
  for (const jar of ['voicechat-interaction-fabric-1.0.jar', 'voicechat-bukkit-2.6.28.jar.disabled', 'sodium-1.jar']) {
    assert.ok(!voice.jar.test(jar), jar);
  }
});

test('nothing installed, or the mod turned off, needs nothing', async () => {
  assert.deepEqual(await needed(), []);
  file('mods/voicechat-fabric-2.6.28+26.4.1.jar.disabled');
  assert.deepEqual(await needed(), []);
});

test('a jar in either folder, a pack’s own included, needs the default port before its first run', async () => {
  file('mods/voicechat-fabric-2.6.28+26.4.1.jar');
  assert.deepEqual(await needed(), [
    { name: 'Simple Voice Chat', hostPort: 24454, containerPort: 24454, protocol: 'udp', config: null, taken: false },
  ]);
});

test("the mod's own config sets the port, on mod and plugin servers", async () => {
  file('plugins/voicechat-bukkit-2.6.28.jar');
  file('plugins/voicechat/voicechat-server.properties', '# port=1\r\nport=24460\r\nbind_address=\r\nvoice_host=\r\n');
  const [need] = await needed();
  assert.deepEqual([need.hostPort, need.containerPort], [24460, 24460]);
  assert.equal(need.config, 'plugins/voicechat/voicechat-server.properties');
});

test('voice_host can send players to another port', async () => {
  file('mods/voicechat-fabric-2.6.28+26.4.1.jar');
  file('config/voicechat/voicechat-server.properties', 'port=24454\nvoice_host=play.example.com:30000\n');
  const [need] = await needed();
  assert.deepEqual([need.hostPort, need.containerPort], [30000, 24454]);
  assert.equal(portInAddress('play.example.com'), null);
  assert.equal(portInAddress('30000'), 30000);
  assert.equal(portInAddress('[2001:db8::1]:30000'), 30000);
  assert.equal(portInAddress('[2001:db8::1]'), null);
});

test('a mod set to share the game port needs no port of its own', async () => {
  file('mods/voicechat-fabric-2.6.28+26.4.1.jar');
  file('config/voicechat/voicechat-server.properties', 'port=-1\n');
  assert.deepEqual(await needed(), []);
});

test("a port another server has is reported as taken, the server's own mapping is not", async () => {
  file('mods/voicechat-fabric-2.6.28+26.4.1.jar');
  const mapping = [{ hostPort: 24454, containerPort: 24454, protocol: 'udp' }];
  app.seedServer('srv_other');
  db.run("UPDATE servers SET extra_ports_json = ? WHERE id = 'srv_other'", JSON.stringify(mapping));
  assert.equal((await needed())[0].taken, true);
  assert.equal((await needed(mapping))[0].taken, false);
});

test('the settings page hands the offers to admins only', async () => {
  app.seedServer(ID);
  file('mods/voicechat-fabric-2.6.28+26.4.1.jar');
  const admin = await app.adminCookie();
  assert.match(
    (await app.req('GET', `/servers/${ID}/settings`, { cookie: admin })).text,
    /data-settings-mod-ports="[^"]*Simple Voice Chat/
  );
  await require('../src/services/auth').createUser(
    { username: 'voiceop', password: 'voiceop-password1', role: 'operator' },
    { actor: 'test' }
  );
  const login = await app.req('POST', '/login', { body: { username: 'voiceop', password: 'voiceop-password1' } });
  const op = (login.setCookie || []).map((c) => c.split(';')[0]).join('; ');
  const page = (await app.req('GET', `/servers/${ID}/settings`, { cookie: op })).text;
  assert.match(page, /id="st-bedrock-port"/, 'an operator can set the Bedrock port');
  assert.doesNotMatch(page, /Simple Voice Chat/);
});
