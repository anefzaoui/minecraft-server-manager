'use strict';

// server.properties is changed the way java.util.Properties reads it. The expected
// values were checked with Java itself.

const app = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { valuesIn, withValue, withoutKeys } = require('../src/utils/javaProperties');
const { dataPath } = require('../src/storage/pathGuard');
const servers = require('../src/services/servers');
const players = require('../src/services/players');
const worlds = require('../src/services/worlds');
const worldControls = require('../src/services/worldControls');
const propertiesFile = require('../src/storage/serverProperties');
const { hasWorld } = require('../src/services/installedVersion');
const db = require('../src/db');

const ID = 'srv_props';
const file = () => dataPath('servers', ID, 'server.properties');
const latin = (text) => Buffer.from(text, 'latin1');
/** What the file is after `change` when it was `before`, one character for each byte. */
async function after(before, change) {
  fs.writeFileSync(file(), latin(before));
  await change();
  return fs.readFileSync(file()).toString('latin1');
}
const pvpOff = () => servers.setServerProperty(ID, 'pvp', 'false', { actor: 'test' });

test.before(() => {
  app.seedServer(ID);
  fs.mkdirSync(dataPath('servers', ID), { recursive: true });
});

test('one value changes, however its line is written', () => {
  for (const [before, now] of [
    ['pvp=true', 'pvp=false'],
    ['pvp = true\n', 'pvp = false\n'],
    ['\tpvp:  true\r\nx=1\r\n', '\tpvp:  false\r\nx=1\r\n'],
    ['pvp true\n', 'pvp false\n'],
    ['pvp\nx=1\n', 'pvp=false\nx=1\n'],
    ['pvp=\n', 'pvp=false\n'],
    ['p\\u0076p=true\n', 'p\\u0076p=false\n'],
    ['pvp=tr\\\n   ue\nx=1\n', 'pvp=false\nx=1\n'],
    ['pvp=true\n#pvp=true\npvp = true\n', 'pvp=true\n#pvp=true\npvp = false\n'],
    ['# pvp=true\\\nx=1\r\n', '# pvp=true\\\nx=1\r\npvp=false\r\n'],
    ['x=1', 'x=1\npvp=false\n'],
    ['x=1\\\n', 'x=1\\\n\npvp=false\n'],
    ['', 'pvp=false\n'],
  ]) {
    assert.equal(withValue(before, 'pvp', 'false'), now);
    assert.equal(valuesIn(now).get('pvp'), 'false');
    assert.equal(withValue(now, 'pvp', 'false'), now, 'the same value again');
  }
  assert.equal(withValue('x=1\n', 'pvp', 'false', { add: false }), 'x=1\n');
});

test('a value comes back as it was given, and is escaped only where it has to be', () => {
  for (const [value, raw] of [
    ['a b=c:d #e!', 'a b=c:d #e!'],
    [' x', '\\ x'],
    ['C:\\new', 'C:\\\\new'],
    ['w\u00f6rld', 'w\\u00f6rld'],
    ['a\nb', 'a\\nb'],
    ['$& $1', '$& $1'],
  ]) {
    const text = withValue('motd = old\n', 'motd', value);
    assert.equal(text, `motd = ${raw}\n`);
    assert.equal(valuesIn(text).get('motd'), value);
  }
  assert.equal(withValue('motd old\n', 'motd', '=x'), 'motd \\=x\n', 'or it would be the sign itself');
});

test('taking a setting out takes all its lines', () => {
  assert.deepEqual(withoutKeys('a=1\r\npvp : x\\\r\n  y\r\n#c\r\npvp=2\r\nb=3', ['pvp', 'gone']), {
    text: 'a=1\r\n#c\r\nb=3',
    removed: ['pvp'],
  });
});

test('World Controls, the whitelist and a cleared setting leave the other bytes alone', async () => {
  const head = '#Minecraft\r\nmotd=caf\xe9 \xa7a\r\n';
  assert.equal(await after(`${head}pvp = true\r\n`, pvpOff), `${head}pvp = false\r\n`);
  assert.equal(
    await after(`${head}white-list: true\r\n`, () => players.setWhitelistEnforced(ID, false, { actor: 'test' })),
    `${head}white-list: false\r\n`
  );
  db.run('UPDATE servers SET env_json = ? WHERE id = ?', JSON.stringify({ DIFFICULTY: 'hard' }), ID);
  assert.equal(
    await after(`${head}difficulty = hard\r\nx=1`, () => servers.updateServer(ID, { env: {} }, { actor: 'test' })),
    `${head}x=1`
  );
});

test('a file in UTF-8 stays in UTF-8, and the same value is not written', async () => {
  const text = Buffer.from('motd=caf\u00e9\npvp=true\n').toString('latin1');
  assert.equal(await after(text, pvpOff), text.replace('true', 'false'));
  const { ino, mtimeMs } = fs.statSync(file());
  pvpOff();
  assert.deepEqual([fs.statSync(file()).ino, fs.statSync(file()).mtimeMs], [ino, mtimeMs]);
});

test('the panel reads what the game reads', async () => {
  fs.writeFileSync(file(), latin('white-list : true\npvp = false\ndifficulty = hard\nlevel-name = my\\ w\\u00f6rld\n'));
  assert.equal(players.getWhitelistEnforced(ID), true);
  assert.equal(worlds.activeLevelName({ id: ID, env: {} }), 'my w\u00f6rld');
  const state = await worldControls.getStateOffline(ID);
  assert.equal(state.difficulty, 'hard');
  assert.equal(state.pvp, false);
});

/** Run `fn` while server.properties is there and can't be read. */
async function locked(code, fn) {
  const real = fs.readFileSync;
  fs.readFileSync = /** @type {any} */ (
    (name, ...rest) => {
      if (String(name) === file()) throw Object.assign(new Error(`${code}: ${name}`), { code });
      return real(name, ...rest);
    }
  );
  try {
    return await fn();
  } finally {
    fs.readFileSync = real;
  }
}
const HELD = { status: 409, message: /can't read server\.properties right now, so it stopped before changing it/ };
const TEXT = 'level-name=mine\nmotd=hello\npvp=true\n';
const world = (name) => dataPath('servers', ID, name, 'level.dat');

for (const code of ['EACCES', 'EBUSY', 'EISDIR']) {
  test(`a file that can't be read (${code}) is never written over`, async () => {
    fs.writeFileSync(file(), TEXT);
    db.run('UPDATE servers SET env_json = ? WHERE id = ?', JSON.stringify({ PVP: 'true' }), ID);
    for (const write of [
      async () => pvpOff(),
      async () => servers.writeServerProperties(ID, 'pvp=false\n', { actor: 'test' }),
      async () => servers.removeServerProperties(ID, ['pvp'], { actor: 'test' }),
      async () => propertiesFile.writeFile(ID, { text: 'pvp=false\n', encoding: 'utf8' }),
      async () => players.setWhitelistEnforced(ID, true, { actor: 'test' }),
    ]) {
      await locked(code, () => assert.rejects(write(), HELD));
      assert.equal(fs.readFileSync(file(), 'utf8'), TEXT);
    }
    assert.equal(servers.getServer(ID).env.PVP, 'true', 'and its variable stays');
  });
}

test("a world action stops when the active world can't be read", async () => {
  const setLevel = (env) => db.run('UPDATE servers SET env_json = ? WHERE id = ?', JSON.stringify(env), ID);
  const all = () => ['mine', 'world', 'other'].map((name) => fs.existsSync(world(name)));
  for (const name of ['mine', 'world', 'other']) {
    fs.mkdirSync(dataPath('servers', ID, name), { recursive: true });
    fs.writeFileSync(world(name), 'x');
  }
  fs.writeFileSync(file(), TEXT);
  // With the name in LEVEL the file is not asked for it, and still written.
  for (const [env, active] of [
    [{}, 'mine'],
    [{ LEVEL: 'world' }, 'world'],
  ]) {
    setLevel(env);
    for (const act of [
      () => worlds.resetWorld(ID, { backup: false, actor: 'test' }),
      () => worlds.renameWorld(ID, active, 'renamed', { actor: 'test' }),
      () => worlds.activateWorld(ID, 'other', { actor: 'test' }),
    ]) {
      await locked('EBUSY', () => assert.rejects(act(), HELD));
      assert.deepEqual(all(), [true, true, true]);
      assert.equal(fs.readFileSync(file(), 'utf8'), TEXT);
      assert.deepEqual(servers.getServer(ID).env, env);
    }
  }
  setLevel({});
  await locked('EBUSY', () => assert.rejects(worlds.deleteServerWorld(ID, 'mine', { actor: 'test' }), HELD));
  await locked('EBUSY', () => assert.rejects(worlds.worldToReplace(ID), HELD));
  assert.deepEqual(all(), [true, true, true]);
});

test("pages still open when the file can't be read, and no file is still a fresh server", async () => {
  fs.writeFileSync(file(), TEXT);
  await locked('EACCES', async () => {
    assert.equal(worlds.shownLevelName({ id: ID, env: {} }), 'world');
    assert.equal((await worlds.listServerWorlds(ID)).length, 3);
    assert.equal((await worldControls.getStateOffline(ID)).pvp, true);
    assert.equal(hasWorld(servers.getServer(ID)), true, 'there may be a world to protect');
  });
  fs.rmSync(file());
  assert.equal(worlds.activeLevelName({ id: ID, env: {} }), 'world');
  pvpOff();
  assert.equal(fs.readFileSync(file(), 'utf8'), 'pvp=false\n');
});
