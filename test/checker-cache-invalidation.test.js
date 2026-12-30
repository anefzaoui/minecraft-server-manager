'use strict';

// The number on the Updates badge is kept between pages until the database
// changes. Whatever moves it (an update applied or reverted, a server deleted,
// its update policy changed) has to show on the next page.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { migrate } = require('../src/db/migrate');
migrate();
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const checker = require('../src/updates/checker');
const containers = require('../src/docker/containers');

const count = (id) => checker.countOutdatedByKind({ serverIds: [id] }).all;

let port = 26800;
function seedFabricServer(id) {
  port += 2;
  db.run(
    `INSERT INTO servers (id, display_name, type, mc_version, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status, update_policy, env_json)
     VALUES (?, ?, 'FABRIC', '1.20.1', ?, ?, 'x', 1024, 1536, 'stopped', 'notify', '{}')`,
    id,
    id,
    port,
    port + 1
  );
  fs.mkdirSync(dataPath('servers', id, 'mods'), { recursive: true });
  return id;
}

function seedLibraryFile({ id, filename, version }) {
  const rel = `library/mods/${id}-${filename}`;
  fs.mkdirSync(path.dirname(dataPath(rel)), { recursive: true });
  fs.writeFileSync(dataPath(rel), `jar-bytes-${version}`);
  db.run(
    `INSERT INTO library_files (id, category, name, filename, rel_path, sha256, size_bytes, platform, project_id, file_id, version)
     VALUES (?, 'mod', 'Test Mod', ?, ?, ?, ?, 'modrinth', 'PROJ1', ?, ?)`,
    id,
    filename,
    rel,
    `sha-${id}`,
    fs.statSync(dataPath(rel)).size,
    `file-${version}`,
    version
  );
  return db.get('SELECT * FROM library_files WHERE id = ?', id);
}

test('a mod update leaves the count when applied, and a revert does not offer that build again', async (t) => {
  const modrinth = require('../src/services/modrinthApi');
  const library = require('../src/services/library');
  const mods = require('../src/services/mods');

  const id = seedFabricServer('srv_cache_mod');
  const oldBuild = seedLibraryFile({ id: 'lib_cache_old', filename: 'testmod-1.0.jar', version: '1.0' });
  const newBuild = seedLibraryFile({ id: 'lib_cache_new', filename: 'testmod-2.0.jar', version: '2.0' });
  fs.copyFileSync(dataPath(oldBuild.rel_path), dataPath('servers', id, 'mods', oldBuild.filename));
  db.run(
    `INSERT INTO server_content (id, server_id, library_id, kind, managed_by, name, filename, version)
     VALUES ('sc_cache1', ?, ?, 'mod', 'overlay', 'Test Mod', ?, ?)`,
    id,
    oldBuild.id,
    oldBuild.filename,
    oldBuild.version
  );
  db.run(
    `INSERT INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name, checked_at)
     VALUES ('content', 'sc_cache1', '1.0', 'ver_2', '2.0', datetime('now'))`
  );

  t.mock.method(modrinth, 'resolveUrl', async () => ({ projectId: 'PROJ1', versionId: 'ver_2', projectType: 'mod' }));
  t.mock.method(modrinth, 'getVersion', async () => ({
    id: 'ver_2',
    version_number: '2.0',
    loaders: ['fabric'],
    game_versions: ['1.20.1'],
    files: [{ url: 'https://example.invalid/testmod-2.0.jar', filename: 'testmod-2.0.jar', primary: true }],
  }));
  t.mock.method(modrinth, 'primaryFile', (v) => v.files[0]);
  t.mock.method(library, 'downloadToLibrary', async () => newBuild);

  assert.equal(count(id), 1);
  await mods.applyOverlayUpdate(id, { contentId: 'sc_cache1' }, { actor: 'test' });
  assert.equal(count(id), 0);
  await mods.revertOverlayUpdate(id, { file: 'testmod-2.0.jar' }, { actor: 'test' });
  // What the daily check finds afterwards: the build just left stays ignored, a newer one counts.
  const row = db.get('SELECT id FROM server_content WHERE server_id = ?', id);
  const found = (name) =>
    db.run(
      `INSERT OR REPLACE INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name, checked_at)
       VALUES ('content', ?, '1.0', ?, ?, datetime('now'))`,
      row.id,
      `ver_${name}`,
      name
    );
  found('2.0');
  assert.equal(count(id), 0);
  found('3.0');
  assert.equal(count(id), 1);
});

/** A Fabric server with one Minecraft update waiting. */
function seedWaiting(id) {
  seedFabricServer(id);
  db.run(
    `INSERT INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name, checked_at)
     VALUES ('mc_version', ?, '1.20.1', '1.21.1', '1.21.1', datetime('now'))`,
    id
  );
  return id;
}

test('a deleted server is no longer counted', async (t) => {
  t.mock.method(containers, 'stopContainer', async () => {});
  t.mock.method(containers, 'removeContainer', async () => {});
  const id = seedWaiting('srv_cache_del');
  assert.equal(count(id), 1);
  await require('../src/services/servers').deleteServer(id);
  assert.equal(count(id), 0);
});

test('a server set to Manual Only is no longer counted, and is again when set back', () => {
  const servers = require('../src/services/servers');
  const id = seedWaiting('srv_cache_policy');
  assert.equal(count(id), 1);
  servers.updateServer(id, { updatePolicy: 'manual' });
  assert.equal(count(id), 0);
  servers.updateServer(id, { updatePolicy: 'notify' });
  assert.equal(count(id), 1);
});

test('each set of servers has its own count, and a caller cannot change the kept one', () => {
  const a = seedWaiting('srv_cache_a');
  const b = seedFabricServer('srv_cache_b');
  assert.equal(count(a), 1);
  assert.equal(count(b), 0);
  checker.countOutdatedByKind({ serverIds: [a] }).all = 99;
  assert.equal(count(a), 1);
});
