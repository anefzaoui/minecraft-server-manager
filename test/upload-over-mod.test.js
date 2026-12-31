'use strict';

// A mod uploaded over a file of the same name: the list says what the new file is.
// The upload, the library and the list are real.

require('./helpers/env');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const app = require('./helpers/app');
const { jarBuffer } = require('./helpers/zipfix');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const indexer = require('../src/storage/indexer');
const mods = require('../src/services/mods');

indexer.scan = async () => {};
require('../src/services/servers').ensureOwnership = async () => {};

const ID = 'srv_upload';
const FILE = 'map.jar';
const jars = {};
async function upload(content, identity = null) {
  fs.mkdirSync(dataPath('tmp'), { recursive: true });
  const tmp = dataPath('tmp', 'upload.jar');
  // The same words make the same bytes: the library knows a file by them.
  jars[content] ||= await jarBuffer({ 'mod.txt': content });
  fs.writeFileSync(tmp, jars[content]);
  await mods.installLocalContent(ID, tmp, FILE, { identity });
}
const known = (version, name = 'Map') => ({
  name,
  version,
  platform: 'modrinth',
  projectId: 'P1',
  versionId: `id-${version}`,
  iconUrl: `data:,${name}`,
});
const row = () => db.get('SELECT * FROM server_content WHERE server_id = ?', ID);
/** Everything a build can leave behind for the entry it is listed under. */
function leaveTraces() {
  db.run(
    `UPDATE server_content SET previous_library_id = library_id, previous_version = '0.9', previous_at = datetime('now'),
       auto_state = 'by-hand', auto_version = '1.1', update_pinned = 1 WHERE server_id = ?`,
    ID
  );
  db.run(
    "INSERT INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name) VALUES ('content', ?, '1.0', 'x', '1.1')",
    row().id
  );
}

beforeEach(() => {
  for (const t of ['events', 'update_checks', 'server_content', 'library_files', 'servers']) db.run(`DELETE FROM ${t}`);
  app.seedServer(ID);
  db.run("UPDATE servers SET type = 'FABRIC' WHERE id = ?", ID);
});

test('the entry takes the name, version and icon of the new file, and what was meant for the old one goes', async () => {
  await upload('one', known('1.0'));
  const { id } = row();
  leaveTraces();
  await upload('two', known('2.0', 'Better Map'));

  const now = row();
  assert.equal(now.id, id, 'still one entry');
  assert.deepEqual([now.name, now.version, now.icon_url], ['Better Map', '2.0', 'data:,Better Map']);
  assert.deepEqual([now.previous_library_id, now.previous_version, now.auto_state], [null, null, null]);
  assert.equal(now.update_pinned, 1, 'the pin is a choice about the mod, not about the build');
  const [listed] = await mods.listContent(ID);
  assert.deepEqual(
    [listed.name, listed.version, listed.updateAvailable, listed.revertTo],
    ['Better Map', '2.0', null, null]
  );
});

test('a file nobody knows has no version, not the one of the file before', async () => {
  await upload('one', known('1.0'));
  await upload('home made');
  const [listed] = await mods.listContent(ID);
  assert.deepEqual([listed.name, listed.version, listed.iconUrl, listed.projectId], ['map', null, null, null]);
});

test('the same file once more changes nothing', async () => {
  await upload('one', known('1.0'));
  leaveTraces();
  const before = row();
  await upload('one', known('1.0'));
  assert.deepEqual({ ...row() }, { ...before });
  assert.equal(db.get('SELECT latest_name FROM update_checks').latest_name, '1.1', 'its update is still one');
});
