'use strict';

// The switch from the old panel container to the new one, against a made-up Docker that
// keeps the few rules that matter here. The main test cuts the helper off before every single
// step in turn, and looks at what each way of going on makes of it.

require('./helpers/env');
const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

/** A panel that waits for ever is a failure here, not a run that never ends. */
const test = (/** @type {string} */ name, /** @type {any} */ fn) => nodeTest(name, { timeout: 120_000 }, fn);

// Whatever a failed test left waiting has nothing to wait for anymore. It would go on into the
// next test otherwise, and keep the whole run from ending.
nodeTest.afterEach(async () => {
  world.containers.clear();
  stateFile.remove();
  await new Promise((resolve) => realTimeout(resolve, 20));
});

// Everything here waits for Docker in real life. The answers are there at once in this file.
const realTimeout = global.setTimeout;
global.setTimeout = /** @type {any} */ ((fn, ms, ...args) => realTimeout(fn, Math.min(ms, 1), ...args));

// A made-up crash loses no memory, so waiting for the disk hundreds of times proves nothing.
fs.fsyncSync = () => {};

const connect = require('../src/docker/connect');
const ownContainer = require('../src/docker/ownContainer');
/** @type {any} */
let world;
connect.getDocker = /** @type {any} */ (() => world.docker);
ownContainer.ownContainerId = () => world.me;

const db = require('../src/db');
const settings = require('../src/services/settings');
const { migrate } = require('../src/db/migrate');
const snapshots = require('../src/storage/panelSnapshots');
const panelDatabase = require('../src/storage/panelDatabase');
const { dataPath } = require('../src/storage/pathGuard');
const stateFile = require('../src/services/selfUpdate/stateFile');
const selfUpdate = require('../src/services/selfUpdate');
const helper = require('../src/services/selfUpdate/helper');
const { settle } = require('../src/services/selfUpdate/settle');
const { version: VERSION } = require('../package.json');

const recorded = require('./fixtures/panel-container.json');
const NAME = recorded.container.Name.slice(1);
const OLD = recorded.container.Id;
const TAG = recorded.container.Config.Image;
const TO = '99.0.0';

class Killed extends Error {}
/** Every change to the outside goes through here, so the helper can be killed before any. */
function step(what) {
  if (world.dead) throw new Killed();
  world.steps.push(what);
  if (world.steps.length === world.killAt) {
    world.dead = true;
    throw new Killed();
  }
}
for (const [mod, name] of /** @type {[any, string][]} */ ([
  [stateFile, 'write'],
  [snapshots, 'refresh'],
  [panelDatabase, 'replaceWith'],
])) {
  const real = mod[name];
  mod[name] = (...args) => {
    step(name);
    return real(...args);
  };
}

const http = (statusCode, message = 'docker says no') => Object.assign(new Error(message), { statusCode });

/** What the panel in a container does to the database when it starts. */
const oldPanel = () => settings.set('old_ran', 1);
function newPanel() {
  // It uses the helper's snapshot and makes none of its own: the way back needs that file.
  const applied = db.get('SELECT count(*) AS n FROM schema_migrations').n;
  const state = stateFile.read();
  if (!state?.back) assert.equal(snapshots.beforeUpgrade(applied), state?.snapshot);
  db.exec('CREATE TABLE IF NOT EXISTS from_the_new_version (x TEXT)');
  db.run("INSERT OR IGNORE INTO schema_migrations (version) VALUES ('900_new.js')");
}

function makeWorld({ works = true, killAt = 0 } = {}) {
  const old = structuredClone(recorded.container);
  const containers = new Map([[OLD, old]]);
  const tags = new Map([[TAG, recorded.image.Id]]);
  const find = (id) => containers.get(id) || [...containers.values()].find((c) => c.Name === `/${id}`);
  const need = (id) => {
    if (world.dead) throw new Killed();
    const c = find(id);
    if (!c) throw http(404);
    return c;
  };
  const running = () => [...containers.values()].filter((c) => c.State.Running && !c.isHelper);
  const container = (id) => ({
    inspect: async () => structuredClone(need(id)),
    update: async ({ RestartPolicy }) => {
      step(`policy ${need(id).Name}`);
      need(id).HostConfig.RestartPolicy = RestartPolicy;
    },
    stop: async () => {
      const c = need(id);
      if (!c.State.Running) throw http(304);
      step(`stop ${c.Name}`);
      // Docker goes on calling it healthy.
      c.State = { Running: false, Health: c.State.Health };
      await world.onStop?.(c);
    },
    start: async () => {
      const c = need(id);
      if (c.State.Running) throw http(304);
      step(`start ${c.Name}`);
      if ((c === old && world.oldRefuses) || (c !== old && world.newRefuses)) throw http(500);
      assert.equal(running().length, 0, 'two panels would run on one database');
      if (c === old) oldPanel();
      else newPanel();
      db.close();
      const ok = c === old || world.works;
      c.State = { Running: ok || world.works === null, Health: { Status: ok ? 'healthy' : 'unhealthy' } };
    },
    remove: async () => {
      const c = need(id);
      step(`remove ${c.Name}`);
      containers.delete(c.Id);
    },
    rename: async ({ name }) => {
      if (find(name)) throw http(409);
      step(`rename ${need(id).Name}`);
      need(id).Name = `/${name}`;
    },
    logs: async () =>
      Buffer.from(
        '{"level":"INFO","label":"http","msg":"Handled a request."}\n{"level":"FATAL","msg":"It broke."}\nplain words\n'
      ),
  });
  return {
    works,
    killAt,
    steps: [],
    dead: false,
    me: null,
    containers,
    tags,
    old,
    running,
    docker: {
      version: async () => ({ ApiVersion: '1.48' }),
      getContainer: container,
      listContainers: async ({ filters } = {}) => {
        if (world.dead) throw new Killed();
        if (!filters) {
          return [...containers.values()]
            .filter((c) => c.State.Running)
            .map((c) => ({ Id: c.Id, Command: c.command || 'node src/server.js', Mounts: c.Mounts }));
        }
        const [label, value] = filters.label[0].split('=');
        return [...containers.values()].filter((c) => c.Config.Labels[label] === value);
      },
      listNetworks: async () => [
        { Name: 'proxy-net', Driver: 'bridge' },
        { Name: 'second-net', Driver: 'bridge' },
      ],
      getNetwork: (name) => ({
        connect: async () => {},
        inspect: async () => ({ Name: name, Driver: 'bridge' }),
      }),
      getImage: (id) => ({
        inspect: async () => structuredClone({ ...recorded.image, Id: id }),
        tag: async ({ repo, tag }) => {
          step('tag');
          if (id === world.pruned) throw http(404);
          tags.set(`${repo}:${tag}`, id);
        },
      }),
      createContainer: async ({ name, HostConfig, Labels, ...rest }) => {
        step('create');
        if (find(name)) throw http(409);
        if (world.refuse) throw http(400);
        const Id = 'e1'.repeat(32);
        containers.set(Id, {
          Id,
          Name: `/${name}`,
          HostConfig,
          Config: { Labels, ...rest },
          State: { Running: false },
          NetworkSettings: { Networks: {} },
        });
        return { ...container(Id), id: Id };
      },
    },
  };
}

/** @type {{ database: Buffer, snapshot: Buffer, file: string } | null} */
let made = null;
/** A database as the panel leaves it when the helper starts. Built once, then put back. */
async function freshDatabase() {
  db.close();
  for (const end of ['', '-wal', '-shm']) fs.rmSync(dataPath(`panel.db${end}`), { force: true });
  if (!made) {
    migrate();
    snapshots.upgradeFinished();
    settings.set('mine', 'before');
    db.run("INSERT INTO sessions (sid, data_json, expires_at) VALUES ('signed-in', '{}', '2999-01-01T00:00:00.000Z')");
    const { file } = await snapshots.create('pre-upgrade', { toVersion: TO });
    // After the snapshot, and still there afterwards: that is what refresh() is for.
    settings.set('mine', 'last minute');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    made = {
      file,
      database: fs.readFileSync(dataPath('panel.db')),
      snapshot: fs.readFileSync(dataPath('backups', '_panel', file)),
    };
  }
  fs.writeFileSync(dataPath('panel.db'), made.database);
  fs.writeFileSync(dataPath('backups', '_panel', made.file), made.snapshot);
  return made.file;
}

/** The panel's part is done: its database saved, the state written, the helper about to start. */
async function prepared(options = {}, changes = {}) {
  world = makeWorld(options);
  const { killAt } = world;
  world.killAt = 0;
  const file = await freshDatabase();
  stateFile.write({
    id: 'u1',
    actor: 'owner',
    startedAt: new Date().toISOString(),
    from: VERSION,
    to: TO,
    back: false,
    phase: 'prepared',
    name: NAME,
    oldId: OLD,
    newName: `${NAME}-new`,
    helperName: `${NAME}-updater`,
    image: TAG,
    targetImageId: 'sha256:new',
    movedTag: TAG,
    previousTagImageId: recorded.image.Id,
    restartPolicy: recorded.container.HostConfig.RestartPolicy,
    snapshot: file,
    restoreFrom: null,
    ...changes,
  });
  world.containers.set('helper', {
    Id: 'helper',
    isHelper: true,
    Name: `/${NAME}-updater`,
    Config: { Labels: { 'msm.panel-update.helper': 'u1' } },
    State: { Running: true },
  });
  world.steps.length = 0;
  world.killAt = killAt;
  return file;
}

const mine = () => settings.get('mine');
const migrated = () => Boolean(db.get("SELECT 1 FROM sqlite_master WHERE name = 'from_the_new_version'"));

/** One panel, whole, under its own name, as the owner had it. Returns which. */
function assertWhole(where) {
  const all = [...world.containers.values()].filter((c) => !c.isHelper);
  assert.equal(all.length, 1, `${where}: one container is left`);
  const [c] = all;
  assert.equal(c.Name, `/${NAME}`, where);
  assert.ok(c.State.Running, `${where}: it runs`);
  assert.deepEqual(c.HostConfig.RestartPolicy, recorded.container.HostConfig.RestartPolicy, where);
  assert.equal(mine(), 'last minute', `${where}: nothing the owner saved is lost`);
  assert.equal(db.get('SELECT count(*) AS n FROM sessions').n, 1, `${where}: nobody was signed out`);
  const isNew = c !== world.old;
  assert.equal(migrated(), isNew, `${where}: the database is the one of the version that runs`);
  if (!isNew && world.steps.includes(`start /${NAME}`)) {
    assert.equal(settings.get('old_ran'), 1, `${where}: what the old version wrote since stays`);
  }
  assert.equal(world.tags.get(TAG), isNew ? 'sha256:new' : recorded.image.Id, `${where}: the tag`);
  assert.equal(stateFile.read()?.phase, isNew ? 'done' : 'undone', where);
  db.close();
  return isNew ? 'new' : 'old';
}

test('a new version that works takes the place of the old one', async () => {
  await prepared();
  await helper.main('u1');
  assert.equal(assertWhole('worked'), 'new');
  assert.ok(!world.containers.has('helper'), 'the helper removed itself');
  const order = world.steps.filter((s) => /^(create|stop|refresh|start|remove|rename)/.test(s));
  assert.deepEqual(order, [
    'create',
    `stop /${NAME}`,
    'refresh',
    `start /${NAME}-new`,
    `remove /${NAME}`,
    `rename /${NAME}-new`,
    `remove /${NAME}-updater`,
  ]);
});

test('a new version that stops after its migration leaves the old one with its own database', async () => {
  await prepared({ works: false });
  await helper.main('u1');
  assert.equal(assertWhole('failed'), 'old');
  const state = stateFile.read();
  assert.match(String(state?.reason), /stopped right after/);
  assert.equal(state?.details, 'FATAL It broke.\nplain words');
});

test('a new version that runs and never answers is given up', async () => {
  await prepared({ works: /** @type {any} */ (null) });
  const { forward, undo } = require('../src/services/selfUpdate/replace');
  const state = /** @type {any} */ (stateFile.read());
  await assert.rejects(forward(state, { healthyWithinMs: 0 }), /did not answer within/);
  await undo(state, 'It did not answer.');
  assert.equal(assertWhole('silent'), 'old');
});

test('settings Docker refuses are found out while the old panel still runs', async () => {
  await prepared();
  world.refuse = true;
  await helper.main('u1');
  assert.ok(!world.steps.includes(`stop /${NAME}`));
  assert.equal(world.old.State.Running, true);
  assert.equal(world.tags.get(TAG), recorded.image.Id);
  assert.match(String(stateFile.read()?.reason), /did not accept/);
});

test('an old container that was deleted meanwhile leaves the new one as the panel', async () => {
  await prepared({ works: true });
  const { undo } = require('../src/services/selfUpdate/replace');
  const { forward } = require('../src/services/selfUpdate/replace');
  const state = /** @type {any} */ (stateFile.read());
  world.killAt = 0;
  world.containers.get(OLD);
  const start = world.docker.getContainer;
  // Right before the new version starts, somebody deletes the stopped one.
  world.docker.getContainer = (id) => {
    if (state.phase === 'waiting') world.containers.delete(OLD);
    return start(id);
  };
  await forward(state);
  await undo(state, 'Changed my mind.');
  assert.equal(assertWhole('deleted'), 'new');
});

test('going back puts the older snapshot in place, and the newer database is still saved', async () => {
  const older = 'pre-upgrade-2026-01-01-00-00-00-v0.1.0-to-v0.2.0.db';
  await prepared();
  const state = /** @type {any} */ (stateFile.read());
  fs.copyFileSync(dataPath('backups', '_panel', state.snapshot), dataPath('backups', '_panel', older));
  stateFile.write({ ...state, back: true, restoreFrom: older });
  const start = world.docker.getContainer;
  let seen = '';
  world.docker.getContainer = (id) => {
    const c = start(id);
    return {
      ...c,
      start: async () => {
        seen = mine();
        assert.equal(db.get('SELECT count(*) AS n FROM sessions').n, 0, 'everybody signs in again');
        assert.ok(settings.get('panel_went_back'), 'its record of the servers can be older than their worlds');
        const said = db.get("SELECT summary FROM events WHERE type = 'panel-update'");
        assert.match(said.summary, /^Going back from panel version .*\.$/);
        return c.start();
      },
    };
  };
  await helper.main('u1');
  assert.equal(seen, 'before', 'the older version starts on its own database');
  assert.equal(stateFile.read()?.phase, 'done');
  db.close();
  panelDatabase.replaceWith(state.snapshot);
  assert.equal(mine(), 'last minute');

  // And when the older version does not work either, everything is as it was.
  await prepared({ works: false });
  stateFile.write({ .../** @type {any} */ (stateFile.read()), back: true, restoreFrom: older });
  await helper.main('u1');
  assert.equal(assertWhole('back failed'), 'old');
});

// ---- Cut off anywhere -------------------------------------------------------

/** What can happen after the helper was killed. */
const ways = {
  'Docker starts the helper again': async () => {
    await helper.main('u1');
  },
  'the machine restarts without the helper': async () => {
    // Docker starts what has a restart policy. When nothing has, the owner starts the panel.
    world.containers.delete('helper');
    const panels = [...world.containers.values()];
    for (const c of panels) c.State.Running = false;
    const up =
      panels.find((c) => c.HostConfig.RestartPolicy.Name !== 'no') ||
      panels.find((c) => c.Name === `/${NAME}`) ||
      panels[0];
    await boot(up);
  },
  'the owner follows the rescue command': async () => {
    world.containers.delete('helper');
    const byName = (name) => [...world.containers.values()].find((c) => c.Name === `/${name}`);
    const fresh = byName(`${NAME}-new`);
    if (fresh) fresh.State = { Running: false };
    // No old one anymore: the docs say to start the new one again then.
    await boot(byName(NAME) || fresh);
  },
};

ways['Docker itself is restarted'] = async () => {
  // Only what has a restart policy comes back, all of it at once.
  const panels = [...world.containers.values()].filter((c) => !c.isHelper);
  for (const c of panels) c.State = { Running: false, Health: c.State.Health };
  const back = panels.filter((c) => c.HostConfig.RestartPolicy.Name !== 'no');
  assert.ok(back.length <= 1, 'two panels would come back');
  const helped = helper.main('u1');
  await Promise.all([helped, ...back.map(comeUp)]);
};

/** Somebody else than the helper has started container `c`: the panel in it comes up. */
async function comeUp(c) {
  c.State = { Running: true, Health: { Status: 'starting' } };
  world.me = c.Id;
  await settle();
  if (!world.containers.has(c.Id) || !c.State.Running) return;
  if (c === world.old) oldPanel();
  else newPanel();
  db.close();
  const ok = c === world.old || world.works;
  c.State = { Running: ok, Health: { Status: ok ? 'healthy' : 'unhealthy' } };
}

/** A panel starts in container `c`: what src/server.js does, without the panel. */
async function boot(c) {
  world.me = c.Id;
  await settle();
  if (!c.State.Running) await world.docker.getContainer(c.Id).start();
  const state = stateFile.read();
  if (state && !stateFile.hasEnded(state)) await selfUpdate.takeOver(state);
}

for (const works of [true, false]) {
  for (const [way, goOn] of Object.entries(ways)) {
    test(`killed before any step, a version that ${works ? 'works' : 'fails'}: ${way}`, async () => {
      await prepared({ works });
      await helper.main('u1');
      const total = world.steps.length;
      assert.ok(total > 15, `${total} steps`);
      const outcomes = new Set();
      for (let killAt = 1; killAt < total; killAt += 1) {
        await prepared({ works, killAt });
        await helper.main('u1').catch(() => {});
        assert.ok(world.dead);
        const where = `${way}, killed at step ${killAt} after "${world.steps.at(-2) || 'nothing'}"`;
        const before = stateFile.read()?.phase;
        world.dead = false;
        world.killAt = 0;
        db.close();
        try {
          await goOn();
        } catch (err) {
          throw new Error(`${where} (${before}): ${err.message}`, { cause: err });
        }
        outcomes.add(assertWhole(where));
      }
      assert.deepEqual([...outcomes].sort(), works ? ['new', 'old'] : ['old']);
    });
  }
}

// ---- The helper stays until there is a panel --------------------------------

test('a helper that can not start the old panel stays, and tries again when Docker starts it', async () => {
  await prepared({ works: false });
  world.oldRefuses = true;
  await assert.rejects(helper.main('u1'));
  assert.ok(world.containers.has('helper'), 'it is the only one left who can start a panel');
  assert.equal(stateFile.read()?.phase, 'undoing');
  await assert.rejects(helper.main('u1'), 'and again');
  world.oldRefuses = false;
  await helper.main('u1');
  assert.equal(assertWhole('later'), 'old');
  assert.ok(!world.containers.has('helper'));
});

test('a disk too full for the state file stops nothing halfway', async (t) => {
  await prepared();
  const write = stateFile.write;
  let left = 1;
  const full = t.mock.method(stateFile, 'write', (state) => {
    if (left-- > 0) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    write(state);
  });
  await helper.main('u1');
  assert.equal(assertWhole('one line did not fit'), 'new');

  full.mock.restore();
  await prepared();
  t.mock.method(stateFile, 'write', () => {
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  });
  await helper.main('u1');
  assert.equal(world.old.State.Running, true, 'nothing was stopped');
  assert.ok(!world.steps.includes(`stop /${NAME}`));
});

test('a new version that was healthy and does not come up again gives way to the old one', async () => {
  await prepared();
  const { save } = require('../src/services/selfUpdate/replace');
  const state = /** @type {any} */ (stateFile.read());
  const { forward } = require('../src/services/selfUpdate/replace');
  world.killAt = 0;
  // Cut off right after "finishing" was written, then the machine restarts.
  const real = stateFile.write;
  stateFile.write = (s) => {
    real(s);
    if (s.phase === 'finishing') throw new Killed();
  };
  const policy = world.docker.getContainer;
  world.docker.getContainer = (id) => ({
    ...policy(id),
    update: async (o) => {
      if (stateFile.read()?.phase === 'finishing') throw new Killed();
      return policy(id).update(o);
    },
  });
  await assert.rejects(forward(state), Killed);
  stateFile.write = real;
  world.docker.getContainer = policy;
  save(state, { attempts: 1 });
  for (const c of world.containers.values()) if (!c.isHelper) c.State = { Running: false, Health: c.State.Health };
  world.works = false;
  await helper.main('u1');
  assert.equal(assertWhole('not healthy twice'), 'old');
});

test('an image that was deleted meanwhile does not keep the old panel from starting', async () => {
  await prepared({ works: false });
  world.pruned = recorded.image.Id;
  await helper.main('u1');
  assert.equal(world.old.State.Running, true);
  assert.equal(stateFile.read()?.phase, 'undone');
});

// ---- Somebody else starts a container ---------------------------------------

const NEW = 'e1'.repeat(32);
const older = 'pre-upgrade-2026-01-01-00-00-00-v0.1.0-to-v0.2.0.db';
/** Going back: with a snapshot of an older version to go back to. */
const goingBack = () => {
  const state = /** @type {any} */ (stateFile.read());
  fs.copyFileSync(dataPath('backups', '_panel', state.snapshot), dataPath('backups', '_panel', older));
  stateFile.write({ ...state, back: true, restoreFrom: older });
};
/** Whether settle() is still waiting after a while. */
async function waits(settling) {
  let over = false;
  settling.then(() => (over = true));
  await new Promise((resolve) => realTimeout(resolve, 60));
  return !over;
}

for (const back of [false, true]) {
  const what = back ? 'going back' : 'an update';
  test(`${what}: a new container started early waits until the switch is over`, async () => {
    for (const phase of ['stopping', 'switching']) {
      for (const me of [NEW, 'ab'.repeat(32)]) {
        await prepared({}, { phase, newId: NEW });
        if (back) goingBack();
        world.me = me;
        const settling = settle();
        assert.ok(await waits(settling), `${phase}, ${me === NEW ? 'the new one' : 'a third one'}`);
        if (me !== NEW) world.containers.delete(OLD); // as an update that worked leaves it
        stateFile.write({ .../** @type {any} */ (stateFile.read()), phase: me === NEW ? 'waiting' : 'done' });
        await settling;
      }
    }
  });

  for (const works of [true, false]) {
    test(`${what}, started by somebody else in the middle, a version that ${works ? 'works' : 'fails'}`, async () => {
      await prepared({ works });
      if (back) goingBack();
      let early;
      world.onStop = (c) => {
        assert.equal(world.tags.get(TAG), recorded.image.Id, 'the tag still means the version that has proved itself');
        if (c === world.old && !early) early = comeUp(world.containers.get(NEW));
      };
      await helper.main('u1');
      await early;
      if (!back || !works) return void assert.equal(assertWhole('early'), works ? 'new' : 'old');
      assert.equal(mine(), 'before', 'the older version has its own database');
      db.close();
    });
  }
}

for (const me of ['new', 'old']) {
  for (const left of ['the result', 'nothing']) {
    test(`the ${me} container does not wait for itself, without the new one's id and with ${left} left`, async () => {
      await prepared({}, { phase: 'stopping', newId: undefined });
      const fresh = {
        Id: NEW,
        Name: `/${NAME}-new`,
        Config: { Labels: { 'msm.panel-update': 'u1' } },
        State: { Running: true },
      };
      world.containers.set(NEW, fresh);
      world.old.State.Running = me === 'old';
      world.me = (me === 'new' ? NEW : OLD).slice(0, 12); // what a host name tells
      const settling = settle();
      assert.ok(await waits(settling));
      world.containers.delete(me === 'new' ? OLD : NEW);
      if (left === 'nothing') stateFile.remove();
      else {
        const state = /** @type {any} */ (stateFile.read());
        assert.equal(state.newId, undefined);
        stateFile.write({ ...state, phase: me === 'new' ? 'done' : 'undone' });
      }
      await settling; // and it opens its database
    });
  }
}

test('a panel that can not tell which container it is does not wait once the update has ended', async () => {
  await prepared({}, { phase: 'stopping', newId: NEW });
  world.me = null;
  const settling = settle();
  assert.ok(await waits(settling));
  stateFile.write({ .../** @type {any} */ (stateFile.read()), phase: 'done' });
  await settling;
});

test('a new container whose id was never written down completes the switch when the helper is gone', async () => {
  await prepared({}, { phase: 'switching', newId: undefined });
  world.containers.delete('helper');
  world.old.State.Running = false;
  world.containers.set(NEW, {
    Id: NEW,
    Config: { Labels: { 'msm.panel-update': 'u1' } },
    State: { Running: true },
  });
  world.me = NEW;
  await settle();
  const state = stateFile.read();
  assert.deepEqual([state?.phase, state?.newId], ['waiting', NEW]);
});

test('a new container started after the helper died completes the switch itself', async () => {
  for (const phase of ['stopping', 'switching']) {
    await prepared({}, { phase, newId: NEW });
    goingBack();
    world.containers.delete('helper');
    world.old.State.Running = false;
    world.me = NEW;
    await settle();
    assert.equal(mine(), 'before', phase);
    assert.equal(stateFile.read()?.phase, 'waiting');
    db.close();
    panelDatabase.replaceWith(/** @type {any} */ (stateFile.read()).snapshot);
    assert.equal(mine(), 'last minute', 'and what the newer one had is saved');
    db.close();
  }
  // While the old panel still runs, that one decides.
  await prepared({}, { phase: 'creating', newId: NEW });
  world.containers.delete('helper');
  world.me = NEW;
  const settling = settle();
  assert.ok(await waits(settling));
  world.old.State.Running = false;
  await settling;
});

test('Compose removes the new container and starts the old one: the old one stays', async () => {
  await prepared();
  let early;
  world.onStop = (c) => {
    if (c !== world.old || early) return;
    world.containers.delete(NEW);
    early = comeUp(world.old);
  };
  await helper.main('u1');
  await early;
  assert.equal(assertWhole('compose'), 'old');
  assert.match(String(stateFile.read()?.reason), /was removed while the update was going on/);
});

test('a new container that is removed while the update ends makes room for the old one', async () => {
  await prepared();
  const real = world.docker.getContainer;
  let removed = false;
  world.docker.getContainer = (id) => {
    if (!removed && stateFile.read()?.phase === 'finishing') {
      removed = true;
      world.containers.delete(NEW);
    }
    return real(id);
  };
  await helper.main('u1');
  assert.ok(removed);
  assert.equal(assertWhole('removed at the end'), 'old');
  assert.match(String(stateFile.read()?.reason), /was removed while the update was going on/);
});

test('a panel made by hand in the place of the old one is not kept waiting by the helper', async () => {
  const DATA = [{ Type: 'volume', Name: 'the-data', Destination: require('../src/config').dataDir }];
  const byHand = (changes) => ({
    Id: 'ab'.repeat(32),
    Name: '/by-hand',
    Config: { Labels: {} },
    Mounts: DATA,
    ...changes,
  });
  const go = async (third) => {
    await prepared();
    world.newRefuses = true; // its port is taken
    world.onStop = (c) => {
      if (c !== world.old) return;
      world.containers.delete(OLD);
      world.containers.get(NEW).Mounts = DATA;
      if (third) world.containers.set(third.Id, { ...third, State: { Running: true } });
    };
  };
  // A program that only reads the data folder is no panel, and neither is one on another folder.
  const others = [null, byHand({ command: 'rclone sync' }), byHand({ Mounts: [{ ...DATA[0], Name: 'elsewhere' }] })];
  for (const other of others) {
    await go(other);
    await assert.rejects(helper.main('u1'));
    assert.ok(world.containers.has('helper'), 'it goes on trying');
  }

  await go(byHand({}));
  await helper.main('u1');
  assert.ok(!world.containers.has('helper'));
  world.me = 'ab'.repeat(32);
  await settle();
  assert.equal(mine(), 'last minute');
  db.close();
});

/** A container somebody made with the panel's name, right after the old one was deleted. */
function nameTaken(changes = {}) {
  const leftover = {
    Id: 'cd'.repeat(32),
    Name: `/${NAME}`,
    Config: { Labels: {} },
    HostConfig: { RestartPolicy: { Name: 'unless-stopped' } },
    State: { Running: false },
    ...changes,
  };
  const before = structuredClone(leftover);
  world.onStop = (c) => {
    if (c !== world.old) return;
    world.containers.delete(OLD);
    world.containers.set(leftover.Id, leftover);
  };
  return () =>
    assert.deepEqual(world.containers.get(leftover.Id), before, 'it is somebody else`s, and stays as it was');
}

test('a name that somebody else took does not keep an update that worked from ending', async () => {
  await prepared();
  const itself = world.containers.get('helper');
  const untouched = nameTaken();
  await helper.main('u1');
  assert.ok(!world.containers.has('helper'), 'the helper is through');
  untouched();
  const fresh = world.containers.get(NEW);
  assert.equal(fresh.Name, `/${NAME}-new`);
  assert.ok(fresh.State.Running);
  assert.equal(fresh.HostConfig.RestartPolicy.Name, 'unless-stopped', 'it comes back after a restart of the machine');
  const state = stateFile.read();
  assert.deepEqual([state?.phase, state?.keptName], ['done', `${NAME}-new`]);
  assert.equal(world.steps.filter((s) => s === `rename /${NAME}-new`).length, 0);

  // The next update, and going back, start from the name it has now, with the leftover still there.
  for (const back of [false, true]) {
    const name = `${NAME}-new`;
    const file = /** @type {any} */ (stateFile.read()).snapshot;
    const running = [...world.containers.values()].find((c) => c.Name === `/${name}`);
    stateFile.write({
      .../** @type {any} */ (state),
      id: back ? 'u3' : 'u2',
      phase: 'prepared',
      name,
      oldId: running.Id,
      newId: undefined,
      newName: `${name}-new`,
      helperName: `${name}-updater`,
      keptName: undefined,
      attempts: 0,
      newStarted: false,
      endedAt: undefined,
      back,
      restoreFrom: back ? file : null,
    });
    // The made-up Docker always hands out the same id.
    world.containers.delete(running.Id);
    running.Id = (back ? 'f3' : 'f2').repeat(32);
    world.containers.set(running.Id, running);
    stateFile.write({ .../** @type {any} */ (stateFile.read()), oldId: running.Id });
    running.Image = recorded.image.Id;
    running.NetworkSettings = structuredClone(recorded.container.NetworkSettings);
    world.onStop = undefined;
    world.containers.set('helper', { ...itself, Name: `/${name}-updater` });
    await helper.main(back ? 'u3' : 'u2');
    const now = /** @type {any} */ (stateFile.read());
    assert.equal(now.phase, 'done', now.reason);
    assert.equal(now.keptName, undefined);
    untouched();
    assert.equal(world.running().length, 1);
    assert.equal(world.running()[0].Name, `/${name}`);
  }
  db.close();
});

test('any other reason not to rename is tried again', async () => {
  await prepared();
  const real = world.docker.getContainer;
  let refusals = 3;
  world.docker.getContainer = (id) => ({
    ...real(id),
    rename: async (o) => {
      if (refusals-- > 0) throw http(refusals === 1 ? 409 : 500);
      return real(id).rename(o);
    },
  });
  await helper.main('u1');
  assert.equal(assertWhole('renamed later'), 'new');
  assert.equal(stateFile.read()?.keptName, undefined);
});

test('a panel somebody made, which waited, does not open the database next to the one that won', async () => {
  await prepared();
  nameTaken({ State: { Running: true } });
  const add = world.onStop;
  let settling;
  world.onStop = (c) => {
    add(c);
    if (settling || c !== world.old) return;
    world.me = 'cd'.repeat(32);
    settling = settle();
  };
  // The made-up Docker lets one panel run at a time, and this one only waits.
  const running = world.running;
  const start = world.docker.getContainer;
  world.docker.getContainer = (id) => {
    const c = start(id);
    return {
      ...c,
      start: async () => {
        const third = world.containers.get('cd'.repeat(32));
        if (third) third.State.Running = false;
        await c.start();
        if (third) third.State.Running = true;
      },
    };
  };
  await helper.main('u1');
  assert.equal(stateFile.read()?.phase, 'done');
  assert.ok(await waits(settling), 'with the result there');
  stateFile.remove();
  assert.ok(await waits(settling), 'and once it is written down');
  assert.equal(running().length, 2);
  world.containers.get(NEW).State.Running = false;
  await settling;
});

test('a helper whose state file is gone removes itself', async () => {
  await prepared();
  stateFile.remove();
  await helper.main('u1');
  assert.ok(!world.containers.has('helper'));
  assert.equal(world.old.State.Running, true);
  assert.deepEqual(world.steps, [`remove /${NAME}-updater`]);
});

test('both containers deleted by somebody else: the helper goes, and a third panel gets its database', async () => {
  await prepared({ works: false });
  const real = world.docker.getContainer;
  world.docker.getContainer = (id) => ({
    ...real(id),
    start: async () => {
      await real(id).start();
      world.containers.delete(NEW);
      world.containers.delete(OLD);
    },
  });
  await helper.main('u1');
  assert.ok(!world.containers.has('helper'), 'it does not keep anybody waiting');
  assert.ok(migrated());
  db.close();
  world.me = 'ab'.repeat(32);
  await settle();
  assert.equal(mine(), 'last minute');
  assert.ok(!migrated());
  db.close();
});

// ---- A state file nobody finished -------------------------------------------

const WEEKS_AGO = new Date(Date.now() - 21 * 86_400_000).toISOString();
/** The helper is gone, the new version ran for weeks, and nobody read the state file. */
async function forgotten({ back }) {
  await prepared();
  if (back) goingBack();
  const state = /** @type {any} */ (stateFile.read());
  snapshots.refresh(state.snapshot);
  if (back) panelDatabase.replaceWith(older);
  else newPanel();
  settings.set('mine', 'weeks of work');
  db.close();
  stateFile.write({
    ...state,
    phase: 'waiting',
    newStarted: true,
    databaseReplaced: back,
    startedAt: WEEKS_AGO,
    switchedAt: WEEKS_AGO,
  });
  world.containers.delete('helper');
  world.old.State.Running = false;
}

for (const back of [false, true]) {
  test(`weeks after ${back ? 'going back' : 'an update'}, a container made by hand keeps the database`, async () => {
    await forgotten({ back });
    world.containers.clear();
    world.me = 'ab'.repeat(32);
    await settle();
    assert.equal(mine(), 'weeks of work');
    assert.ok(snapshots.list().some((s) => s.file === stateFile.read()?.snapshot));
    db.close();
  });
}

test('weeks after an update, the old container gets a database it can read, and the other is kept', async () => {
  await forgotten({ back: false });
  world.me = OLD;
  await settle();
  assert.equal(mine(), 'last minute');
  assert.ok(!migrated());
  db.close();
  const state = /** @type {any} */ (stateFile.read());
  assert.equal(state.phase, 'undone');
  assert.match(
    state.reason,
    new RegExp(`What version ${TO} recorded until now is saved as the panel snapshot manual-`)
  );
  panelDatabase.replaceWith(state.keptAs);
  assert.equal(mine(), 'weeks of work');
  db.close();
  snapshots.remove(state.keptAs);

  // After going back there is nothing to put back: this version reads the older database.
  await forgotten({ back: true });
  world.me = OLD;
  await settle();
  assert.equal(mine(), 'weeks of work');
  db.close();
});

test('a database nobody used since a power cut goes back to the snapshot, at the second look too', async () => {
  for (const looks of [1, 2]) {
    await forgotten({ back: true });
    const file = dataPath('panel.db');
    for (const end of ['-wal', '-shm']) fs.rmSync(file + end, { force: true });
    fs.utimesSync(file, new Date(WEEKS_AGO), new Date(WEEKS_AGO));
    for (let i = 1; i < looks; i += 1) {
      panelDatabase.lastUsed();
      panelDatabase.sameLayoutAs(/** @type {any} */ (stateFile.read()).snapshot);
    }
    assert.ok(!fs.existsSync(`${file}-wal`), 'looking leaves nothing behind');
    world.me = OLD;
    await settle();
    assert.equal(mine(), 'last minute');
    assert.ok(!stateFile.read()?.keepSnapshot);
    db.close();
  }
});

test('a copied data folder has new dates, and the history still tells that it was in use', async () => {
  await forgotten({ back: true });
  db.run("INSERT INTO events (type, actor, summary) VALUES ('started', 'x', 'Server started.')");
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
  fs.utimesSync(dataPath('panel.db'), new Date(WEEKS_AGO), new Date(WEEKS_AGO));
  world.containers.clear();
  world.me = 'ab'.repeat(32);
  await settle();
  assert.equal(mine(), 'weeks of work');
  db.close();
});

// ---- Writing down how it went ------------------------------------------------

test('a result that could not be written is tried again, and nothing is held back meanwhile', async (t) => {
  const panelHold = require('../src/services/panelHold');
  await prepared({}, { phase: 'undone', reason: 'It broke.' });
  const write = fs.rmSync;
  let failures = 2;
  t.mock.method(stateFile, 'remove', () => {
    if (failures === 1) panelHold.assertOpen(); // the first try failed, and held nobody back
    if (failures-- > 0) throw new Error('busy');
    write(dataPath('.panel-update.json'), { force: true });
  });
  panelHold.hold();
  selfUpdate.watch();
  for (let i = 0; i < 400 && stateFile.read(); i += 1) await new Promise((resolve) => realTimeout(resolve, 5));
  assert.equal(stateFile.read(), null, 'it went on trying');
  assert.equal(failures, -1);
  panelHold.assertOpen();
  assert.equal(db.get("SELECT count(*) AS n FROM events WHERE type = 'panel-update-failed'").n, 1);
  db.close();
});
