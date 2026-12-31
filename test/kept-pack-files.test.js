'use strict';

// Files of a modpack that somebody changed: kept across updates on Modrinth and
// CurseForge, compared with the new version before an update, handed back to the
// pack on request, and kept again after a rollback. The two registries and the
// download are stood in for; the archives, files and settings are real.

require('./helpers/env');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = require('./helpers/app');
const { jarBuffer } = require('./helpers/zipfix');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const containers = require('../src/docker/containers');
const logs = require('../src/docker/logs');
let healthy = true;
containers.inspectStatus = async () => ({ exists: true, status: healthy ? 'running' : 'crashed', health: 'healthy' });
logs.fetchLogs = async () => '';

const auth = require('../src/services/auth');
const permissions = require('../src/services/permissions');
const servers = require('../src/services/servers');
const backups = require('../src/services/backups');
const downloader = require('../src/services/downloader');
const modrinth = require('../src/services/modrinthApi');
const curseforge = require('../src/services/curseforgeApi');
const packs = require('../src/services/packs');
const keptFiles = require('../src/services/keptFiles');
const { upgradePack, rollbackPack, runAutoUpgrades } = require('../src/updates/upgrade');

const M = 'srv_kept_modrinth';
const C = 'srv_kept_curse';
const G = 'srv_kept_gtnh';
const EDITED = 'config/edited.toml';
const at = (id, rel) => dataPath('servers', id, rel);
const read = (id, rel) => fs.readFileSync(at(id, rel), 'utf8');
const put = (id, rel, text) => {
  fs.mkdirSync(path.dirname(at(id, rel)), { recursive: true });
  fs.writeFileSync(at(id, rel), text);
};
const env = (id) => servers.getServer(id).env;
const manifest = { [M]: '.modrinth-modpack-manifest.json', [C]: '.curseforge-manifest.json' };
const tracked = (id) => JSON.parse(read(id, manifest[id])).files;

/** version id → what its archive holds */
const archives = {
  m1: {
    'overrides/config/edited.toml': 'pack 1',
    'overrides/config/same.toml': 's',
    'overrides/config/gone.toml': 'g',
  },
  m2: {
    'overrides/config/edited.toml': 'client text',
    'server-overrides/config/edited.toml': 'pack 2',
    'overrides/config/same.toml': 's',
    'overrides/config/new.toml': 'n',
  },
  1: { 'manifest.json': '{"overrides":"files"}', 'files/config/edited.toml': 'pack 1' },
  2: { 'manifest.json': '{"overrides":"files"}', 'files/config/edited.toml': 'pack 2' },
};
let downloads = 0;
const realFetch = downloader.fetchFile;
const realSetTimeout = global.setTimeout;
const cookies = {};

before(async () => {
  global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 5000 ? 0 : ms, ...rest);
  modrinth.getVersion = async (id) => ({
    id,
    files: [{ primary: true, url: `https://cdn.modrinth.com/${id}`, hashes: {} }],
  });
  curseforge.resolveUrl = async () => ({ modId: 7 });
  curseforge.getFile = async (_mod, id) => ({
    fileId: id,
    downloadUrl: id === 3 ? null : `https://edge.forgecdn.net/${id}`,
  });
  downloader.fetchFile = async (url, dir) => {
    downloads += 1;
    const file = path.join(dir, 'pack.zip');
    fs.writeFileSync(file, await jarBuffer(archives[url.split('/').pop()]));
    return { file, digests: {} };
  };
  packs.resolvePack = async (platform, ref, { versionId }) => ({
    platform,
    projectRef: ref,
    projectName: 'Pack',
    versionId: String(versionId),
    versionName: `v${versionId}`,
    allVersions: ['m2', 'm1'].map((id) => ({ id })), // newest first
    mcVersion: '1.21.1',
    loaders: ['fabric'],
  });
  packs.afterPackOperation = async () => {};
  for (const name of ['stopServer', 'startServer', 'recreateServer', 'ensureOwnership']) servers[name] = async () => {};
  await app.start();
  cookies.admin = await app.adminCookie();
  for (const role of ['viewer', 'operator']) {
    await auth.createUser({ username: `kept_${role}`, password: 'keptpass123', role }, { actor: 'test' });
    const r = await app.req('POST', '/login', { body: { username: `kept_${role}`, password: 'keptpass123' } });
    cookies[role] = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  }
});
after(async () => {
  global.setTimeout = realSetTimeout;
  downloader.fetchFile = realFetch;
  await app.stop();
});

beforeEach(() => {
  healthy = true;
  for (const t of ['server_packs', 'update_checks', 'events', 'servers']) db.run(`DELETE FROM ${t}`);
  const seed = (id, type, settings) => {
    fs.rmSync(dataPath('servers', id), { recursive: true, force: true });
    app.seedServer(id);
    db.run(
      "UPDATE servers SET type = ?, mc_version = '1.21.1', env_json = ? WHERE id = ?",
      type,
      JSON.stringify(settings),
      id
    );
    put(id, EDITED, 'pack 1');
  };
  const pin = (id, platform, version) =>
    db.run(
      `INSERT INTO server_packs (server_id, platform, project_ref, project_name, pinned_version_id, pinned_version_name)
       VALUES (?, ?, 'pack', 'Pack', ?, ?)`,
      id,
      platform,
      version,
      `v${version}`
    );
  seed(M, 'MODRINTH', { MODRINTH_MODPACK: 'pack', MODRINTH_VERSION: 'm1' });
  pin(M, 'modrinth', 'm1');
  seed(C, 'AUTO_CURSEFORGE', { CF_SLUG: 'pack', CF_FILE_ID: '1' });
  pin(C, 'curseforge', '1');
  seed(G, 'GTNH', { GTNH_PACK_VERSION: '2.8.4' });
  for (const id of [M, C]) put(id, manifest[id], JSON.stringify({ slug: 'pack', files: [EDITED, 'mods/a.jar'] }));
});

const write = (id, rel, content, cookie = cookies.admin) =>
  app.req('POST', `/api/servers/${id}/files/write`, { cookie, body: { path: rel, content } });

test('a pack file saved in the Files tab is kept, on both platforms; other files are not its business', async () => {
  for (const [id, key] of [
    [M, 'MODRINTH_OVERRIDES_EXCLUSIONS'],
    [C, 'CF_OVERRIDES_EXCLUSIONS'],
  ]) {
    const saved = await write(id, EDITED, 'mine');
    assert.equal(saved.status, 200);
    assert.equal(saved.json.protectedFromPackOverrides, true);
    assert.equal(env(id)[key], EDITED);
    assert.deepEqual(tracked(id), ['mods/a.jar']);
    assert.equal(JSON.parse(read(id, manifest[id])).slug, 'pack', 'the rest of the manifest is untouched');
    assert.equal((await write(id, EDITED, 'mine again')).json.protectedFromPackOverrides, true);

    const own = await write(id, 'notes.txt', 'hello');
    assert.equal(own.json.protectedFromPackOverrides, undefined);
    assert.equal(env(id)[key], EDITED);
    assert.deepEqual(keptFiles.list(id).files, [{ path: EDITED, missing: false }]);
  }
});

test('characters the installer would misread are written as one-character wildcards, and still name the file', async () => {
  const odd = 'config/a+b {x}, y.toml';
  put(C, odd, 'x');
  await keptFiles.keep(C, odd);
  assert.equal(env(C).CF_OVERRIDES_EXCLUSIONS, 'config/a?b ?x?? y.toml');
  assert.deepEqual(keptFiles.list(C).files, [{ path: odd, missing: false }]);
  await keptFiles.keep(C, odd);
  assert.equal(env(C).CF_OVERRIDES_EXCLUSIONS, 'config/a?b ?x?? y.toml');
});

test('patterns from the settings stay in force and out of the list', async () => {
  db.run(
    'UPDATE servers SET env_json = ? WHERE id = ?',
    JSON.stringify({ ...env(M), MODRINTH_OVERRIDES_EXCLUSIONS: 'config/x/**' }),
    M
  );
  await keptFiles.keep(M, EDITED);
  assert.equal(env(M).MODRINTH_OVERRIDES_EXCLUSIONS, `config/x/**\n${EDITED}`);
  assert.deepEqual(
    keptFiles.list(M).files.map((f) => f.path),
    [EDITED]
  );
});

test('the comparison says what the new version does to each kept file, and reads an archive once', async () => {
  for (const name of ['edited', 'same', 'gone', 'new', 'own']) {
    put(M, `config/${name}.toml`, 'mine');
    await keptFiles.keep(M, `config/${name}.toml`);
  }
  const first = await keptFiles.compare(M, 'm2');
  assert.equal(first.compared, true);
  assert.deepEqual(Object.fromEntries(first.files.map((f) => [f.path.slice(7, -5), f.change])), {
    edited: 'changed',
    same: 'same',
    gone: 'removed',
    new: 'added',
    own: 'not-in-pack',
  });
  const before = downloads;
  await keptFiles.compare(M, 'm2');
  assert.equal(downloads, before);
  assert.deepEqual(
    fs.readdirSync(dataPath('tmp')).filter((n) => n.startsWith('pack-')),
    []
  );
});

test("CurseForge: the archive's own overrides folder counts, and a forbidden download is said", async () => {
  await keptFiles.keep(C, EDITED);
  assert.deepEqual((await keptFiles.compare(C, '2')).files, [{ path: EDITED, change: 'changed' }]);
  const no = await keptFiles.compare(C, '3');
  assert.equal(no.compared, false);
  assert.equal(no.reason, "The pack's author doesn't let other apps download this version.");
  assert.deepEqual(no.files, [{ path: EDITED, change: null }]);
});

test('an update keeps every file but the ones handed to the pack, and a rollback keeps those again', async () => {
  const restored = [];
  backups.createBackup = async () => ({ id: 'bk1' });
  backups.restoreBackup = async (_id, backupId) => {
    restored.push(backupId);
    put(M, manifest[M], JSON.stringify({ files: ['mods/a.jar'] }));
  };
  put(M, 'config/same.toml', 'mine');
  await keptFiles.keep(M, EDITED);
  await keptFiles.keep(M, 'config/same.toml');
  await assert.rejects(() => upgradePack(M, { versionId: 'm2', usePackFiles: ['config/else.toml'] }), { status: 400 });

  await upgradePack(M, { versionId: 'm2', usePackFiles: [EDITED] });
  assert.equal(env(M).MODRINTH_OVERRIDES_EXCLUSIONS, 'config/same.toml');
  assert.ok(tracked(M).includes(EDITED), 'the installer may write and remove it again');

  await rollbackPack(M, { backupId: 'bk1' });
  assert.deepEqual(restored, ['bk1']);
  assert.deepEqual(env(M).MODRINTH_OVERRIDES_EXCLUSIONS.split('\n').sort(), [EDITED, 'config/same.toml']);
  assert.ok(!tracked(M).includes(EDITED));
});

test('what one update released is not kept again by the rollback of a later one', async () => {
  backups.createBackup = async () => ({ id: 'bk1' });
  backups.restoreBackup = async () => {};
  await keptFiles.keep(M, EDITED);
  await upgradePack(M, { versionId: 'm2', usePackFiles: [EDITED] });
  await upgradePack(M, { versionId: 'm3' });
  await rollbackPack(M, { backupId: 'bk1' });
  assert.equal(env(M).MODRINTH_OVERRIDES_EXCLUSIONS, undefined);
});

test('a file no version of the pack ships is never handed over, or the installer would delete it', async () => {
  backups.createBackup = async () => assert.fail('nothing may start');
  const own = 'config/own.toml';
  for (const id of [M, C]) {
    put(id, own, 'mine');
    await keptFiles.keep(id, own);
  }
  await assert.rejects(() => upgradePack(M, { versionId: 'm2', usePackFiles: [own] }), {
    status: 409,
    message: `The pack has no ${own}, so there is nothing to replace yours with.`,
  });
  await assert.rejects(() => upgradePack(C, { versionId: '3', usePackFiles: [own] }), {
    status: 409,
    message: /can't tell whether the pack has the files you picked, so nothing was changed\./,
  });
  for (const id of [M, C]) {
    assert.ok(!tracked(id).includes(own));
    assert.deepEqual(keptFiles.list(id).files, [{ path: own, missing: false }]);
  }
});

test('an update after an older backup was restored does not delete the kept files', async () => {
  backups.createBackup = async () => ({ id: 'bk1' });
  for (const [id, to] of [
    [M, 'm2'],
    [C, '2'],
  ]) {
    const listThen = read(id, manifest[id]);
    await keptFiles.keep(id, EDITED);
    put(id, manifest[id], listThen); // the restore of a backup from before the edit
    let atRebuild;
    servers.recreateServer = async () => {
      atRebuild = tracked(id);
    };
    try {
      await upgradePack(id, { versionId: to });
    } finally {
      servers.recreateServer = async () => {};
    }
    assert.deepEqual(atRebuild, ['mods/a.jar']);
  }
});

test('a rollback restores the backup of that pack change, not the newest one', async () => {
  const restored = [];
  backups.restoreBackup = async (_id, backupId) => restored.push(backupId);
  const addBackup = (id, at, note, forMods = 0) =>
    db.run(
      `INSERT INTO backups (id, server_id, filename, rel_path, size_bytes, reason, note, for_mods, created_at)
       VALUES (?, ?, ?, ?, 1, 'pre-update', ?, ?, ?)`,
      id,
      M,
      id,
      id,
      note,
      forMods,
      at
    );
  const rollback = async () => {
    const r = await app.req('POST', `/api/servers/${M}/pack/rollback`, { cookie: cookies.admin, body: {} });
    if (r.status !== 202) return { status: r.status, error: r.json.error };
    const tasks = require('../src/services/tasks');
    while (tasks.getTask(r.json.taskId).status === 'running') await new Promise((ok) => realSetTimeout(ok, 5));
    return { status: r.status, restored: restored.splice(0) };
  };
  db.run('DELETE FROM backups');
  addBackup('bk_pack', '2026-01-01 03:00:00', 'Before pack v1 → v2');
  addBackup('bk_loader', '2026-01-01 03:05:00', 'Before changing the loader');
  addBackup('bk_mods', '2026-01-01 03:10:00', 'Before updating Jade', 1);
  backups.createBackup = async () => ({ id: 'bk_pack' });
  await upgradePack(M, { versionId: 'm2' });
  assert.deepEqual(await rollback(), { status: 202, restored: ['bk_pack'] });

  // Taken without a backup: there is none to restore, whatever else lies there.
  await upgradePack(M, { versionId: 'm2', skipBackup: true });
  assert.deepEqual(await rollback(), { status: 202, restored: [] });

  // Changed before the panel noted the backup down.
  await upgradePack(M, { versionId: 'm2' });
  db.run('UPDATE server_packs SET backup_id = NULL');
  assert.deepEqual(await rollback(), { status: 202, restored: ['bk_pack'] });

  await upgradePack(M, { versionId: 'm2' });
  db.run("DELETE FROM backups WHERE id = 'bk_pack'");
  const gone = await rollback();
  assert.equal(gone.status, 409);
  assert.match(gone.error, /^The backup from before this pack change is gone/);
});

test('an automatic pack update keeps the files and says which of them the pack changed too', async () => {
  backups.createBackup = async () => ({ id: 'bk1' });
  await keptFiles.keep(M, EDITED);
  db.run("UPDATE servers SET update_policy = 'auto' WHERE id = ?", M);
  db.run(
    "INSERT INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name) VALUES ('pack', ?, 'v1', 'm2', '2.0')",
    M
  );
  assert.equal((await runAutoUpgrades()).applied, 1);
  assert.equal(env(M).MODRINTH_OVERRIDES_EXCLUSIONS, EDITED);
  assert.equal(
    db.get("SELECT summary FROM events WHERE type = 'pack-files-kept'").summary,
    `Kept your version of ${EDITED}. Pack version 2.0 changes it too, so check on the Configs tab whether you want the pack's.`
  );
});

test("one file goes back to the pack: the installed version's content, and updates manage it again", async () => {
  await write(M, EDITED, 'mine');
  assert.equal((await keptFiles.usePackFile(M, EDITED)).restored, true);
  assert.equal(read(M, EDITED), 'pack 1');
  assert.equal(env(M).MODRINTH_OVERRIDES_EXCLUSIONS, undefined);
  assert.ok(tracked(M).includes(EDITED));

  put(M, 'config/own.toml', 'mine');
  await keptFiles.keep(M, 'config/own.toml');
  assert.equal((await keptFiles.usePackFile(M, 'config/own.toml')).restored, false);
  assert.equal(read(M, 'config/own.toml'), 'mine', 'a file the pack never had is not deleted');
  assert.ok(!tracked(M).includes('config/own.toml'));
  await assert.rejects(() => keptFiles.usePackFile(M, 'mods/a.jar'), { status: 400 });
});

test('a pack whose installer cannot keep files says so when one is saved', async () => {
  await app.req('GET', `/api/servers/${G}/configs`, { cookie: cookies.admin }); // finds the files
  const out = await app.req('PUT', `/api/servers/${G}/configs/file`, {
    cookie: cookies.admin,
    body: { path: EDITED, content: 'mine' },
  });
  assert.equal(out.status, 200);
  assert.equal(out.json.protectedFromPackOverrides, false);
  assert.match(out.json.packReplaces, /^A GT New Horizons update replaces the config folder/);
  assert.equal(keptFiles.list(G).supported, false);
});

test('a copy of the server only skips the pack files it brings along', async () => {
  await keptFiles.keep(M, EDITED);
  assert.equal(keptFiles.envForCopy(servers.getServer(M), []).MODRINTH_OVERRIDES_EXCLUSIONS, undefined);
  assert.equal(keptFiles.envForCopy(servers.getServer(M), [EDITED]).MODRINTH_OVERRIDES_EXCLUSIONS, EDITED);
});

test('who may see, compare and give back: per server, by role and by grant', async () => {
  await keptFiles.keep(M, EDITED);
  const calls = (cookie) => [
    app.req('GET', `/api/servers/${M}/pack/kept-files`, { cookie }),
    app.req('POST', `/api/servers/${M}/pack/kept-files/compare`, { cookie, body: { versionId: 'm2' } }),
    app.req('POST', `/api/servers/${M}/configs/use-pack`, { cookie, body: { path: 'config/none.toml' } }),
  ];
  const statuses = async (cookie) => (await Promise.all(calls(cookie))).map((r) => r.status);
  assert.deepEqual(await statuses(cookies.viewer), [403, 403, 403]);
  assert.deepEqual(await statuses(cookies.operator), [200, 202, 400]);
  assert.deepEqual(await statuses(cookies.admin), [200, 202, 400]);
  const viewer = db.get("SELECT id FROM users WHERE username = 'kept_viewer'").id;
  permissions.setGrant(viewer, M, ['view', 'content'], { actor: 'admin' });
  assert.deepEqual(await statuses(cookies.viewer), [200, 202, 403]);
  assert.equal((await app.req('GET', `/api/servers/${C}/pack/kept-files`, { cookie: cookies.viewer })).status, 403);

  const page = (cookie) => app.req('GET', `/servers/${M}/configs`, { cookie, headers: { Accept: 'text/html' } });
  assert.match(
    (await page(cookies.operator)).text,
    /Files You Changed[\s\S]*data-use-pack-file data-path="config\/edited\.toml"/
  );
  assert.doesNotMatch((await page(cookies.viewer)).text, /edited\.toml/);
});
