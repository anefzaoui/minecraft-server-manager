'use strict';

// Whatever moment the panel dies at while a world is installed, the next start
// must leave the server with one whole world (#146): the old one or the new one,
// never parts of both, and never the old Nether next to the new Overworld.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { migrate } = require('../src/db/migrate');
migrate();
const { dataPath } = require('../src/storage/pathGuard');
const { ensureDataRoot } = require('../src/storage/dataRoot');
const worldSwap = require('../src/storage/worldSwap');

ensureDataRoot();
const NAMES = ['world', 'world_nether', 'world_the_end'];
const write = (dir, content) => {
  fs.mkdirSync(path.join(dir, 'region'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'level.dat'), content);
  fs.writeFileSync(path.join(dir, 'region', 'r.0.0.mca'), content);
};
/** { world: 'old', world_nether: 'old' }: what each folder holds, and nothing else. */
function state(server) {
  const out = {};
  for (const name of fs.readdirSync(server)) {
    if (name === 'server.properties') continue;
    out[name] = fs.existsSync(path.join(server, name, 'level.dat'))
      ? fs.readFileSync(path.join(server, name, 'level.dat'), 'utf8')
      : 'something else';
  }
  return out;
}
let n = 0;
function seed(oldNames, newNames) {
  const server = dataPath('servers', `srv_swap${++n}`);
  fs.mkdirSync(server, { recursive: true });
  fs.writeFileSync(path.join(server, 'server.properties'), '');
  for (const name of oldNames) write(path.join(server, name), 'old');
  const install = worldSwap.openInstall(server);
  for (const name of newNames) write(path.join(install.fresh, name), 'new');
  return { server, install };
}
const all = (names, content) => Object.fromEntries(names.map((name) => [name, content]));

/** Run `fn` with the step-th change to the disk, and every one after it, never happening. */
function dieAt(step, fn) {
  const real = { renameSync: fs.renameSync, rmSync: fs.rmSync, writeFileSync: fs.writeFileSync };
  let count = 0;
  for (const op of Object.keys(real)) {
    fs[op] = (...args) => {
      if (++count >= step) throw new Error('the panel died here');
      return real[op](...args);
    };
  }
  try {
    fn();
    return false;
  } catch (err) {
    if (err.message !== 'the panel died here') throw err;
    return true;
  } finally {
    Object.assign(fs, real);
  }
}

const cases = [
  ['a world with every dimension over one like it', NAMES, NAMES],
  ['a world of one folder over one with a Nether and an End', NAMES, ['world']],
  ['a world with dimensions over one of one folder', ['world'], NAMES],
  ['a world on a server that has none', [], NAMES],
];
for (const [what, oldNames, newNames] of cases) {
  test(`${what}: every cut-off ends with one whole world`, () => {
    for (let step = 1; ; step++) {
      assert.ok(step < 40, 'the swap should end within 40 changes to the disk');
      const { server, install } = seed(oldNames, newNames);
      const died = dieAt(step, () => worldSwap.swapIn(install.dir, NAMES));
      ensureDataRoot(); // the next start
      const now = state(server);
      const before = all(oldNames, 'old');
      const after = all(newNames, 'new');
      const whole = [before, after].some((want) => JSON.stringify(want) === JSON.stringify(now));
      assert.ok(whole, `cut off at change ${step}: ${JSON.stringify(now)}`);
      if (!died) {
        assert.deepEqual(now, after);
        break;
      }
    }
  });
}

test('a swap that fails puts the old world back, and the next start leaves it alone', () => {
  const { server, install } = seed(NAMES, NAMES);
  const real = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === path.join(server, 'world_the_end') && from.includes(`${path.sep}new${path.sep}`))
      throw new Error('locked');
    return real(from, to);
  };
  try {
    assert.throws(() => worldSwap.swapIn(install.dir, NAMES), /locked/);
  } finally {
    fs.renameSync = real;
  }
  ensureDataRoot();
  assert.deepEqual(state(server), all(NAMES, 'old'));
});

test('an install that can be neither finished nor undone keeps the old world on disk', async () => {
  const { server, install } = seed(NAMES, NAMES);
  dieAt(5, () => worldSwap.swapIn(install.dir, NAMES)); // the undo fails too
  await worldSwap.closeInstall(install.dir);
  assert.ok(fs.existsSync(path.join(install.dir, 'old', 'world', 'level.dat')));
  ensureDataRoot();
  assert.deepEqual(state(server), all(NAMES, 'new'));
});

test('a server that made a new world in between keeps every copy, and its owner is told', () => {
  const { server, install } = seed(['world'], ['world']);
  dieAt(4, () => worldSwap.swapIn(install.dir, NAMES)); // the old world is away, the new one not in yet
  assert.ok(!fs.existsSync(path.join(server, 'world')));
  write(path.join(server, 'world'), 'made since');
  const notices = ensureDataRoot();
  const mine = notices.filter((notice) => notice.serverId === path.basename(server));
  assert.equal(mine.length, 1);
  assert.equal(mine[0].type, 'backup-warning');
  const { kept } = mine[0].details;
  assert.equal(state(server).world, 'made since');
  assert.deepEqual(state(path.join(server, kept, 'old')), { world: 'old' });
  assert.deepEqual(state(path.join(server, kept, 'new')), { world: 'new' });
});
