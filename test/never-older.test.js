'use strict';

// No update moves a server back by itself. A site can take its newest version down,
// and the newest one left is then older than what is installed. The sites are stood
// in for; the rows, the check and the update path up to the backup are real.

require('./helpers/env');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app');
const db = require('../src/db');
const modrinth = require('../src/services/modrinthApi');
const curseforge = require('../src/services/curseforgeApi');
const spiget = require('../src/services/spigetApi');
const gtnh = require('../src/services/gtnhApi');
const mojang = require('../src/services/mojang');
const servers = require('../src/services/servers');
const backups = require('../src/services/backups');
const containers = require('../src/docker/containers');
const packs = require('../src/services/packs');
const mods = require('../src/services/mods');
const library = require('../src/services/library');
const checker = require('../src/updates/checker');
const { upgradePack, runAutoUpgrades } = require('../src/updates/upgrade');

containers.inspectStatus = async () => ({ exists: false });
servers.assertCanRebuild = async () => {};
// The first step that would change anything: reached means the update went ahead.
backups.createBackup = async (_id, { note }) => {
  throw new Error(`went ahead: ${note}`);
};

const gone = () => Object.assign(new Error('Not found.'), { status: 404 });
const day = (n) => `2026-01-${String(n).padStart(2, '0')}T00:00:00Z`;

/** What each site has: `listed` is its list, newest first; `kept` is only found by its id. */
let listed = [];
let kept = [];
const byId = (id) => {
  const found = [...listed, ...kept].find((v) => v.id === String(id));
  if (!found) throw gone();
  return found;
};
const asModrinth = (v) => ({
  id: v.id,
  version_number: `v${v.id}`,
  version_type: v.type || 'release',
  date_published: v.date,
  game_versions: ['1.20.1'],
  loaders: ['fabric'],
});
const asCurseforge = (v) => ({
  fileId: Number(v.id),
  name: `v${v.id}`,
  releaseType: v.type || 'release',
  fileDate: v.date,
  gameVersions: ['1.20.1'],
});
modrinth.resolveUrl = async () => ({ projectId: 'P1', slug: 'pack', title: 'Pack' });
modrinth.getVersions = async () => listed.map(asModrinth);
modrinth.getVersion = async (id) => asModrinth(byId(id));
curseforge.resolveUrl = async () => ({ modId: 555, slug: 'pack', name: 'Pack' });
curseforge.getFiles = async () => listed.map(asCurseforge);
curseforge.getFile = async (_mod, id) => asCurseforge(byId(id));
const asGtnh = (v) => ({
  version: v.id,
  channel: v.type === 'beta' ? 'beta' : 'stable',
  releaseDate: v.date && v.date.slice(0, 10).replaceAll('-', '/'),
});
gtnh.listVersions = async ({ includeBeta = false } = {}) => gtnh.filterVersions(listed.map(asGtnh), { includeBeta });
gtnh.latest = async (opts) => gtnh.pickLatest(listed.map(asGtnh), opts);
gtnh.getVersion = async (id) => asGtnh(byId(id));

const ID = 'srv_older';
const check = (type, id = ID) =>
  db.get('SELECT * FROM update_checks WHERE subject_type = ? AND subject_id = ?', type, id);

/** Install one version for real, on a given day. */
async function install(platform, versionId, on) {
  await packs.applyPack(ID, await packs.resolvePack(platform, 'pack', { versionId }), { actor: 'test', force: true });
  db.run('UPDATE server_packs SET installed_at = ? WHERE server_id = ?', `2026-01-${on} 12:00:00`, ID);
}

beforeEach(() => {
  for (const table of ['events', 'update_checks', 'server_content', 'library_files', 'server_packs', 'servers']) {
    db.run(`DELETE FROM ${table}`);
  }
  app.seedServer(ID);
  db.run("UPDATE servers SET mc_version = '1.20.1', update_policy = 'auto' WHERE id = ?", ID);
  listed = [
    { id: '3', date: day(20) },
    { id: '2', date: day(10) },
    { id: '1', date: day(5) },
  ];
  kept = [];
});

for (const platform of ['modrinth', 'curseforge', 'gtnh']) {
  test(`${platform}: the newest version is taken down after it was installed`, async () => {
    await install(platform, '3', '21');
    listed.shift();

    assert.equal((await packs.latestFor(ID)).updateAvailable, false, 'nothing is offered');
    await checker.checkAll();
    assert.equal(check('pack').latest_version, null);
    assert.equal(checker.countOutdatedByKind().all, 0);
    assert.deepEqual(await runAutoUpgrades(), { applied: 0, skipped: 0, failed: 0 });
    await assert.rejects(
      upgradePack(ID),
      (e) => e.status === 409 && /v?2 is not newer than the installed v?3/.test(e.message)
    );

    // The next one is newer again, also without a trace of the installed one.
    listed.unshift({ id: '4', date: day(25) });
    assert.equal((await packs.latestFor(ID)).updateAvailable, true);
    await assert.rejects(upgradePack(ID), /went ahead: Before pack v?3 → v?4/);
  });

  test(`${platform}: somebody can still go back on purpose`, async () => {
    await install(platform, '3', '21');
    await assert.rejects(upgradePack(ID, { versionId: '1' }), /went ahead: Before pack v?3 → v?1/);
  });

  test(`${platform}: versions without a date go by the order of the list`, async () => {
    listed = listed.map(({ id }) => ({ id, date: null }));
    await install(platform, '2', '21');
    assert.equal((await packs.latestFor(ID)).updateAvailable, true);
    listed[0].type = 'beta'; // so that version 2 is the last release
    await install(platform, '3', '21');
    assert.equal((await packs.latestFor(ID)).updateAvailable, false);
  });
}

for (const platform of ['modrinth', 'curseforge']) {
  test(`${platform}: a beta ahead of the last release is not taken back to it`, async () => {
    listed.unshift({ id: '4', date: day(25), type: 'beta' });
    await install(platform, '4', '26');
    assert.equal((await packs.latestFor(ID)).updateAvailable, false);
    listed.unshift({ id: '5', date: day(28) });
    assert.equal((await packs.latestFor(ID)).updateAvailable, true);
  });

  test(`${platform}: an installed version outside the list is asked for by its id`, async () => {
    kept = [{ id: '9', date: day(15) }];
    await install(platform, '9', '30'); // installed late, so only its own date can tell
    assert.equal((await packs.latestFor(ID)).updateAvailable, true, 'version 3 came out after it');
    listed.shift();
    assert.equal((await packs.latestFor(ID)).updateAvailable, false, 'version 2 came out before it');
  });
}

test('a site that does not answer is not a version taken down', async () => {
  await install('modrinth', '3', '21');
  listed.shift();
  const real = modrinth.getVersion;
  modrinth.getVersion = async () => {
    throw Object.assign(new Error('Busy.'), { status: 502 });
  };
  try {
    await assert.rejects(packs.latestFor(ID), /Busy/);
  } finally {
    modrinth.getVersion = real;
  }
});

test('changing the version takes back an offer that was made for the one before', async () => {
  await install('modrinth', '1', '06');
  listed.shift();
  await checker.checkAll();
  assert.equal(check('pack').latest_version, '2');
  listed.unshift({ id: '3', date: day(20) });
  await install('modrinth', '3', '21');
  assert.equal(check('pack').latest_version, null, 'version 2 is no update for version 3');
  assert.equal(checker.countOutdatedByKind().all, 0);
});

test('an automatic update checks an old offer again before it does anything', async () => {
  await install('modrinth', '3', '21');
  db.run(
    "INSERT OR REPLACE INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name) VALUES ('pack', ?, 'v3', '2', 'v2')",
    ID
  );
  assert.deepEqual(await runAutoUpgrades(), { applied: 0, skipped: 1, failed: 0 });
  assert.equal(packs.getPack(ID).pinned_version_id, '3');
});

/** One mod, downloaded on a given day. */
function addMod(platform, version, fileId, on) {
  db.run(
    `INSERT INTO library_files (id, category, name, filename, rel_path, sha256, size_bytes, platform, project_id, file_id, version, created_at)
     VALUES ('lib_m', 'mod', 'Mod', 'mod.jar', 'x', 'x', 1, ?, '77', ?, ?, ?)`,
    platform,
    fileId,
    version,
    `2026-01-${on} 12:00:00`
  );
  db.run(
    `INSERT INTO server_content (id, server_id, library_id, kind, managed_by, name, filename, version)
     VALUES ('sc_m', ?, 'lib_m', 'mod', 'overlay', 'Mod', 'mod.jar', ?)`,
    ID,
    version
  );
}
const offered = async () => {
  await checker.checkAll();
  return check('content', 'sc_m').latest_name;
};

for (const platform of ['modrinth', 'curseforge']) {
  test(`${platform}: a mod whose installed build was taken down is not offered an older one`, async () => {
    addMod(platform, 'v3', '3', '21');
    listed.shift();
    assert.equal(await offered(), null);
    listed.unshift({ id: '4', date: day(25) });
    assert.equal(await offered(), 'v4');
  });
}

test('installing another build of a mod by hand takes back the offer for the one before', async () => {
  addMod('modrinth', 'v1', '1', '06');
  listed.shift();
  assert.equal(await offered(), 'v2');
  db.run(`INSERT INTO library_files (id, category, name, filename, rel_path, sha256, size_bytes, version)
     VALUES ('lib_new', 'mod', 'Mod', 'mod.jar', 'y', 'y', 1, 'v3')`);
  const real = [library.downloadToLibrary, library.installToServer];
  library.downloadToLibrary = async () => db.get("SELECT * FROM library_files WHERE id = 'lib_new'");
  library.installToServer = async () => ({ filename: 'mod.jar' });
  try {
    await mods.installResolved(ID, { downloadUrl: 'x', meta: {} });
  } finally {
    [library.downloadToLibrary, library.installToServer] = real;
  }
  assert.equal(check('content', 'sc_m').latest_name, null, 'v2 is no update for v3');
  assert.equal(checker.countOutdatedByKind().mods, 0);
});

test('SpigotMC: the same for a plugin, by the dates its site gives', async () => {
  const real = spiget.getVersions;
  let versions = [3, 2, 1].map((n) => ({ versionId: String(n), name: `v${n}`, datePublished: day(n * 5) }));
  spiget.getVersions = async () => versions;
  try {
    addMod('spiget', 'v2', '2', '21');
    assert.equal(await offered(), 'v3', 'chosen on purpose, and a newer one is there');
    db.run("UPDATE library_files SET version = 'v3'");
    versions = versions.slice(1);
    assert.equal(await offered(), null);
  } finally {
    spiget.getVersions = real;
  }
});

test('a Minecraft version that cannot be compared is not offered another one', async () => {
  const real = mojang.getVersionManifest;
  mojang.getVersionManifest = async () => ({
    latest: { release: '1.21.4' },
    versions: ['1.21.4', '1.20.1'].map((id) => ({ id, type: 'release' })),
  });
  try {
    db.run("UPDATE servers SET type = 'VANILLA', mc_version = '26w01a' WHERE id = ?", ID);
    await checker.checkAll();
    assert.equal(check('mc_version').latest_version, null);
    db.run("UPDATE servers SET mc_version = '1.20.1' WHERE id = ?", ID);
    await checker.checkAll();
    assert.equal(check('mc_version').latest_version, '1.21.4');
  } finally {
    mojang.getVersionManifest = real;
  }
});
