'use strict';

// Cleanroom servers (#143): Minecraft 1.12.2 with Forge mods on Java 25. They
// have to start without anybody at the console, take Forge mods, and never be
// offered another Minecraft version. No network and no Docker.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const app = require('./helpers/app');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const tasks = require('../src/services/tasks');
const containers = require('../src/docker/containers');
const images = require('../src/docker/images');
const servers = require('../src/services/servers');
const mods = require('../src/services/mods');
const cleanroom = require('../src/services/cleanroom');
const { pickJavaTag } = require('../src/services/javaMatrix');
const loaderVersions = require('../src/services/loaderVersions');

const CONFIG = ['config', 'forge_early.cfg'];
const ANSWER = /^ {4}B:DISABLE_PATCH_MOD_CHECK=true$/m;
let cookie;

function cache(key, value) {
  db.run(
    `INSERT INTO api_cache (key, value_json, fetched_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, fetched_at = excluded.fetched_at`,
    key,
    JSON.stringify(value)
  );
}

let port = 28900;
function seed(id, { mc = '1.12.2', env = {} } = {}) {
  port += 2;
  db.run(
    `INSERT INTO servers (id, display_name, type, mc_version, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status, update_policy, env_json)
     VALUES (?, ?, 'CLEANROOM', ?, ?, ?, 'x', 1024, 1536, 'stopped', 'notify', ?)`,
    ...[id, id, mc, port, port + 1, JSON.stringify(env)]
  );
  fs.mkdirSync(dataPath('servers', id), { recursive: true });
  return id;
}

test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
  cache('loader:cleanroom', { versions: ['0.5.0-alpha', '0.7.9-alpha', '0.7.21-alpha', '0.7.20-alpha'] });
  cache('mojang-version-manifest', {
    latest: { release: '26.3', snapshot: '26.3' },
    versions: ['26.3', '1.12.2'].map((id) => ({ id, type: 'release', releaseTime: '2026-01-01T00:00:00Z' })),
  });
});
test.after(() => app.stop());

test('the setting that skips the question goes into an existing config without touching the rest', () => {
  assert.equal(cleanroom.withoutQuestion(''), 'general {\n    B:DISABLE_PATCH_MOD_CHECK=true\n}\n');
  const own = '# Configuration file\r\n\r\ngeneral {\r\n    B:OTHER=false\r\n}\r\n';
  const after = cleanroom.withoutQuestion(own);
  assert.match(after, /general \{\r\n {4}B:DISABLE_PATCH_MOD_CHECK=true\n {4}B:OTHER=false\r\n\}/);
  assert.equal(cleanroom.withoutQuestion(after), after);
  const decided = 'general {\n    B:DISABLE_PATCH_MOD_CHECK=false\n}\n';
  assert.equal(cleanroom.withoutQuestion(decided), decided, 'a choice made by hand stays');
});

test('created: always 1.12.2 on Java 25, with the question answered before the container exists', async (t) => {
  /** @type {any} */
  let built;
  // A new server gets a backup schedule, whose timer would keep this file running.
  t.mock.method(require('../src/services/scheduler'), 'createSchedule', () => {});
  t.mock.method(images, 'ensureImage', async () => {});
  t.mock.method(images, 'ensureRecentImage', async () => {});
  t.mock.method(containers, 'inspectStatus', async () => ({ exists: false, status: 'stopped' }));
  t.mock.method(require('../src/services/ports'), 'probe', async () => true);
  t.mock.method(containers, 'chownDataDir', async () => {});
  t.mock.method(containers, 'createContainer', async (spec) => {
    const [{ id }] = db.all('SELECT id FROM servers');
    built = { spec, config: fs.readFileSync(dataPath('servers', id, ...CONFIG), 'utf8') };
    return 'c_1';
  });
  const { id } = await servers.createServer({ name: 'Old Mods', type: 'CLEANROOM', mcVersion: '26.3' });
  assert.equal(servers.getServer(id).mc_version, '1.12.2');
  assert.match(built.config, ANSWER);
  assert.match(JSON.stringify(built.spec), /java25/);
  db.run('DELETE FROM servers');
});

test('a Java it cannot start on is refused, automatic and newer ones are fine', () => {
  assert.equal(pickJavaTag('1.12.2', 'CLEANROOM'), 'java25');
  assert.equal(pickJavaTag('1.12.2', 'FORGE'), 'java8');
  assert.throws(() => cleanroom.assertJava('CLEANROOM', 'java8'), /needs Java 25 or newer/);
  for (const ok of ['', null, 'java25', 'latest']) cleanroom.assertJava('CLEANROOM', ok);
  cleanroom.assertJava('FORGE', 'java8');
  const id = seed('srv_cr_java');
  assert.throws(() => servers.updateServer(id, { javaTag: 'java21' }, { actor: 'test' }), /needs Java 25 or newer/);
});

test('its builds are listed newest first, and mod sites are asked for Forge', async () => {
  const r = await app.req('GET', '/api/loaders/versions?loader=cleanroom&mc=1.12.2', { cookie });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.builds.map((b) => b.version).filter(Boolean), [
    '0.7.21-alpha',
    '0.7.20-alpha',
    '0.7.9-alpha',
    '0.5.0-alpha',
  ]);
  assert.equal(loaderVersions.ENV_KEY?.cleanroom || loaderVersions.envKeyFor('cleanroom'), 'CLEANROOM_LOADER_VERSION');
  assert.equal(mods.loaderOf({ type: 'CLEANROOM' }), 'forge');
});

test('the wizard way: the chosen build, the two mods it asks for, and the picked mods', async (t) => {
  /** @type {any} */
  let input;
  const got = [];
  t.mock.method(servers, 'startServer', async () => {});
  t.mock.method(servers, 'createServer', async (body) => {
    input = body;
    return servers.getServer(seed('srv_cr_wizard'));
  });
  t.mock.method(mods, 'installFromUrl', async (_id, ref) => {
    got.push(ref);
    if (/Scalar/.test(ref)) throw new Error('GitHub did not answer.');
  });
  const r = await app.req('POST', '/api/servers/from-mods', {
    cookie,
    body: { name: 'Old Mods', loader: 'cleanroom', mcVersion: '1.12.2', loaderVersion: '0.7.20-alpha', mods: [] },
  });
  assert.equal(r.status, 202, r.text);
  let task;
  for (let i = 0; i < 200 && (!task || task.state === 'running'); i++) {
    await new Promise((done) => setTimeout(done, 10));
    task = tasks.getTask(r.json.taskId);
  }
  assert.equal(task.state, 'done', task.error);
  assert.deepEqual([input.type, input.env.CLEANROOM_LOADER_VERSION], ['CLEANROOM', '0.7.20-alpha']);
  assert.deepEqual(
    got,
    cleanroom.COMPANION_MODS.map((m) => m.url)
  );
  assert.deepEqual([task.result.installed, task.result.total], [0, 0]);
  assert.match(
    task.result.failed.join(),
    /Scalar \(GitHub did not answer\.\)/,
    'a failed one is said, and stops nothing'
  );
  assert.equal(
    db.get("SELECT summary FROM events WHERE server_id = 'srv_cr_wizard' AND type = 'mod-install-failed'")?.summary,
    'Not installed while the server was created: Scalar. You can add it on the Mods tab.',
    'and it is still said after the page has changed'
  );
});

test('it is never offered, and never takes, another Minecraft version', async () => {
  const id = seed('srv_cr_fixed');
  const findings = await require('../src/updates/checker').checkAll();
  assert.deepEqual(
    findings.filter((f) => f.kind === 'mc_version'),
    []
  );
  const options = await app.req('GET', `/api/servers/${id}/mcversion/options`, { cookie });
  assert.match(options.json.locked, /only exists for Minecraft 1\.12\.2/);
  const up = { targetVersion: '1.20.1', force: true };
  assert.equal((await app.req('POST', `/api/servers/${id}/mcversion/upgrade`, { cookie, body: up })).status, 409);
  const patch = await app.req('PATCH', `/api/servers/${id}`, { cookie, body: { mcVersion: '1.20.1' } });
  assert.equal(patch.status, 409);
  const page = (await app.req('GET', `/servers/${id}/updates`, { cookie })).text;
  assert.match(page, /only exists for Minecraft 1\.12\.2/);
  assert.doesNotMatch(page, /No Version Check Yet/);
});
