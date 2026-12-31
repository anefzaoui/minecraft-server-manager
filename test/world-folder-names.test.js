'use strict';

// The folder names a server uses, and the paths the panel builds from them.

const app = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../src/db');
const config = require('../src/config');
const auth = require('../src/services/auth');
const worlds = require('../src/services/worlds');
const { getServer } = require('../src/services/servers');
const { dataPath, PathEscapeError } = require('../src/storage/pathGuard');
const { readZipIndex } = require('../src/utils/zip');

const A = 'srv_own';
const B = 'srv_other';
let cookie;

const at = (...parts) => path.join(config.dataDir, ...parts);
const put = (rel, text = 'x') => {
  fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
  fs.writeFileSync(at(rel), text);
};

test.before(async () => {
  await app.start();
  await app.adminCookie();
  await auth.createUser({ username: 'op', password: 'operatorpass123', role: 'operator' }, { actor: 'test' });
  const r = await app.req('POST', '/login', { body: { username: 'op', password: 'operatorpass123' } });
  cookie = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  app.seedServer(A);
  app.seedServer(B);
  put(`servers/${A}/world/level.dat`);
  put(`servers/${B}/world/level.dat`);
  put(`servers/${B}/config/other.toml`, 'x');
  put('backups/_panel/copy.db');
});
test.after(() => app.stop());

/** The names in a blueprint exported from server A, world included. */
async function exported() {
  const made = await app.req('POST', '/api/blueprints/export', { cookie, body: { serverId: A, includeWorld: true } });
  if (made.status !== 201) return { status: made.status, names: [] };
  const row = db.get('SELECT rel_path FROM blueprints ORDER BY rowid DESC LIMIT 1');
  const { entries } = await readZipIndex(at(row.rel_path), { textEntry: () => false });
  return { status: 201, names: entries.map((e) => e.name) };
}

const OTHER = /\.db|_panel|srv_|other\.toml|\.\./;

for (const level of ['../..', '../../backups/_panel', `../${B}/world`, '..', '.', 'world/../..', '..\\..']) {
  test(`world name ${level} falls back to the default`, async () => {
    const saved = await app.req('POST', `/api/servers/${A}/files/write`, {
      cookie,
      // A backslash is written twice in this file, or the game leaves it out.
      body: { path: 'server.properties', content: `level-name=${level.replaceAll('\\', '\\\\')}\n` },
    });
    assert.equal(saved.status, 200);
    assert.equal(worlds.activeLevelName(getServer(A)), 'world');
    const { status, names } = await exported();
    assert.equal(status, 201);
    assert.ok(names.includes('payload/world/world/level.dat'), names.join(', '));
    assert.deepEqual(
      names.filter((n) => OTHER.test(n)),
      []
    );
  });
}

test('a world in a folder inside the server keeps its name', () => {
  for (const name of ['my world', 'worlds/main', '..hidden']) {
    fs.writeFileSync(at(`servers/${A}/server.properties`), `level-name=${name}\n`);
    assert.equal(worlds.activeLevelName(getServer(A)), name);
  }
  fs.writeFileSync(at(`servers/${A}/server.properties`), '');
});

test('a linked folder is not part of an export', async () => {
  // A junction needs no special rights on Windows; elsewhere the type is ignored.
  for (const [link, target] of [
    ['config', at('servers', B, 'config')],
    ['world_nether', at('backups', '_panel')],
  ]) {
    const abs = at('servers', A, link);
    fs.symlinkSync(target, abs, 'junction');
    try {
      const { names } = await exported();
      assert.deepEqual(
        names.filter((n) => /other\.toml|copy\.db/.test(n)),
        [],
        link
      );
    } finally {
      fs.unlinkSync(abs);
    }
  }
});

test("dataPath keeps a server's path in that server's folder", () => {
  for (const rel of [`../${B}/world`, '../../panel.db', '..'])
    assert.throws(() => dataPath('servers', A, rel), PathEscapeError, rel);
  assert.equal(dataPath('servers', A, 'world', 'level.dat'), at('servers', A, 'world', 'level.dat'));
  assert.equal(dataPath('servers', A), at('servers', A));
});

test('a server folder that was deleted can be used again', () => {
  const id = 'srv_again';
  put(`servers/${id}/server.properties`);
  dataPath('servers', id, 'server.properties'); // the panel has seen the folder
  fs.rmSync(at('servers', id), { recursive: true });

  const file = dataPath('servers', id, 'crash-reports', 'a.txt');
  assert.equal(file, at('servers', id, 'crash-reports', 'a.txt'));
  assert.throws(() => dataPath('servers', id, '..', A), PathEscapeError);

  put(`servers/${id}/crash-reports/a.txt`);
  assert.equal(dataPath('servers', id, 'crash-reports', 'a.txt'), file);
});
