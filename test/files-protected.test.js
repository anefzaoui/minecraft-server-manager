'use strict';

// The global file manager is rooted at the data folder, where the panel keeps its
// database and its secrets key. No action may read, copy out, replace or create them.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { migrate } = require('../src/db/migrate');
migrate();
const config = require('../src/config');
const files = require('../src/services/files');

const at = (...p) => path.join(config.dataDir, ...p);
const refused = { status: 403 };

test.before(() => {
  fs.mkdirSync(at('box'), { recursive: true });
  fs.mkdirSync(at('.hidden'), { recursive: true });
  fs.writeFileSync(at('.hidden', 'inside.txt'), 'needle');
  fs.writeFileSync(at('.session-secret'), 'original');
  fs.writeFileSync(at('note.txt'), 'x');
  fs.writeFileSync(at('box', 'panel.db-journal'), 'x');
});

test('panel files cannot be copied out to where they could be downloaded', async () => {
  await assert.rejects(files.copy(null, 'panel.db', 'box'), refused);
  await assert.rejects(files.copy(null, '.session-secret', 'box'), refused);
  assert.deepEqual(fs.readdirSync(at('box')), ['panel.db-journal']);
});

test('nothing can be put in the place of a panel file', async () => {
  await assert.rejects(files.rename(null, 'note.txt', 'panel.db-journal'), refused);
  await assert.rejects(files.move(null, 'box/panel.db-journal', ''), refused);
  await assert.rejects(files.copy(null, 'box/panel.db-journal', ''), refused);
  await assert.rejects(files.mkdir(null, '.new-hidden'), refused);
  fs.writeFileSync(at('upload.tmp'), 'attacker');
  await assert.rejects(files.acceptUpload(null, '', at('upload.tmp'), '.session-secret'), refused);
  await assert.rejects(files.acceptUpload(null, '', at('upload.tmp'), 'panel.db-wal'), refused);
  assert.equal(fs.readFileSync(at('.session-secret'), 'utf8'), 'original');
});

test('other spellings that Windows and macOS open as the same file are refused too', async () => {
  for (const name of ['PANEL.DB', 'Panel.db', 'panel.db.', '.SESSION-SECRET']) {
    await assert.rejects(files.statFile(null, name), refused, name);
    await assert.rejects(files.copy(null, name, 'box'), refused, name);
  }
});

test('a hidden folder at the top cannot be opened, read or searched', async () => {
  await assert.rejects(files.list(null, '.hidden'), refused);
  await assert.rejects(files.readText(null, '.hidden/inside.txt'), refused);
  await assert.rejects(files.searchFiles(null, 'needle', { subdir: '.hidden' }), refused);
  assert.ok(!(await files.list(null, '')).entries.some((e) => e.name.startsWith('.') || e.name.startsWith('panel.db')));
});

test('ordinary files still work, dotfiles and a panel.db of a server included', async () => {
  fs.mkdirSync(at('servers', 'srv_x'), { recursive: true });
  const ok = await files.acceptUpload(null, 'box', at('upload.tmp'), 'plain.bin');
  assert.equal(ok.path, 'box/plain.bin');
  await files.copy(null, 'box/plain.bin', 'servers/srv_x');
  await files.writeText('srv_x', '.env', 'needle=1');
  await files.writeText('srv_x', 'panel.db', 'mine');
  assert.equal((await files.readText('srv_x', 'panel.db')).content, 'mine');
  assert.equal((await files.list('srv_x', '')).entries.length, 3);
  assert.deepEqual(
    (await files.searchFiles(null, 'needle', { subdir: 'servers/srv_x' })).matches.map((m) => m.path),
    ['servers/srv_x/.env']
  );
});
