'use strict';

// Updating the panel from its Settings page: who may, what each version offers, when it is
// refused, and what the panel writes down about it. The switch itself is in
// self-update-switch.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const app = require('./helpers/app');
const connect = require('../src/docker/connect');
/** @type {any} */
let docker = null;
connect.getDocker = /** @type {any} */ (() => docker);

const db = require('../src/db');
const tasks = require('../src/services/tasks');
const opLock = require('../src/services/opLock');
const panelHold = require('../src/services/panelHold');
const settings = require('../src/services/settings');
const panelUpdate = require('../src/services/panelUpdate');
const images = require('../src/docker/images');
const snapshots = require('../src/storage/panelSnapshots');
const { dataPath } = require('../src/storage/pathGuard');
const install = require('../src/services/selfUpdate/install');
const stateFile = require('../src/services/selfUpdate/stateFile');
const selfUpdate = require('../src/services/selfUpdate');
const { IMAGE } = require('../src/services/selfUpdate/official');

const recorded = require('./fixtures/panel-container.json');
const CURRENT = require('../package.json').version;
const [major, minor] = CURRENT.split('.').map(Number);
const NEWEST = `${major}.${minor + 2}.0`;
const NEXT = `${major}.${minor + 1}.0`;
const OLDER = `${major}.${minor - 1}.0`;
const OLDEST = '0.1.0';
const API = '/api/settings/panel-update';

const cookies = {};
test.before(async () => {
  await app.start();
  cookies.admin = await app.adminCookie();
  const auth = require('../src/services/auth');
  for (const role of ['operator', 'viewer']) {
    await auth.createUser({ username: `its-${role}`, password: 'password-12345', role }, { actor: 'test' });
    const r = await app.req('POST', '/login', { body: { username: `its-${role}`, password: 'password-12345' } });
    cookies[role] = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  }
});
test.after(() => app.stop());

/** What install.inspectInstall() says about a panel that can replace itself. */
const able = (changes = {}) => ({
  ...install.describeContainer({ container: structuredClone(recorded.container), podman: false, rootless: false }),
  raw: { container: structuredClone(recorded.container), image: recorded.image },
  canUpdate: true,
  why: null,
  ...changes,
});

let how;
test.beforeEach((t) => {
  how = able();
  docker = null;
  stateFile.remove();
  panelHold.release();
  settings.remove('panel_update_result');
  db.run("DELETE FROM events WHERE type LIKE 'panel-up%'");
  for (const s of snapshots.list()) fs.rmSync(dataPath('backups', '_panel', s.file));
  const mock = /** @type {any} */ (t).mock.method;
  const m = mock.bind(/** @type {any} */ (t).mock);
  m(install, 'inspectInstall', async () => how);
  m(panelUpdate, 'checkLatest', async () => ({ current: CURRENT, latest: { version: NEWEST }, isNewer: true }));
  m(panelUpdate, 'listReleases', async () =>
    [NEWEST, NEXT, CURRENT, OLDER, OLDEST].map((version) => ({ version, notesUrl: `x/${version}`, publishedAt: null }))
  );
});

const snapshotOf = (version, day = '01') => {
  const file = `pre-upgrade-2026-01-${day}-00-00-00-v${version}-to-v${NEXT}.db`;
  fs.mkdirSync(dataPath('backups', '_panel'), { recursive: true });
  fs.writeFileSync(dataPath('backups', '_panel', file), 'x');
  return file;
};
const events = () => db.all("SELECT type, actor, summary FROM events WHERE type LIKE 'panel-up%' ORDER BY id");
const post = (body, who = 'admin', headers = {}) => app.req('POST', API, { cookie: cookies[who], body, headers });
/** Wait for a task to end, and give it back. */
async function ended(id) {
  for (;;) {
    const task = tasks.get ? tasks.get(id) : tasks.listTasks().find((t) => t.id === id);
    if (task && task.state !== 'running') return task;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('only admins: not to look, not to start, not to follow, not to dismiss', async () => {
  for (const who of ['operator', 'viewer']) {
    for (const [method, path] of [
      ['GET', API],
      ['GET', `${API}/status`],
      ['POST', API],
      ['DELETE', `${API}/result`],
    ]) {
      const body = method === 'POST' ? { version: NEXT } : undefined;
      assert.equal(
        (await app.req(method, path, { cookie: cookies[who], body })).status,
        403,
        `${who} ${method} ${path}`
      );
    }
  }
  assert.equal((await app.req('POST', API, { body: { version: NEXT } })).status, 401);
  assert.equal((await app.req('GET', `${API}/status`, { cookie: cookies.admin })).status, 200);
  assert.equal(events().length, 0);
});

test('another site can not start one', async () => {
  const r = await post({ version: NEXT }, 'admin', { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(r.status, 403);
});

test('each version says what can be done to get there', async () => {
  const byVersion = async () => {
    const r = await app.req('GET', API, { cookie: cookies.admin });
    assert.equal(r.status, 200);
    assert.ok(!r.text.includes('an owner value'), 'nothing of the environment');
    return Object.fromEntries(r.json.releases.map((x) => [x.version, x]));
  };
  let v = await byVersion();
  assert.deepEqual(
    [NEWEST, NEXT, CURRENT, OLDER].map((x) => [v[x].relation, v[x].action]),
    [
      ['newer', 'update'],
      ['newer', 'update'],
      ['installed', 'none'],
      ['older', 'none'],
    ]
  );
  assert.equal(v[NEWEST].note, null, 'following the newest version, there is nothing to change');
  assert.match(v[NEXT].note, new RegExp(`:v${NEXT.replaceAll('.', '\\.')} in the docker run command`));
  assert.match(v[OLDER].why, /can't read the database of a newer version.*no panel snapshot/);

  // A snapshot from that version or before it, never from a newer one, and the newest of them.
  snapshotOf(CURRENT, '09');
  assert.equal((await byVersion())[OLDER].action, 'none');
  snapshotOf(OLDEST, '01');
  const best = snapshotOf(OLDER, '05');
  v = await byVersion();
  assert.equal(v[OLDER].action, 'back');
  assert.equal(v[OLDER].snapshot.file, best);
  assert.equal(v[OLDEST].snapshot.version, OLDEST);

  // The same where the panel can't do it by itself.
  how = able({ canUpdate: false, why: 'Because.', hasCommand: true });
  v = await byVersion();
  assert.equal(v[NEWEST].action, 'command');
  assert.equal(v[NEWEST].why, 'Because.');
  assert.ok(v[NEWEST].command.lines.length > 1);
  assert.equal(v[OLDER].action, 'by-hand');
});

test('a fixed version in the Compose file is said in the dialog, with the file', () => {
  const c = structuredClone(recorded.container);
  c.Config.Image = `${IMAGE}:v${CURRENT}`;
  Object.assign(c.Config.Labels, {
    'com.docker.compose.project': 'msm',
    'com.docker.compose.service': 'panel',
    'com.docker.compose.project.working_dir': '/opt/msm',
    'com.docker.compose.project.config_files': '/opt/msm/docker-compose.yml',
  });
  const pinned = { ...install.describeContainer({ container: c, podman: false, rootless: false }), canUpdate: true };
  const { note } = selfUpdate.choice({ version: NEWEST, notesUrl: '', publishedAt: null }, pinned, true);
  assert.match(
    note,
    new RegExp(`set the image to .*:v${NEWEST} in your Compose file \\(/opt/msm/docker-compose\\.yml\\)`)
  );
});

test('only released versions, and only what the page offered', async () => {
  for (const version of ['9.9.9', `${NEXT}@sha256:abc`, `v${NEXT}`, 'latest', '../x']) {
    const r = await post({ version });
    assert.equal(r.status, 400, version);
  }
  assert.equal((await post({})).status, 400);
  assert.equal((await post({ version: CURRENT })).status, 409);
  assert.equal((await post({ version: OLDER })).status, 409);
  const file = snapshotOf(OLDER);
  assert.equal((await post({ version: OLDER, snapshot: 'something-else.db' })).status, 409);
  assert.equal((await post({ version: OLDER, snapshot: `../${file}` })).status, 409);
  how = able({ canUpdate: false, why: 'This is Podman.', hasCommand: true });
  const r = await post({ version: NEXT });
  assert.equal(r.status, 409);
  assert.equal(r.json.error, 'This is Podman.');
  assert.equal(events().length, 0);
});

test('nothing starts while a task or a server operation runs, or another update', async () => {
  let finish = () => {};
  const work = new Promise((resolve) => (finish = () => resolve(undefined)));
  const id = tasks.run('Creating backup…', { actor: 'x' }, () => work);
  let r = await post({ version: NEXT });
  assert.equal(r.status, 409);
  assert.match(r.json.error, /^The panel is still busy with "Creating backup"\. Wait/);
  finish();
  await ended(id);

  let release = () => {};
  const held = opLock.guardOp('restore', () => new Promise((resolve) => (release = () => resolve(undefined))))('srv');
  await new Promise((resolve) => setImmediate(resolve));
  r = await post({ version: NEXT });
  assert.equal(r.status, 409);
  assert.match(r.json.error, /busy with one of your servers/);
  release();
  await held;

  // Between two steps of a pack update no single operation runs, but the work isn't over.
  const between = opLock.holdServer('srv', 'pack update');
  r = await post({ version: NEXT });
  assert.equal(r.status, 409);
  between();

  stateFile.write(/** @type {any} */ ({ id: 'other', phase: 'waiting', from: CURRENT, to: NEXT }));
  r = await post({ version: NEXT });
  assert.match(r.json.error, /already being updated/);
  assert.equal(events().length, 0);
});

test('while the panel is about to stop, nothing new begins', async () => {
  panelHold.hold();
  assert.throws(() => tasks.run('Installing…', {}, async () => {}), /being updated/);
  await assert.rejects(opLock.guardOp('start', async () => {})('srv'), { status: 409, code: 'BUSY' });
  panelHold.release();
  await opLock.guardOp('start', async () => {})('srv');
});

test('a version that can not be downloaded changes nothing, and the history says so', async (t) => {
  t.mock.method(images, 'pullImage', async () => {
    throw new Error('connect ECONNREFUSED');
  });
  const { json } = await post({ version: NEXT });
  const task = await ended(json.taskId);
  assert.equal(task.state, 'failed');
  assert.match(task.error, new RegExp(`^Version ${NEXT} could not be downloaded\\..*Nothing was changed\\.$`));
  assert.equal(stateFile.read(), null);
  assert.deepEqual(snapshots.list(), []);
  assert.deepEqual(
    events().map((e) => [e.type, e.actor]),
    [
      ['panel-update', 'admin'],
      ['panel-update-failed', 'admin'],
    ]
  );
  await opLock.guardOp('start', async () => {})('srv'); // nothing is held back anymore
});

/** A Docker that takes the helper, and lets it say that it runs. */
function helperDocker({ starts = true } = {}) {
  const made = [];
  const notThere = async () => {
    throw Object.assign(new Error('no such container'), { statusCode: 404 });
  };
  docker = {
    getImage: () => ({ inspect: async () => ({ ...recorded.image, Id: 'sha256:new' }) }),
    getContainer: () => ({ inspect: notThere, remove: notThere }),
    createContainer: async (spec) => {
      made.push(spec);
      return {
        id: 'helper',
        start: async () => {
          if (!starts) throw new Error('no');
          stateFile.write({ .../** @type {any} */ (stateFile.read()), phase: 'creating' });
        },
      };
    },
  };
  return made;
}

test('the helper gets the data folder and the socket, and none of the owner`s environment', async (t) => {
  t.mock.method(images, 'pullImage', async () => {});
  t.mock.method(install, 'socketPath', () => '/var/run/docker.sock');
  const made = helperDocker();
  const { json } = await post({ version: NEXT });
  const task = await ended(json.taskId);
  assert.equal(task.state, 'done', task.error || '');
  assert.deepEqual(task.result.rescue, [
    'docker stop minecraft-server-manager-new',
    'docker start minecraft-server-manager',
  ]);
  const [spec] = made;
  assert.equal(spec.Image, recorded.container.Image, 'the version that runs, by its id');
  assert.deepEqual(spec.HostConfig.VolumesFrom, [recorded.container.Id]);
  assert.equal(spec.HostConfig.NetworkMode, 'none');
  assert.deepEqual(
    spec.Env.map((e) => e.split('=')[0]),
    ['DATA_DIR', 'DOCKER_HOST', 'SESSION_SECRET']
  );
  assert.ok(!JSON.stringify(spec).includes('an owner value'));
  assert.ok(!fs.readFileSync(dataPath('.panel-update.json'), 'utf8').includes('an owner value'));
  const state = /** @type {any} */ (stateFile.read());
  assert.equal(state.image, `${IMAGE}:latest`);
  assert.equal(snapshots.list()[0].file, state.snapshot);
  assert.throws(() => panelHold.assertOpen(), /being updated/);

  // And the next panel reads how it went.
  await selfUpdate.conclude({ ...state, phase: 'undone', reason: 'The new version stopped.', details: 'log' });
  assert.equal(stateFile.read(), null);
  assert.equal(
    events().at(-1).summary,
    `Updating the panel to version ${NEXT} failed, so it is on ${CURRENT} again. The new version stopped.`
  );
  const page = await app.req('GET', '/settings', { cookie: cookies.admin, headers: { Accept: 'text/html' } });
  assert.match(page.text, new RegExp(`Updating to version ${NEXT} failed, so the panel is on ${CURRENT} again\\.`));
  assert.equal((await app.req('DELETE', `${API}/result`, { cookie: cookies.admin })).status, 200);
  assert.equal(settings.get('panel_update_result'), null);
});

test('a container name that somebody else has is said with what to do about it', async () => {
  helperDocker();
  const done = {
    id: 'kept',
    phase: 'done',
    from: OLDER,
    to: CURRENT,
    actor: 'admin',
    name: 'panel',
    keptName: 'panel-new',
  };
  await selfUpdate.conclude(/** @type {any} */ (done));
  assert.equal(
    events().at(-1).summary,
    `The panel was updated from version ${OLDER} to ${CURRENT}. Its container is called panel-new, because another container has the name panel.`
  );
  const page = await app.req('GET', '/settings', { cookie: cookies.admin, headers: { Accept: 'text/html' } });
  assert.match(page.text, /now runs in the container panel-new, because another container has the name panel\./);
  assert.match(page.text, /docker stop panel\ndocker rm panel\ndocker rename panel-new panel</);
});

test('a helper that does not start leaves the panel as it was', async (t) => {
  t.mock.method(images, 'pullImage', async () => {});
  t.mock.method(install, 'socketPath', () => '/var/run/docker.sock');
  helperDocker({ starts: false });
  const { json } = await post({ version: NEXT });
  const task = await ended(json.taskId);
  assert.equal(task.state, 'failed');
  assert.match(task.error, /could not be started\. Nothing was changed\.$/);
  assert.equal(stateFile.read(), null);
  panelHold.assertOpen();
});

test('a result that is about another version is not told as this one`s', async () => {
  helperDocker();
  await selfUpdate.conclude(/** @type {any} */ ({ id: 'x', phase: 'done', from: OLDEST, to: OLDER, actor: 'a' }));
  assert.equal(events().length, 0);
  assert.equal(settings.get('panel_update_result'), null);
});

test('the result goes by itself once the panel runs another version', async () => {
  const told = (result) => {
    settings.set('panel_update_result', { back: false, reason: null, details: null, names: null, at: 'x', ...result });
    return selfUpdate.lastResult();
  };
  assert.equal(told({ worked: true, from: OLDER, to: CURRENT }).to, CURRENT);
  assert.equal(
    told({ worked: false, from: CURRENT, to: NEXT }).from,
    CURRENT,
    'a failed one speaks of the old version'
  );
  assert.equal(told({ worked: true, from: OLDEST, to: OLDER }), null);
  assert.equal(settings.get('panel_update_result'), null, 'and it does not come back');
  assert.equal(told({ worked: false, from: OLDER, to: CURRENT }), null);
  settings.set('panel_update_result', { worked: true, from: OLDEST, to: OLDER });
  assert.equal((await app.req('GET', `${API}/status`, { cookie: cookies.admin })).json.result, null);
});

test('the state file is whole or not there', () => {
  assert.equal(stateFile.read(), null);
  fs.writeFileSync(dataPath('.panel-update.json'), '{"id": "x", "pha');
  assert.equal(stateFile.read(), null);
  stateFile.write(/** @type {any} */ ({ id: 'x', phase: 'waiting' }));
  assert.equal(stateFile.read()?.phase, 'waiting');
  assert.deepEqual(
    fs.readdirSync(dataPath('.')).filter((f) => f.startsWith('.panel-update')),
    ['.panel-update.json']
  );
});

test('a failed update leaves the snapshots of earlier upgrades alone, and none of its own', async (t) => {
  const kept = ['01', '02', '03', '04', '05'].map((day) => snapshotOf(OLDER, day));
  const files = () =>
    snapshots
      .list()
      .map((s) => s.file)
      .sort();
  t.mock.method(images, 'pullImage', async () => {});
  t.mock.method(install, 'socketPath', () => '/var/run/docker.sock');
  helperDocker({ starts: false });
  for (let i = 0; i < 2; i += 1) {
    assert.equal((await ended((await post({ version: NEXT })).json.taskId)).state, 'failed');
    assert.deepEqual(files(), kept, 'it never got as far as the switch');
  }
  helperDocker();
  assert.equal((await ended((await post({ version: NEXT })).json.taskId)).state, 'done');
  const state = /** @type {any} */ (stateFile.read());
  assert.equal(files().length, 6);
  // Still the only copy of what the old version had: it stays.
  await selfUpdate.conclude({ ...state, id: 'a', phase: 'undone', newStarted: true });
  assert.equal(files().length, 6);
  await selfUpdate.conclude({ ...state, id: 'b', phase: 'undone', newStarted: true, databaseBack: true });
  assert.deepEqual(files(), kept);

  // One that worked takes its place among them.
  helperDocker();
  await ended((await post({ version: NEXT })).json.taskId);
  const done = /** @type {any} */ (stateFile.read());
  await selfUpdate.conclude({ ...done, phase: 'done' });
  assert.deepEqual(files(), [...kept.slice(1), done.snapshot].sort());
});

test('while it is prepared, the page can tell that it is under way', async (t) => {
  let go = () => {};
  t.mock.method(images, 'pullImage', () => new Promise((_, reject) => (go = () => reject(new Error('no')))));
  helperDocker();
  const status = async () => (await app.req('GET', `${API}/status`, { cookie: cookies.admin })).json;
  const { json } = await post({ version: NEXT });
  assert.equal((await status()).preparing, true);
  go();
  await ended(json.taskId);
  const after = await status();
  assert.deepEqual([after.preparing, after.update, after.result], [false, null, null]);
});

/** A level.dat that says which version saved it, and nothing else. */
function levelOf(version) {
  const text = (value) => {
    const bytes = Buffer.from(value);
    return Buffer.concat([Buffer.from([0, bytes.length]), bytes]);
  };
  const tag = (type, name) => Buffer.concat([Buffer.from([type]), text(name)]);
  const nbt = [tag(10, ''), tag(10, 'Data'), tag(10, 'Version'), tag(8, 'Name'), text(version), Buffer.alloc(3)];
  return require('node:zlib').gzipSync(Buffer.concat(nbt));
}

test('going back names the servers whose record gets an older Minecraft version', async (t) => {
  for (const id of ['moved', 'same']) app.seedServer(id);
  db.run("UPDATE servers SET display_name = id, mc_version = '1.21.4'");
  const { file } = await snapshots.create('manual');
  const renamed = snapshotOf(OLDER);
  fs.renameSync(dataPath('backups', '_panel', file), dataPath('backups', '_panel', renamed));
  db.run("UPDATE servers SET mc_version = '1.21.8' WHERE id = 'moved'");
  const { json } = await app.req('GET', API, { cookie: cookies.admin });
  const back = json.releases.find((r) => r.version === OLDER);
  assert.deepEqual(back.servers, [{ name: 'moved', now: '1.21.8', then: '1.21.4' }]);

  // On LATEST since, only its files say what it has.
  const world = dataPath('servers', 'moved', 'world');
  fs.mkdirSync(world, { recursive: true });
  fs.writeFileSync(`${world}/level.dat`, levelOf('1.21.9'));
  db.run("UPDATE servers SET mc_version = 'LATEST' WHERE id = 'moved'");
  const again = await app.req('GET', API, { cookie: cookies.admin });
  assert.deepEqual(again.json.releases.find((r) => r.version === OLDER).servers, [
    { name: 'moved', now: '1.21.9', then: '1.21.4' },
  ]);

  // After going back, its world is safe: the start is refused until the version is set.
  const servers = require('../src/services/servers');
  const containers = require('../src/docker/containers');
  fs.writeFileSync(`${world}/level.dat`, levelOf('1.21.8'));
  db.run("UPDATE servers SET mc_version = '1.21.4' WHERE id = 'moved'");
  settings.set('panel_went_back', { from: NEXT });
  t.after(() => settings.remove('panel_went_back'));
  let touched = 0;
  t.mock.method(containers, 'removeContainer', async () => {
    touched += 1;
    throw new Error('rebuilds');
  });
  t.mock.method(containers, 'inspectStatus', async () => ({ exists: false }));
  const refused = (message) => assert.rejects(servers.startServer('moved', {}), { status: 409, message });
  await refused(/set to Minecraft 1\.21\.4, and its world was last saved on 1\.21\.8/);

  // A modpack decides the version of its server, so that one has a check of its own.
  t.mock.method(require('../src/services/packs'), 'getPack', () => ({ platform: 'modrinth' }));
  await refused(/a modpack for Minecraft 1\.21\.4.*Change the modpack to a version for 1\.21\.8 first\.$/);
  assert.equal(touched, 0);
  db.run("UPDATE servers SET mc_version = '1.21.8' WHERE id = 'moved'");
  await assert.rejects(servers.startServer('moved', {}), /rebuilds/);
  db.run("UPDATE servers SET mc_version = '1.21.4' WHERE id = 'moved'");
  settings.remove('panel_went_back');
  await assert.rejects(servers.startServer('moved', {}), /rebuilds/, 'any other panel is left alone');
});
