'use strict';

// Mods from a Modrinth collection: what fits a server and why the rest doesn't,
// dependencies, installing through the normal path, and who may do it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = require('./helpers/app');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const collections = require('../src/services/modCollections');
const library = require('../src/services/library');

const realFetch = globalThis.fetch;
const realDownload = library.downloadToLibrary;
const FABRIC = 'srv_coll_fabric';
const PAPER = 'srv_coll_paper';
const MC = '1.21.8';
let cookie = '';
let calls = [];
let downloads = [];
let failing = new Set(); // project ids whose download fails

/** projectId -> project; the version list is made from `deps`, `size` and friends. */
let projects = {};
let collection = null;

function project(id, over = {}) {
  const p = {
    id,
    slug: over.slug || id.toLowerCase(),
    title: over.title || id,
    project_type: 'mod',
    loaders: ['fabric'],
    game_versions: [MC],
    server_side: 'optional',
    icon_url: null,
    ...over,
  };
  projects[id] = p;
  return id;
}

function versionsOf(p) {
  if (p.noBuild) return [];
  const ext = p.loaders.includes('datapack') ? 'zip' : 'jar';
  return [
    {
      id: `v-${p.id}`,
      project_id: p.id,
      name: `${p.title} 1.0`,
      version_number: '1.0',
      version_type: 'release',
      loaders: p.loaders,
      game_versions: [MC],
      environment: p.environment,
      dependencies: (p.deps || []).map((d) => ({ project_id: d, dependency_type: 'required' })),
      files: [
        {
          url: `https://cdn.modrinth.com/data/${p.id}/${p.id}.${ext}`,
          filename: `${p.slug}-1.0.${ext}`,
          primary: true,
          size: p.size || 1000,
          hashes: { sha512: `h-${p.id}` },
        },
      ],
    },
  ];
}

const reply = (status, body) => ({
  ok: status < 400,
  status,
  headers: new Headers(),
  json: async () => body,
});

test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
  app.seedServer(FABRIC);
  app.seedServer(PAPER);
  db.run("UPDATE servers SET type = 'FABRIC', mc_version = ?, port_game = 25701 WHERE id = ?", MC, FABRIC);
  db.run('UPDATE servers SET mc_version = ? WHERE id = ?', MC, PAPER);
});

test.beforeEach(() => {
  db.run('DELETE FROM api_cache');
  db.run('DELETE FROM server_content');
  db.run('DELETE FROM library_files');
  db.run('UPDATE servers SET disk_quota_bytes = 0');
  for (const id of [FABRIC, PAPER]) fs.rmSync(dataPath('servers', id), { recursive: true, force: true });
  projects = {};
  calls = [];
  downloads = [];
  failing = new Set();
  collection = null;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname !== 'api.modrinth.com') return realFetch(input, init);
    calls.push(url.pathname);
    if (url.pathname.startsWith('/v3/collection/')) {
      return collection ? reply(200, collection) : reply(404, { error: 'not_found' });
    }
    if (url.pathname === '/v2/projects') {
      return reply(
        200,
        JSON.parse(url.searchParams.get('ids'))
          .map((id) => projects[id])
          .filter(Boolean)
      );
    }
    const m = /^\/v2\/project\/([^/]+)\/version$/.exec(url.pathname);
    if (m && projects[m[1]].broken) return reply(500, {});
    if (m) return reply(200, versionsOf(projects[m[1]]));
    throw new Error(`Unexpected request: ${url.pathname}`);
  };
  library.downloadToLibrary = async (url, meta) => {
    downloads.push(meta.projectId);
    if (failing.has(meta.projectId)) {
      throw Object.assign(new Error('The checksum did not match.'), { status: 502 });
    }
    const id = `lib_${meta.projectId}`;
    const rel = `library/mods/${id}`;
    fs.mkdirSync(path.dirname(dataPath(rel)), { recursive: true });
    fs.writeFileSync(dataPath(rel), id);
    db.run(
      `INSERT INTO library_files (id, category, name, filename, rel_path, sha256, size_bytes, platform, project_id, file_id, version)
       VALUES (?, ?, ?, ?, ?, ?, 3, 'modrinth', ?, ?, ?)`,
      id,
      meta.category,
      meta.name,
      meta.filename,
      rel,
      `sha-${id}`,
      meta.projectId,
      meta.fileId,
      meta.version
    );
    return db.get('SELECT * FROM library_files WHERE id = ?', id);
  };
});

test.after(async () => {
  globalThis.fetch = realFetch;
  library.downloadToLibrary = realDownload;
  await app.stop();
});

const holds = (...ids) => {
  collection = { id: 'AbCd1234', name: 'My mods', projects: ids };
};
const LINK = 'https://modrinth.com/collection/AbCd1234';
const preview = async (server = FABRIC, over = {}) => {
  const p = await collections.previewForServer(server, { collection: LINK, ...over });
  return { ...p, by: Object.fromEntries(p.items.map((i) => [i.projectId, i])) };
};

test('reads the id out of links and bare ids, and nothing else', () => {
  for (const ok of [
    'AbCd1234',
    LINK,
    ' modrinth.com/collection/AbCd1234/ ',
    'https://www.modrinth.com/collection/AbCd1234?x=1',
    `${LINK}/mods`,
  ]) {
    assert.equal(collections.parseCollectionRef(ok), 'AbCd1234', ok);
  }
  for (const bad of [
    '',
    'following',
    'https://modrinth.com/mod/sodium',
    'https://evil.example/collection/AbCd1234',
    'https://evil.example/?u=modrinth.com/collection/AbCd1234',
    '../../AbCd1234',
    'AbCd12345',
  ]) {
    assert.equal(collections.parseCollectionRef(bad), null, bad);
  }
});

test('sorts a mixed collection into what fits and what does not, each with its reason', async () => {
  holds(
    project('GOODMOD1'),
    project('FORGE111', { loaders: ['forge', 'neoforge'] }),
    project('OLDMOD11', { game_versions: ['1.20.1'] }),
    project('NOPAIR11', { noBuild: true }),
    project('CLIENT11', { environment: 'client_only' }),
    project('CLIENT22', { server_side: 'unsupported' }),
    project('PLUGIN11', { loaders: ['paper'] }),
    project('DATAPK11', { loaders: ['datapack'] }),
    project('SHADER11', { project_type: 'shader', loaders: ['iris'] }),
    project('RESPCK11', { project_type: 'resourcepack', loaders: ['minecraft'] }),
    project('MODPCK11', { project_type: 'modpack' }),
    'GONE1111'
  );
  const p = await preview();
  assert.deepEqual(
    p.items.filter((i) => i.state === 'ready').map((i) => i.projectId),
    ['GOODMOD1', 'DATAPK11']
  );
  assert.equal(p.by.DATAPK11.kind, 'datapack');
  assert.equal(p.label, 'Fabric on Minecraft 1.21.8');
  assert.equal(p.by.FORGE111.reason, 'Made for Forge, NeoForge, not for Fabric.');
  assert.equal(p.by.OLDMOD11.reason, 'No version for Fabric on Minecraft 1.21.8.');
  assert.equal(p.by.NOPAIR11.reason, 'No version for Fabric on Minecraft 1.21.8.');
  assert.match(p.by.CLIENT11.reason, /player's game/);
  assert.match(p.by.CLIENT22.reason, /player's game/);
  assert.match(p.by.PLUGIN11.reason, /This is a plugin/);
  assert.match(p.by.SHADER11.reason, /Shaders/);
  assert.match(p.by.RESPCK11.reason, /Resource packs/);
  assert.match(p.by.MODPCK11.reason, /own server/);
  assert.equal(p.by.GONE1111.reason, 'No longer on Modrinth.');
  assert.ok(!calls.includes('/v2/project/OLDMOD11/version'), 'a version the project never had costs no request');
  assert.ok(!('build' in p.by.GOODMOD1), 'download details stay on the panel');
});

test('a plugin server takes plugins, a Vanilla server only datapacks', async () => {
  holds(
    project('PLUGIN11', { loaders: ['paper', 'spigot'] }),
    project('GOODMOD1'),
    project('DATAPK11', { loaders: ['datapack'] })
  );
  const paper = await preview(PAPER);
  assert.deepEqual([paper.by.PLUGIN11.state, paper.by.PLUGIN11.kind], ['ready', 'plugin']);
  assert.match(paper.by.GOODMOD1.reason, /runs plugins/);
  db.run("UPDATE servers SET type = 'VANILLA' WHERE id = ?", PAPER);
  try {
    const vanilla = await preview(PAPER);
    assert.equal(vanilla.by.DATAPK11.state, 'ready');
    assert.match(vanilla.by.GOODMOD1.reason, /Vanilla/);
  } finally {
    db.run("UPDATE servers SET type = 'PAPER' WHERE id = ?", PAPER);
  }
});

test('dependencies come along, also those of dependencies, and a missing one blocks what needs it', async () => {
  holds(
    project('NEEDSLIB', { deps: ['LIB11111'] }),
    project('NEEDSBAD', { deps: ['DEEP1111'], title: 'Needs Bad' }),
    project('LOOPAAAA', { deps: ['LOOPBBBB'] }),
    project('CLIENT11', { environment: 'client_only' }),
    project('NEEDSCLI', { deps: ['CLIENT11'] })
  );
  project('LIB11111', { deps: ['LIB22222'] });
  project('LIB22222');
  project('DEEP1111', { deps: ['OLDLIB11'], title: 'Deep' });
  project('OLDLIB11', { game_versions: ['1.12.2'], title: 'Old Lib' });
  project('LOOPBBBB', { deps: ['LOOPAAAA'] });
  const p = await preview();
  assert.equal(p.by.NEEDSLIB.state, 'ready');
  assert.deepEqual(
    p.deps.filter((d) => d.state === 'ready').map((d) => d.projectId),
    ['LIB11111', 'LOOPBBBB', 'CLIENT11', 'LIB22222']
  );
  assert.equal(p.by.NEEDSBAD.state, 'blocked');
  assert.match(p.by.NEEDSBAD.reason, /^Needs Deep, which can't be installed here: needs Old Lib, .*no version for/);
  assert.equal(p.by.LOOPAAAA.state, 'ready');
  assert.equal(p.by.NEEDSCLI.state, 'ready', 'a needed mod is not left out for being client-side');
});

test('what the server has is recognised by project, by file, and by name', async () => {
  holds(
    project('BYIDAAAA'),
    project('BYFILEAA', { slug: 'byfile' }),
    project('BYNAMEAA', { title: 'Jade 🔍 [Fabric]' }),
    project('NEWMOD11', { deps: ['BYNAMEAA'] })
  );
  const dir = dataPath('servers', FABRIC, 'mods');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'renamed.jar'), 'a');
  fs.writeFileSync(path.join(dir, 'byfile-1.0.jar.disabled'), 'b');
  fs.writeFileSync(path.join(dir, 'jade-fabric-0.9.jar'), 'c');
  db.run(
    `INSERT INTO library_files (id, category, name, filename, rel_path, sha256, size_bytes, platform, project_id)
     VALUES ('lib_x', 'mod', 'Some mod', 'renamed.jar', 'library/mods/x', 'sha-x', 1, 'modrinth', 'BYIDAAAA')`
  );
  db.run(
    `INSERT INTO server_content (id, server_id, library_id, kind, managed_by, name, filename)
     VALUES ('sc_x', ?, 'lib_x', 'mod', 'overlay', 'Some mod', 'renamed.jar')`,
    FABRIC
  );
  const p = await preview();
  assert.deepEqual(
    p.items.map((i) => i.state),
    ['installed', 'installed', 'installed', 'ready']
  );
  assert.deepEqual(p.deps, [], 'an installed dependency is not brought in again');
});

test('a big collection is read in parts, and a check Modrinth does not answer is said', async () => {
  const ids = Array.from({ length: 230 }, (_, i) => project(`P${String(i).padStart(7, '0')}`));
  projects[ids[201]].broken = true;
  projects[ids[202]].deps = [ids[201]];
  holds(...ids);
  const p = await preview(FABRIC, { offset: 200 });
  assert.equal(p.collection.total, 230);
  assert.deepEqual([p.offset, p.items.length, p.items[0].projectId], [200, 30, ids[200]]);
  assert.equal(p.items[1].state, 'unchecked');
  assert.equal(p.items[2].state, 'unchecked');
  assert.ok(calls.length < 40, 'only this part is looked up');
});

test('private, empty, missing and mistyped collections each get a sentence, not an error code', async () => {
  const url = `/api/servers/${FABRIC}/mods/collection/preview`;
  const gone = await app.req('POST', url, { cookie, body: { collection: LINK } });
  assert.equal(gone.status, 404);
  assert.match(gone.json.error, /private, empty, or deleted/);
  const typo = await app.req('POST', url, { cookie, body: { collection: 'https://modrinth.com/mod/sodium' } });
  assert.equal(typo.status, 400);
  assert.match(typo.json.error, /Paste a Modrinth collection link/);
  collection = { id: 'AbCd1234', name: 'x', projects: 'soon' };
  const changed = await app.req('POST', url, { cookie, body: { collection: LINK } });
  assert.equal(changed.status, 424);
  assert.match(changed.json.error, /does not understand/);
  const stub = globalThis.fetch;
  globalThis.fetch = (input, init) =>
    String(input).includes('api.modrinth.com') ? Promise.reject(new TypeError('fetch failed')) : stub(input, init);
  db.run('DELETE FROM api_cache');
  const offline = await app.req('POST', url, { cookie, body: { collection: LINK } });
  globalThis.fetch = stub;
  assert.equal(offline.status, 424);
  assert.match(offline.json.error, /can't be reached/);
});

test('a library that is there but turned off does not count as had', async () => {
  holds(project('NEEDSLIB', { deps: ['LIB11111'] }), project('LIB11111', { title: 'Some Lib', slug: 'somelib' }));
  const dir = dataPath('servers', FABRIC, 'mods');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['somelib-1.0.jar.disabled', 'some-lib-0.9.jar.disabled']) {
    fs.writeFileSync(path.join(dir, name), 'x');
    const p = await preview();
    assert.deepEqual([p.by.LIB11111.state, p.by.LIB11111.off], ['installed', true], name);
    assert.equal(p.by.NEEDSLIB.state, 'blocked', name);
    assert.equal(p.by.NEEDSLIB.reason, 'Needs Some Lib, which is turned off on this server. Turn it on first.');
    const report = await collections.installForServer(FABRIC, { collection: LINK, projects: ['NEEDSLIB'] });
    assert.deepEqual([report.installed.length, report.failed.length, downloads.length], [0, 1, 0]);
    fs.rmSync(path.join(dir, name));
  }
  // The same when only the panel's record tells which project the file is.
  fs.writeFileSync(path.join(dir, 'renamed.jar.disabled'), 'x');
  db.run(
    `INSERT INTO library_files (id, category, name, filename, rel_path, sha256, size_bytes, platform, project_id)
     VALUES ('lib_off', 'mod', 'Other name', 'renamed.jar', 'library/mods/off', 'sha-off', 1, 'modrinth', 'LIB11111')`
  );
  db.run(
    `INSERT INTO server_content (id, server_id, library_id, kind, managed_by, name, filename)
     VALUES ('sc_off', ?, 'lib_off', 'mod', 'overlay', 'Other name', 'renamed.jar')`,
    FABRIC
  );
  assert.equal((await preview()).by.NEEDSLIB.state, 'blocked');
  fs.renameSync(path.join(dir, 'renamed.jar.disabled'), path.join(dir, 'renamed.jar'));
  const on = await preview();
  assert.deepEqual([on.by.LIB11111.state, on.by.LIB11111.off, on.by.NEEDSLIB.state], ['installed', false, 'ready']);
});

test('a pack mod that is being left out does not count as had while its file is still there', async (t) => {
  holds(project('NEEDSLIB', { deps: ['LIB11111'] }), project('LIB11111', { title: 'Some Lib', slug: 'somelib' }));
  const mods = require('../src/services/mods');
  const file = dataPath('servers', FABRIC, 'mods', 'some-lib-0.9.jar');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
  t.after(() => fs.rmSync(file));
  t.mock.method(mods, 'isPackServer', () => true); // its files are recognised from disk as well
  const listed = { file: 'some-lib-0.9.jar', name: 'Some Lib', kind: 'mod', source: 'pack', enabled: true };
  const list = t.mock.method(mods, 'listContent', async () => [{ ...listed, leavingOut: true }]);
  assert.equal((await preview()).by.NEEDSLIB.state, 'blocked');
  list.mock.mockImplementation(async () => [listed]);
  assert.equal((await preview()).by.NEEDSLIB.state, 'ready');
});

test('once Modrinth refuses or hangs, the rest reads as not checked without being asked for', async () => {
  const hang = () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  for (const answer of [() => reply(429, {}), hang]) {
    db.run('DELETE FROM api_cache');
    projects = {};
    calls = [];
    const ids = Array.from({ length: 99 }, (_, i) => project(`P${String(i).padStart(7, '0')}`));
    projects[ids[0]].deps = [project('CLIENT11', { environment: ['client_only'] }), 'LIB11111'];
    project('LIB11111');
    projects[ids[98]].loaders = ['forge'];
    holds(...ids, 'CLIENT11');
    const answered = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const version = /project\/([^/]+)\/version/.exec(String(input));
      if (!version || version[1] === ids[0]) return answered(input, init);
      calls.push('refused');
      return answer();
    };
    const p = await preview();
    globalThis.fetch = answered;
    assert.ok(calls.filter((c) => c === 'refused').length <= 6, 'only those already on their way');
    assert.equal(calls.filter((c) => c === '/v2/projects').length, 1, 'dependencies are not asked for either');
    assert.equal(p.by[ids[0]].state, 'unchecked', 'what it needs was never looked at');
    assert.equal(p.by[ids[50]].state, 'unchecked');
    assert.equal(p.by[ids[98]].state, 'blocked', 'what needs no request is still said');
  }
});

async function finished(taskId) {
  const tasks = require('../src/services/tasks');
  while (tasks.getTask(taskId).state === 'running') await new Promise((r) => setImmediate(r));
  return tasks.getTask(taskId);
}

test('installs the picked ones after what they need, and reports the rest with reasons', async () => {
  holds(
    project('PICKED11', { deps: ['LIB11111'] }),
    project('UNPICKED'),
    project('FAILDEP1', { deps: ['BADLIB11'], title: 'Fail Dep' }),
    project('FORGE111', { loaders: ['forge'] })
  );
  project('LIB11111');
  project('BADLIB11', { title: 'Bad Lib' });
  failing.add('BADLIB11');
  const r = await app.req('POST', `/api/servers/${FABRIC}/mods/collection`, {
    cookie,
    body: { collection: LINK, projects: ['PICKED11', 'FAILDEP1', 'FORGE111', 'NOTINIT1'] },
  });
  assert.equal(r.status, 202);
  const task = await finished(r.json.taskId);
  assert.equal(task.state, 'done', task.error);
  assert.deepEqual(downloads, ['LIB11111', 'PICKED11', 'BADLIB11']);
  assert.deepEqual(task.result.installed, [
    { name: 'LIB11111', version: '1.0', dependency: true },
    { name: 'PICKED11', version: '1.0', dependency: false },
  ]);
  assert.deepEqual(task.result.failed, [
    { name: 'FORGE111', reason: 'Made for Forge, not for Fabric.' },
    { name: 'Bad Lib', reason: 'The checksum did not match.' },
    { name: 'Fail Dep', reason: 'Left out because Bad Lib, which it needs, failed.' },
  ]);
  assert.deepEqual(fs.readdirSync(dataPath('servers', FABRIC, 'mods')).sort(), [
    'lib11111-1.0.jar',
    'picked11-1.0.jar',
  ]);
  const event = db.get('SELECT summary FROM events WHERE server_id = ? ORDER BY rowid DESC LIMIT 1', FABRIC);
  assert.equal(event.summary, 'Modrinth collection "My mods": 2 installed, 3 not installed.');
});

test('a set that does not fit the disk quota is refused before anything is downloaded', async () => {
  holds(project('BIGONE11', { size: 600 }), project('BIGTWO11', { size: 600 }));
  db.run('UPDATE servers SET disk_quota_bytes = 1000 WHERE id = ?', FABRIC);
  await assert.rejects(
    collections.installForServer(FABRIC, { collection: LINK, projects: ['BIGONE11', 'BIGTWO11'] }),
    /disk quota/
  );
  assert.deepEqual(downloads, []);
});

test('the wizard judges for its own loader and version and gets builds to pick from', async () => {
  holds(project('GOODMOD1'), project('FORGE111', { loaders: ['forge'] }));
  const r = await app.req('POST', '/api/mods/collection/preview', {
    cookie,
    body: { collection: LINK, loader: 'forge', mc: MC },
  });
  assert.equal(r.status, 200);
  const [fabricOnly, forge] = r.json.preview.items;
  assert.equal(fabricOnly.state, 'blocked');
  assert.equal(forge.builds[0].versionId, 'v-FORGE111');
});

test('needs the Content permission on that server', async () => {
  const auth = require('../src/services/auth');
  const permissions = require('../src/services/permissions');
  const people = {};
  for (const role of ['viewer', 'operator']) {
    const user = await auth.createUser(
      { username: `coll_${role}`, password: 'longenough123', role },
      { actor: 'test' }
    );
    const login = await app.req('POST', '/login', { body: { username: `coll_${role}`, password: 'longenough123' } });
    people[role] = { id: user.id, cookie: login.setCookie.map((c) => c.split(';')[0]).join('; ') };
  }
  holds(project('GOODMOD1'));
  const ask = (who, server, what = '/preview') =>
    app
      .req('POST', `/api/servers/${server}/mods/collection${what}`, {
        cookie: people[who].cookie,
        body: { collection: LINK, projects: ['GOODMOD1'] },
      })
      .then((r) => r.status);
  assert.equal(await ask('viewer', FABRIC), 403);
  assert.equal(await ask('viewer', FABRIC, ''), 403);
  assert.equal(await ask('operator', FABRIC), 200);
  const grant = await app.req('PUT', `/api/permissions/${people.viewer.id}/${FABRIC}`, {
    cookie,
    body: { perms: ['content'] },
  });
  assert.equal(grant.status, 200);
  assert.equal(await ask('viewer', FABRIC), 200, 'allowed on the granted server');
  assert.equal(await ask('viewer', PAPER), 403, 'and only there');
  for (const route of ['collection', 'collection/preview']) {
    assert.ok(permissions.CAPABILITY_INFO.content.reach.includes(`POST /api/servers/:id/mods/${route}`));
  }
});
