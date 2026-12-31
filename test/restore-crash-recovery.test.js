'use strict';

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../src/config');
const db = require('../src/db');
const { migrate } = require('../src/db/migrate');
const { ensureDataRoot } = require('../src/storage/dataRoot');
const { recordRecoveries, restoredServers } = require('../src/storage/restoreSwap');

// A restore swaps the world with two renames: serverDir -> displaced sibling,
// then extracted sibling -> serverDir. These tests pin what boot does with each
// state that can be on disk: put the displaced world back when nothing usable
// took its place, delete it only when the server folder carries that restore's
// completion marker, and otherwise keep both. (test/restore-swap-crash.test.js
// cuts real restores off instead of building the states by hand.)

const serversDir = () => path.join(config.dataDir, 'servers');

function writeWorld(dir, marker) {
  fs.mkdirSync(path.join(dir, 'world'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'world', 'level.dat'), marker);
}

test('boot recovers a world displaced by a restore that crashed mid-swap', () => {
  ensureDataRoot();
  const serverId = 'srv_crashswap1';
  const displaced = path.join(serversDir(), `.restore-displaced-${serverId}-${Date.now().toString(36)}`);
  // Crashed-swap state: the displaced copy exists, the server dir does not.
  writeWorld(displaced, 'the-real-world');
  fs.rmSync(path.join(serversDir(), serverId), { recursive: true, force: true });

  ensureDataRoot();

  const restored = path.join(serversDir(), serverId, 'world', 'level.dat');
  assert.equal(fs.existsSync(displaced), false, 'displaced dir should be gone');
  assert.equal(fs.readFileSync(restored, 'utf8'), 'the-real-world');
  fs.rmSync(path.join(serversDir(), serverId), { recursive: true, force: true });
});

test('boot removes a leftover displaced copy when the restore completed', () => {
  ensureDataRoot();
  const serverId = 'srv_crashswap2';
  const serverDir = path.join(serversDir(), serverId);
  const suffix = Date.now().toString(36);
  const displaced = path.join(serversDir(), `.restore-displaced-${serverId}-${suffix}`);
  // Completed-restore state: both exist, and the marker names this restore.
  writeWorld(serverDir, 'restored-world');
  fs.writeFileSync(path.join(serverDir, '.msm-restore-complete'), suffix);
  writeWorld(displaced, 'old-world-debris');

  assert.deepEqual(ensureDataRoot(), [], 'nothing to tell anyone about');

  assert.equal(fs.existsSync(displaced), false, 'leftover displaced dir should be removed');
  assert.equal(fs.readFileSync(path.join(serverDir, 'world', 'level.dat'), 'utf8'), 'restored-world');
  // The marker goes when the mod list follows the files too (test/restored-content.test.js).
  assert.deepEqual(restoredServers(), [serverId]);
  fs.rmSync(serverDir, { recursive: true, force: true });
});

// What 0.15.0 leaves when it dies while copying the backup into place, and what
// it leaves when it dies while deleting the old folder: they look the same.
for (const [name, marker] of [
  ['no marker', null],
  ['the marker of another restore', 'someothertime'],
]) {
  test(`boot keeps both copies when the server folder has files but ${name}`, () => {
    ensureDataRoot();
    const serverId = marker ? 'srv_unknown2' : 'srv_unknown1';
    const serverDir = path.join(serversDir(), serverId);
    const suffix = Date.now().toString(36);
    fs.mkdirSync(serverDir, { recursive: true });
    fs.writeFileSync(path.join(serverDir, 'server.properties'), 'partial');
    if (marker) fs.writeFileSync(path.join(serverDir, '.msm-restore-complete'), marker);
    writeWorld(path.join(serversDir(), `.restore-displaced-${serverId}-${suffix}`), 'the-real-world');

    const recoveries = ensureDataRoot();

    const kept = `.restore-kept-${serverId}-${suffix}`;
    assert.equal(fs.readFileSync(path.join(serversDir(), kept, 'world', 'level.dat'), 'utf8'), 'the-real-world');
    assert.equal(fs.readFileSync(path.join(serverDir, 'server.properties'), 'utf8'), 'partial');

    // The owner reads about it in the server's history, with the place to look.
    migrate();
    recordRecoveries(recoveries);
    const events = db.all('SELECT type, summary FROM events WHERE server_id = ?', serverId);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'backup-warning');
    assert.ok(events[0].summary.includes(`servers/${kept} in the data folder`), events[0].summary);

    // Decided once: the next start says nothing and still deletes nothing.
    assert.deepEqual(ensureDataRoot(), []);
    assert.ok(fs.existsSync(path.join(serversDir(), kept, 'world', 'level.dat')));
  });
}

test('boot puts the newest displaced world back when a server has several', () => {
  ensureDataRoot();
  const serverId = 'srv_several';
  const at = (ms) => `.restore-displaced-${serverId}-${ms.toString(36)}`;
  writeWorld(path.join(serversDir(), at(Date.now() - 60_000)), 'older');
  writeWorld(path.join(serversDir(), at(Date.now())), 'newest');

  ensureDataRoot();

  assert.equal(fs.readFileSync(path.join(serversDir(), serverId, 'world', 'level.dat'), 'utf8'), 'newest');
  const kept = fs.readdirSync(serversDir()).filter((n) => n.startsWith(`.restore-kept-${serverId}-`));
  assert.equal(kept.length, 1, 'the older one is kept, not deleted');
});

test('boot replaces an empty server folder with the displaced world', () => {
  ensureDataRoot();
  const serverId = 'srv_emptyshell';
  writeWorld(path.join(serversDir(), `.restore-displaced-${serverId}-${Date.now().toString(36)}`), 'the-real-world');
  fs.mkdirSync(path.join(serversDir(), serverId));

  ensureDataRoot();

  assert.equal(fs.readFileSync(path.join(serversDir(), serverId, 'world', 'level.dat'), 'utf8'), 'the-real-world');
});

test('boot clears an extraction that never went live and leaves the server alone', () => {
  ensureDataRoot();
  const serverId = 'srv_halfextracted';
  const incoming = path.join(serversDir(), `.restore-incoming-${serverId}-${Date.now().toString(36)}`);
  writeWorld(path.join(serversDir(), serverId), 'live');
  writeWorld(incoming, 'half');

  ensureDataRoot();

  assert.equal(fs.existsSync(incoming), false);
  assert.equal(fs.readFileSync(path.join(serversDir(), serverId, 'world', 'level.dat'), 'utf8'), 'live');
});

test('recovery parses a server id that itself contains dashes', () => {
  ensureDataRoot();
  const serverId = 'srv_ab-cd_ef';
  const displaced = path.join(serversDir(), `.restore-displaced-${serverId}-${Date.now().toString(36)}`);
  writeWorld(displaced, 'dashed-id-world');
  fs.rmSync(path.join(serversDir(), serverId), { recursive: true, force: true });

  ensureDataRoot();

  const restored = path.join(serversDir(), serverId, 'world', 'level.dat');
  assert.equal(fs.readFileSync(restored, 'utf8'), 'dashed-id-world');
  fs.rmSync(path.join(serversDir(), serverId), { recursive: true, force: true });
});
