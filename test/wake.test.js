'use strict';

// Sleeping servers from end to end (issue #163), with a stand-in for Docker and a
// real listener on a real port: falling asleep, what wakes it and what doesn't, who
// holds the port when, and that nothing is left behind.

process.env.GAME_BIND_HOST = '127.0.0.1';
const app = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const { once } = require('node:events');
const path = require('node:path');
const mc = require('./helpers/mcClient');
const db = require('../src/db');
const containers = require('../src/docker/containers');
const images = require('../src/docker/images');
const logs = require('../src/docker/logs');
const persistence = require('../src/storage/dataPersistence');
const helper = require('../src/docker/wakeHelper');
const servers = require('../src/services/servers');
const wake = require('../src/services/wake');
const ports = require('../src/services/ports');
const { handleEvent } = require('../src/docker/watcher');
const { recordEvent } = require('../src/events');
const { guardOp } = require('../src/services/opLock');
const { dataPath } = require('../src/storage/pathGuard');

const ID = 'srv_wake';
const AUTO_STOP_LOG = [
  '[12:00:00] [Server thread/INFO]: Steve left the game',
  '[Autostop loop] No client reconnected - stopping',
  '[2026-12-01T12:10:00+00:00] [Autostop] Stopping Java process',
].join('\n');

let cookie;
let operator;
let viewer;
let port;
/** The pretend container. */
const box = { up: false, exitCode: 0, log: '', failStart: null, starts: 0, portWasFree: null };

/** Every start the panel began in this test, by a join or by hand: each is over when its promise is. */
let begun = [];
/**
 * Wait until the panel is done with the nth start. The container is up before that, and until then the
 * panel refuses what comes next.
 */
async function startIsOver(n = 1) {
  await until(() => begun.length >= n, 'the start');
  await begun[n - 1];
}

const row = () => db.get('SELECT * FROM servers WHERE id = ?', ID);
const events = (type) =>
  db.all('SELECT summary FROM events WHERE server_id = ? AND type = ? ORDER BY id', ID, type).map((e) => e.summary);

async function until(fn, what = 'it') {
  for (let i = 0; i < 500; i += 1) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`waited five seconds for ${what}`);
}

/** One the panel accepts: the system also hands out ports above 64535, which it doesn't. */
const freePort = async () => {
  for (;;) {
    const p = await anyFreePort();
    if (p <= 64535) return p;
  }
};
const anyFreePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = /** @type {import('node:net').AddressInfo} */ (s.address()).port;
      s.close(() => resolve(p));
    });
  });

/** Whether somebody listens on a port. */
const taken = (p) =>
  new Promise((resolve) => {
    const s = net.connect(p, '127.0.0.1');
    s.on('connect', () => (s.destroy(), resolve(true)));
    s.on('error', () => resolve(false));
  });

async function login(username, role) {
  const password = `${username}-pass-123`;
  await require('../src/services/auth').createUser({ username, password, role }, { actor: 'test' });
  const r = await app.req('POST', '/login', { body: { username, password } });
  return (r.setCookie || []).map((c) => c.split(';')[0]).join('; ');
}

const writeData = (file, content) => {
  fs.mkdirSync(dataPath('servers', ID), { recursive: true });
  fs.writeFileSync(dataPath('servers', ID, file), typeof content === 'string' ? content : JSON.stringify(content));
};

/** The container ends by itself, the way Docker tells it. */
async function containerEnds({ log = AUTO_STOP_LOG, exitCode = 0 } = {}) {
  Object.assign(box, { up: false, log, exitCode });
  await handleEvent({ status: 'die', Actor: { Attributes: { 'msm.id': ID, exitCode: String(exitCode) } } });
}

async function fallAsleep() {
  box.up = true;
  // A new run: a stop or kill asked for before says nothing about how this one ends.
  db.run("UPDATE servers SET status = 'running', stay_off = 0 WHERE id = ?", ID);
  recordEvent({ serverId: ID, type: 'started', summary: 'Server start requested.' });
  await containerEnds();
  assert.equal(row().status, 'sleeping');
}

test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
  operator = await login('wake-op', 'operator');
  viewer = await login('wake-view', 'viewer');
});
test.after(async () => {
  await wake.shutdown();
  const scheduler = require('../src/services/scheduler');
  for (const s of db.all('SELECT id FROM schedules')) scheduler.deleteSchedule(s.id, { actor: 'test' });
  await app.stop();
});

test.beforeEach(async (t) => {
  await Promise.allSettled(begun); // of the test before
  begun = [];
  await wake.shutdown();
  Object.assign(box, { up: false, exitCode: 0, log: '', failStart: null, starts: 0, portWasFree: null });
  for (const table of ['servers', 'events', 'player_sessions', 'integrations']) db.run(`DELETE FROM ${table}`);
  fs.rmSync(dataPath('servers', ID), { recursive: true, force: true });
  writeData('server.properties', 'white-list=false\n');
  port = await freePort();
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb,
       env_json, wake_on_join, last_started_at)
     VALUES (?, 'Home', 'PAPER', ?, ?, 'x', 1024, 1536, '{"ENABLE_AUTOSTOP":"true","MOTD":"§aHome","MAX_PLAYERS":"7"}', 1,
       datetime('now', '-1 hour'))`,
    ID,
    port,
    port > 60000 ? port - 1000 : port + 1000
  );
  const start = servers.startServer;
  t.mock.method(servers, 'startServer', (...args) => {
    const promise = start(...args);
    begun.push(promise);
    return promise;
  });
  t.mock.method(persistence, 'inContainer', () => false);
  t.mock.method(ports, 'probe', async () => true);
  t.mock.method(images, 'ensureImage', async () => {});
  t.mock.method(logs, 'fetchLogs', async () => box.log);
  t.mock.method(containers, 'removeContainer', async () => {
    box.up = false;
  });
  t.mock.method(containers, 'createContainer', async () => 'cid-new');
  t.mock.method(containers, 'killContainer', async () => {});
  t.mock.method(containers, 'stopContainer', async () => {
    box.up = false;
  });
  t.mock.method(containers, 'inspectStatus', async () => ({
    exists: true,
    status: box.up ? 'running' : box.exitCode === 0 ? 'stopped' : 'crashed',
    exitCode: box.up ? null : box.exitCode,
  }));
  t.mock.method(containers, 'startContainer', async () => {
    box.starts += 1;
    box.portWasFree = !(await taken(port));
    if (box.failStart) throw box.failStart;
    box.up = true;
  });
});

// ---- the whole round ---------------------------------------------------------

test('an empty server falls asleep, shows it in the server list, and a join starts it', async () => {
  await fallAsleep();
  assert.deepEqual(events('asleep'), ['Nobody was playing, so the server went to sleep. Joining it starts it again.']);
  assert.deepEqual(events('stopped'), [], 'not told twice');
  assert.deepEqual(events('crashed'), []);

  const { status } = await mc.serverList(port);
  assert.equal(status.description.text, 'Home\nSleeping. Join to wake it up.');
  assert.equal(status.players.max, 7);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(box.starts, 0, 'looking at the server list never wakes it');

  assert.match(await mc.login(port, 'Steve'), /is starting now\. Try again in a minute/);
  await startIsOver();
  assert.deepEqual([box.up, row().status], [true, 'starting']);
  assert.equal(box.portWasFree, true, 'the listener let go of the port first');
  assert.equal(row().sleeping_since, null);
  assert.equal(await taken(port), false, 'and did not come back');
  assert.deepEqual(events('woken'), ['Somebody joining as Steve woke the server.']);
});

test('many joins at once start it once', async () => {
  await fallAsleep();
  await Promise.all(Array.from({ length: 10 }, (_, i) => mc.login(port, `Friend_${i}`)));
  await startIsOver();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(box.starts, 1);
  assert.equal(events('woken').length, 1);
});

test('only the auto-stop puts it to sleep', async () => {
  const cases = {
    'a stop typed in the game': { log: '[12:00:00] [Server thread/INFO]: Stopping the server' },
    'somebody writing the words in chat': {
      log: '[12:00:00] [Server thread/INFO]: <Eve> [Autostop loop] No client reconnected - stopping',
    },
    'the auto-stop still counting': { log: '[Autostop loop] All clients disconnected - stopping in 3600 seconds' },
    'a crash': { exitCode: 1 },
  };
  for (const [what, end] of Object.entries(cases)) {
    db.run("UPDATE servers SET status = 'running' WHERE id = ?", ID);
    await containerEnds(end);
    assert.equal(row().sleeping_since, null, what);
    assert.equal(row().status, end.exitCode ? 'crashed' : 'stopped', what);
    assert.equal(await taken(port), false, what);
  }
});

test('without the setting it just stops, as before', async () => {
  db.run('UPDATE servers SET wake_on_join = 0');
  await containerEnds();
  assert.equal(row().status, 'stopped');
  assert.deepEqual(events('stopped'), ['Server stopped (exit code 0).']);
  assert.equal(await taken(port), false);
});

// ---- who may wake it ----------------------------------------------------------

test('with a whitelist only its names and operators wake it, and everybody gets the same answer', async () => {
  writeData('server.properties', 'motd=x\nwhite-list=true\n');
  writeData('whitelist.json', [{ uuid: '1', name: 'Steve' }]);
  writeData('ops.json', [{ uuid: '2', name: 'Admin' }]);
  await fallAsleep();
  const stranger = await mc.login(port, 'Stranger');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(box.starts, 0);
  assert.match(stranger, /when a player on its whitelist joins/);
  assert.equal(wake.mayWake(ID, 'ADMIN'), true);
  assert.equal(await mc.login(port, 'steve'), stranger, 'the answer gives nothing away');
  await startIsOver();
  assert.equal(box.starts, 1);
});

test('a whitelist that cannot be read lets nobody wake it, and a banned name never does', () => {
  writeData('server.properties', 'white-list=true\n');
  assert.equal(wake.mayWake(ID, 'Steve'), false);
  writeData('whitelist.json', 'not json');
  assert.equal(wake.mayWake(ID, 'Steve'), false);
  writeData('whitelist.json', [{ name: 'Steve' }]);
  assert.equal(wake.mayWake(ID, 'Steve'), true);
  writeData('banned-players.json', [{ name: 'steve' }]);
  assert.equal(wake.mayWake(ID, 'Steve'), false);
  writeData('server.properties', 'white-list=false\n');
  assert.equal(wake.mayWake(ID, 'Steve'), false);
  assert.equal(wake.mayWake(ID, 'Alex'), true);
});

test('three wakes that nobody played on pause it; playing, or Start in the panel, does not wait', async () => {
  for (let i = 0; i < wake.MAX_IDLE_WAKES; i += 1) {
    await fallAsleep();
    await mc.login(port, 'Scanner');
    await startIsOver(i + 1);
    assert.equal(events('woken').length, i + 1);
  }
  await fallAsleep();
  assert.equal(events('wake-paused').length, 1);
  assert.match(await mc.login(port, 'Scanner'), /joining doesn't start it right now/);
  assert.match((await mc.serverList(port)).status.description.text, /Its owner can start it/);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(box.starts, wake.MAX_IDLE_WAKES);

  // Somebody really played: the count starts again.
  db.run(
    'INSERT INTO player_sessions (server_id, player, started_at) VALUES (?, ?, ?)',
    ID,
    'Steve',
    new Date(Date.now() + 1000).toISOString()
  );
  await mc.login(port, 'Steve');
  await startIsOver(wake.MAX_IDLE_WAKES + 1);
  assert.equal(box.starts, wake.MAX_IDLE_WAKES + 1);
});

test('while the panel works on the server, no join starts it, and it is no failure', async () => {
  const { setTimeout: wait } = require('node:timers/promises');
  const { holdServer } = require('../src/services/opLock');
  const tasks = require('../src/services/tasks');
  await fallAsleep();
  /** Every way something can be at work on a server, and how it ends. */
  const work = {
    'a guarded action, like a backup or a restore': () => {
      let finish;
      const done = guardOp('backup', () => new Promise((r) => (finish = r)))(ID);
      return async () => {
        finish();
        await done;
      };
    },
    'work in several steps, like a pack update': () => holdServer(ID, 'pack update'),
    'a task that changes files, like an import': () =>
      tasks.createTask('Importing…', { serverId: ID, changesFiles: true }).done,
  };
  for (const [what, begin] of Object.entries(work)) {
    const end = begin();
    await wait(10);
    assert.match(await mc.login(port, 'Steve'), /panel is working on it right now/, what);
    await wait(50);
    assert.equal(box.starts, 0, what);
    // And nothing promises a wake meanwhile: the server list, the page, the API.
    assert.match(JSON.stringify((await mc.serverList(port)).status.description), /being worked on/, what);
    const told = wake.describe(servers.getServer(ID));
    assert.equal(told.joinWakes, false, what);
    assert.match(told.note, /working on the server right now/, what);
    await end();
    await wait(20);
    assert.match(JSON.stringify((await mc.serverList(port)).status.description), /Join to wake it up/, what);
    assert.equal(wake.describe(servers.getServer(ID)).joinWakes, true, what);
  }
  assert.deepEqual(events('wake-failed'), []);
  assert.equal(row().status, 'sleeping');
  await mc.login(port, 'Steve');
  await startIsOver();
  assert.equal(box.starts, 1);
});

test('work that only reads, or that hung for hours, does not keep the server asleep', async (t) => {
  const tasks = require('../src/services/tasks');
  const { HOLD_MAX_SILENCE_MS } = require('../src/services/opLock');
  await fallAsleep();
  const reading = tasks.createTask('Checking for updates…', { serverId: ID });
  assert.equal(wake.describe(servers.getServer(ID)).joinWakes, true);
  reading.done();

  const hung = tasks.createTask('Importing…', { serverId: ID, changesFiles: true });
  let ahead = 0;
  const real = Date.now;
  t.mock.method(Date, 'now', () => real() + ahead);
  ahead = HOLD_MAX_SILENCE_MS - 1000;
  hung.step('Still at it…');
  ahead = HOLD_MAX_SILENCE_MS + 1000;
  await wake.onLogin(ID, 'Steve');
  assert.equal(box.starts, 0, 'it gave a sign of life');
  ahead = 2 * HOLD_MAX_SILENCE_MS;
  await wake.onLogin(ID, 'Steve');
  assert.equal(box.starts, 1);
  hung.done();
});

test("a whitelist that can't be read counts as on", async () => {
  writeData('whitelist.json', [{ name: 'Alex' }]);
  const file = dataPath('servers', ID, 'server.properties');
  fs.rmSync(file);
  fs.mkdirSync(file); // what a test can make on every system; a named pipe is refused the same way
  await fallAsleep();
  assert.match(await mc.login(port, 'Steve'), /a player on its whitelist/);
  await wake.onLogin(ID, 'Steve');
  assert.equal(box.starts, 0);
  assert.equal(require('../src/services/players').getWhitelistEnforced(ID), false, 'the Players tab claims nothing');
  await wake.onLogin(ID, 'Alex');
  assert.equal(box.starts, 1);
});

test('a named pipe in place of server.properties does not freeze the panel', async (t) => {
  if (process.platform === 'win32') return t.skip('Windows has no named pipes in folders.');
  const file = dataPath('servers', ID, 'server.properties');
  fs.rmSync(file);
  require('node:child_process').execFileSync('mkfifo', [file]);
  assert.equal(require('../src/services/players').readWhitelistEnforced(ID), null);
});

test('a stop that failed does not keep the server from falling asleep later', async () => {
  box.up = true;
  db.run("UPDATE servers SET status = 'running' WHERE id = ?", ID);
  recordEvent({ serverId: ID, type: 'started', summary: 'Server start requested.' });
  recordEvent({ serverId: ID, type: 'stop-requested', summary: 'Graceful stop requested.' });
  recordEvent({ serverId: ID, type: 'stop-failed', summary: 'Stop failed.' });
  Object.assign(box, { up: false, log: AUTO_STOP_LOG });
  await servers.refreshStatuses();
  assert.equal(row().status, 'sleeping');
});

test('a server that slept reads Stopped afterwards, not Crashed, whatever its exit code', async (t) => {
  const real = containers.inspectStatus;
  t.mock.method(containers, 'inspectStatus', async () => ({
    ...(await real(ID)),
    finishedAt: new Date().toISOString(),
  }));
  box.up = true;
  db.run("UPDATE servers SET status = 'running' WHERE id = ?", ID);
  recordEvent({ serverId: ID, type: 'started', summary: 'Server start requested.' });
  await containerEnds({ exitCode: 143 });
  assert.equal(row().status, 'sleeping');
  await servers.refreshStatuses();
  assert.equal(row().status, 'sleeping');
  await wake.letGoForWork(ID); // the sleep ends without a start and without a Stop
  await servers.refreshStatuses();
  assert.equal(row().status, 'stopped');
});

test('the switch warns when there is no whitelist, and only then', async () => {
  const page = async () => (await app.req('GET', `/servers/${ID}/settings`, { cookie })).text;
  assert.match(await page(), /anybody who finds its address can wake it/);
  writeData('server.properties', 'white-list=true\n');
  assert.doesNotMatch(await page(), /anybody who finds its address can wake it/);
  fs.rmSync(dataPath('servers', ID, 'server.properties')); // never ran: its settings answer
  assert.match(await page(), /anybody who finds its address can wake it/);
  db.run("UPDATE servers SET env_json = json_set(env_json, '$.ENABLE_WHITELIST', 'true') WHERE id = ?", ID);
  assert.doesNotMatch(await page(), /anybody who finds its address can wake it/);
});

/** Stand in for everything of a pack update but its order of steps. */
function mockUpgrade(t, { backup = async () => {}, apply = async () => {} }) {
  const packs = require('../src/services/packs');
  t.mock.method(packs, 'packIdentity', () => ({
    platform: 'modrinth',
    project_ref: 'x',
    pinned_version_name: '1',
    pinned_version_id: 'a',
  }));
  t.mock.method(packs, 'resolvePack', async () => ({ versionId: 'b', versionName: '2', mcVersion: null }));
  t.mock.method(packs, 'applyPack', async () => {
    await apply();
    return { previous: null };
  });
  t.mock.method(require('../src/services/backups'), 'createBackup', async () => {
    await backup();
    return { id: 'b1' };
  });
  return () => require('../src/updates/upgrade').upgradePack(ID, { versionId: 'b', actor: 'test' });
}

test('a pack update lets go of the sleep before its backup: nobody can start it halfway', async (t) => {
  await fallAsleep();
  const seen = [];
  const tryToJoin = async () => {
    seen.push(await taken(port), row().status);
    await wake.onLogin(ID, 'Steve'); // one that was on its way already
  };
  const upgrade = mockUpgrade(t, {
    backup: tryToJoin,
    apply: async () => {
      await tryToJoin();
      throw new Error('the files are half replaced');
    },
  });
  await assert.rejects(upgrade(), /half replaced/);
  assert.deepEqual(seen, [false, 'stopped', false, 'stopped']);
  assert.equal(box.starts, 0);
  // Half replaced: only a person may start it.
  assert.equal(row().status, 'stopped');
  assert.equal(row().sleeping_since, null);
  assert.equal(await taken(port), false);
  assert.match(events('stopped').at(-1), /It stays off after the failed update/);
});

test('a server that falls asleep during the backup of a pack update is not left waiting for joins either', async (t) => {
  box.up = true;
  db.run("UPDATE servers SET status = 'running' WHERE id = ?", ID);
  recordEvent({ serverId: ID, type: 'started', summary: 'Server start requested.' });
  const upgrade = mockUpgrade(t, {
    backup: async () => {
      await fallAsleep();
      assert.equal(row().status, 'sleeping');
    },
    apply: async () => {
      throw new Error('the files are half replaced');
    },
  });
  await assert.rejects(upgrade(), /half replaced/);
  assert.equal(row().status, 'stopped');
  assert.equal(await taken(port), false);
});

test('a pack update that changed nothing leaves the server asleep, unless somebody pressed Stop meanwhile', async (t) => {
  await fallAsleep();
  let meanwhile = async () => {};
  const upgrade = mockUpgrade(t, {
    backup: async () => {
      await meanwhile();
      throw new Error('no room for a backup');
    },
  });
  await assert.rejects(upgrade(), /no room/);
  assert.equal(row().status, 'sleeping');
  assert.ok(await taken(port));
  meanwhile = () => servers.stopServer(ID, { actor: 'test' });
  await assert.rejects(upgrade(), /no room/);
  assert.equal(row().status, 'stopped');
  assert.equal(await taken(port), false);
});

test('a pack update of a server that a join is starting waits for its turn', async (t) => {
  await fallAsleep();
  const upgrade = mockUpgrade(t, {});
  const joining = wake.onLogin(ID, 'Steve');
  await assert.rejects(upgrade(), /Somebody just joined/);
  await joining;
  assert.equal(box.starts, 1);
});

test('a Stop, Kill or Restart that arrives while the panel reads the log wins', async (t) => {
  for (const type of ['stopServer', 'killServer', 'restartServer']) {
    box.up = true;
    db.run("UPDATE servers SET status = 'running', sleeping_since = NULL, stay_off = 0 WHERE id = ?", ID);
    recordEvent({ serverId: ID, type: 'started', summary: 'Server start requested.' });
    let reading;
    const isReading = new Promise((r) => (reading = r));
    let read;
    t.mock.method(logs, 'fetchLogs', () => {
      reading();
      return new Promise((r) => (read = () => r(AUTO_STOP_LOG)));
    });
    const ending = containerEnds();
    await isReading;
    const asked = servers[type](ID, { actor: 'test' });
    if (type !== 'restartServer') await asked;
    read();
    await Promise.all([asked, ending]);
    assert.equal(row().sleeping_since, null, type);
    assert.notEqual(row().status, 'sleeping', type);
    assert.deepEqual(events('asleep'), [], type);
    assert.ok(!events('stopped').some((s) => /exit code/.test(s)), `${type} is told once`);
  }
});

test('the minute check does not put a stopped server to sleep either', async () => {
  box.up = true;
  db.run("UPDATE servers SET status = 'running' WHERE id = ?", ID);
  recordEvent({ serverId: ID, type: 'started', summary: 'Server start requested.' });
  recordEvent({ serverId: ID, type: 'stop-requested', summary: 'Graceful stop requested.' });
  Object.assign(box, { up: false, log: AUTO_STOP_LOG });
  await servers.refreshStatuses();
  assert.equal(row().status, 'stopped');
  assert.equal(row().sleeping_since, null);
});

// ---- the port -----------------------------------------------------------------

test('a start that fails takes the port back and says why', async () => {
  await fallAsleep();
  box.failStart = Object.assign(new Error('driver failed programming external connectivity: internal detail 0xdead'), {
    statusCode: 500,
  });
  await mc.login(port, 'Steve');
  await until(() => events('wake-failed').length === 1, 'the failure in history');
  assert.doesNotMatch(events('wake-failed')[0], /0xdead/);
  await until(() => row().status === 'sleeping', 'the listener');
  assert.ok((await mc.serverList(port)).status);
});

test('starts that fail count like wakes nobody played on, wait longer each time, and are told once per reason', async (t) => {
  let ahead = 0;
  const real = Date.now;
  t.mock.method(Date, 'now', () => real() + ahead);
  await fallAsleep();
  box.failStart = Object.assign(new Error('driver failed'), { statusCode: 500 });
  const join = async () => {
    await wake.onLogin(ID, 'Bot');
    await wake.sync(ID);
  };
  for (let i = 0; i < 20; i += 1) await join();
  assert.equal(box.starts, 1, 'not again within a minute');
  ahead += 61_000;
  for (let i = 0; i < 20; i += 1) await join();
  assert.equal(box.starts, 2);
  ahead += 61_000;
  await join();
  assert.equal(box.starts, 2, 'the second time it waits longer');
  ahead += 10 * 60_000;
  await join();
  assert.equal(box.starts, wake.MAX_IDLE_WAKES);
  ahead += 60 * 60_000;
  await join();
  assert.equal(box.starts, wake.MAX_IDLE_WAKES, 'and now it is paused');
  assert.equal(events('wake-failed').length, 1);
  assert.equal(events('wake-paused').length, 1);
  assert.match(wake.describe(servers.getServer(ID)).note, /nobody got to play/);

  box.failStart = null;
  await servers.startServer(ID, { actor: 'test' });
  await fallAsleep();
  await join();
  assert.equal(box.starts, wake.MAX_IDLE_WAKES + 2, 'a start that worked clears it');
});

test('a listener that breaks lets go of the port, and the next check takes it again', async (t) => {
  const made = [];
  const real = net.createServer;
  t.mock.method(net, 'createServer', (...args) => {
    const s = real(...args);
    made.push(s);
    return s;
  });
  await fallAsleep();
  const broken = made.at(-1);
  broken.emit('error', Object.assign(new Error('accept EMFILE'), { code: 'EMFILE' }));
  await until(() => row().status === 'stopped', 'the bad news');
  assert.equal(broken.listening, false);
  assert.match(wake.describe(servers.getServer(ID)).note, /tries again within a minute/);
  await wake.syncAll();
  assert.equal(row().status, 'sleeping');
  assert.ok((await mc.serverList(port)).status);
  await servers.stopServer(ID, { actor: 'test' });
  assert.equal(await taken(port), false, 'nothing is left on it');
});

test('a port something else holds: it reads as stopped, says so once, and recovers by itself', async (t) => {
  const other = net.createServer().listen(port, '127.0.0.1');
  t.after(() => other.close()); // left open, it would keep this file from ever finishing
  await once(other, 'listening');
  await containerEnds();
  assert.equal(row().status, 'stopped');
  await wake.syncAll();
  await wake.syncAll();
  assert.deepEqual(events('wake-failed'), [
    "The server is empty and stopped, but joining can't wake it: Something else on this machine is using its port.",
  ]);
  const page = await app.req('GET', `/servers/${ID}`, { cookie });
  assert.match(page.text, /joining can(&#x27;|')t wake it/);
  await new Promise((r) => other.close(r));
  await wake.syncAll();
  assert.equal(row().status, 'sleeping');
});

test('started by hand, stopped by hand, killed or deleted: nothing keeps listening', async () => {
  await fallAsleep();
  await servers.startServer(ID, { actor: 'test' });
  assert.equal(box.portWasFree, true);
  assert.equal(await taken(port), false);
  assert.deepEqual(events('woken'), []);

  await fallAsleep();
  await servers.stopServer(ID, { actor: 'test' });
  assert.equal(row().status, 'stopped');
  assert.equal(await taken(port), false);
  await wake.syncAll();
  await servers.refreshStatuses();
  assert.equal(row().status, 'stopped', 'and it stays off');

  await fallAsleep();
  await servers.stopServerUnguarded(ID, { actor: 'test' }); // what a restore does
  assert.equal(await taken(port), false);

  await fallAsleep();
  await servers.killServer(ID, { actor: 'test' });
  assert.equal(await taken(port), false);

  await fallAsleep();
  await servers.deleteServer(ID, { actor: 'test' });
  assert.equal(await taken(port), false);
  await wake.syncAll();
  assert.equal(await taken(port), false);
});

test('a new port is listened on, the old one let go', async () => {
  await fallAsleep();
  const next = await freePort();
  await servers.changeGamePort(ID, next, { actor: 'test', isAdmin: true });
  assert.equal(row().status, 'sleeping');
  assert.equal(await taken(port), false);
  assert.ok((await mc.serverList(next)).status);
});

test('rebuilding a sleeping server leaves it asleep', async () => {
  await fallAsleep();
  await servers.recreateServer(ID, { actor: 'test' });
  await servers.refreshStatuses();
  assert.equal(row().status, 'sleeping');
  assert.equal(box.starts, 0);
});

test('a panel restart: it is listening again, and an auto-stop it missed counts', async () => {
  await fallAsleep();
  await wake.shutdown(); // the old panel is gone, and its listener with it
  assert.equal(await taken(port), false);
  await servers.refreshStatuses({ boot: true });
  assert.equal(row().status, 'stopped', 'not "sleeping" while nobody can wake it');
  await wake.resume();
  assert.equal(row().status, 'sleeping');
  assert.ok(await taken(port));

  await servers.startServer(ID, { actor: 'test' });
  db.run("UPDATE servers SET status = 'running' WHERE id = ?", ID);
  Object.assign(box, { up: false, log: AUTO_STOP_LOG, exitCode: 143 });
  await servers.refreshStatuses({ boot: true });
  assert.equal(row().status, 'sleeping');
  assert.deepEqual(events('offline-after-restart'), []);
});

test('the minute check keeps a sleeping server asleep, whatever its exit code was', async () => {
  await fallAsleep();
  box.exitCode = 143;
  await servers.refreshStatuses();
  assert.equal(row().status, 'sleeping');
});

test('schedules: a start starts it, a stop switches it off, a restart and a command leave it asleep', async () => {
  const scheduler = require('../src/services/scheduler');
  const run = (taskType, payload) =>
    scheduler.runTask({ id: 's', task_type: taskType, server_id: ID, payload_json: JSON.stringify(payload || {}) });
  await fallAsleep();
  await run('restart');
  await run('rcon', { command: 'say hi' });
  assert.equal(row().status, 'sleeping');
  assert.deepEqual(events('schedule-skipped'), [
    'Scheduled restart skipped because the server is asleep.',
    'Scheduled command skipped because the server is asleep.',
  ]);
  await run('start');
  assert.equal(box.starts, 1);
  await fallAsleep();
  await run('stop');
  assert.equal(row().status, 'stopped');
  assert.equal(row().sleeping_since, null);
});

test('a restart that is refused leaves a server that just went empty asleep', async (t) => {
  // The version check before a restart takes a moment, and the server ends by itself in it.
  let refuse;
  t.mock.method(require('../src/services/versionChange'), 'holdForWorld', () => new Promise((r) => (refuse = r)));
  box.up = true;
  db.run("UPDATE servers SET status = 'running' WHERE id = ?", ID);
  recordEvent({ serverId: ID, type: 'started', summary: 'Server start requested.' });
  const asked = assert.rejects(servers.restartServer(ID, { actor: 'test' }), { status: 409 });
  await until(() => refuse, 'the version check');
  const ending = containerEnds();
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(events('asleep'), [], 'not judged before the restart is');
  refuse({ refuse: 'The world is newer.' });
  await Promise.all([asked, ending]);
  assert.equal(row().status, 'sleeping');
  assert.deepEqual(events('stopped'), []);
});

test('a sleeping server whose world is newer than its version stays asleep, with the port held', async (t) => {
  await fallAsleep();
  const reason = 'This server is set to an older version than its world, so it was not started.';
  let whileAsked;
  t.mock.method(require('../src/services/versionChange'), 'holdForWorld', async () => {
    whileAsked = await taken(port);
    return { refuse: reason };
  });
  await mc.login(port, 'Steve');
  await until(() => events('wake-failed').length === 1, 'the failure in history');
  assert.equal(events('wake-failed')[0], `A join could not wake the server: ${reason}`);
  assert.equal(whileAsked, true, 'asked before the listener lets go');
  assert.equal(box.starts, 0);
  assert.equal(row().status, 'sleeping');
  assert.equal(await taken(port), true);
  await assert.rejects(servers.restartServer(ID, { actor: 'test' }), { status: 409 });
  assert.equal(row().status, 'sleeping', 'a refused restart does not switch it off');
});

test('restarting a sleeping server only starts it, and one that cannot start sleeps on', async () => {
  await fallAsleep();
  box.failStart = new Error('driver failed');
  await assert.rejects(servers.restartServer(ID, { actor: 'test' }));
  assert.deepEqual([wake.isAsleep(ID), row().stay_off], [true, 0]);
  await until(() => row().status === 'sleeping', 'the listener');
  box.failStart = null;
  await servers.restartServer(ID, { actor: 'test' });
  assert.deepEqual([row().status, row().sleeping_since], ['starting', null]);
  assert.deepEqual(events('stopped'), [], 'nobody switched it off');
  assert.equal(box.portWasFree, true);
});

test('an API key starts, restarts and stops a sleeping server, and so does whatever else asks from outside', async () => {
  const outsidePower = require('../src/services/outsidePower');
  const made = await app.req('POST', '/api/api-tokens', {
    cookie,
    body: { label: 'Home', power: true, serverIds: [ID] },
  });
  assert.ok(made.json.token.token, made.text);
  const ask = (action) =>
    app.req('POST', `/api/v1/servers/${ID}/${action}`, {
      headers: { Authorization: `Bearer ${made.json.token.token}` },
    });
  for (const action of ['start', 'restart']) {
    await fallAsleep();
    const r = await ask(action);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([r.status, r.json.server.state], [200, 'starting'], action);
    assert.equal(box.portWasFree, true, action);
    assert.equal(row().sleeping_since, null, action);
  }
  await fallAsleep();
  const stopped = await ask('stop');
  assert.deepEqual([stopped.status, stopped.json.server.state], [200, 'stopped']);
  assert.equal(await taken(port), false);

  // The Discord bot goes through the same door.
  const fromDiscord = (action) =>
    outsidePower.requestPower({
      action,
      serverId: ID,
      actor: 'Discord: Alex',
      via: 'from Discord',
      turnKey: 'discord:1',
      covers: () => true,
    });
  await fallAsleep();
  assert.equal((await fromDiscord('start')).status, 'starting');
  await fallAsleep();
  assert.equal((await fromDiscord('stop')).status, 'stopped');
  assert.equal(row().sleeping_since, null);
});

// ---- turned off or only asleep (servers.stay_off) -------------------------------

/** The panel goes down and comes up again. */
async function panelRestarts() {
  await wake.shutdown();
  await servers.refreshStatuses({ boot: true });
  await wake.resume();
  return servers.wantsCrashRestart(row(), row().status);
}

test('falling asleep does not turn the server off: after a panel restart it still sleeps, and wakes', async () => {
  db.run('UPDATE servers SET auto_restart = 1 WHERE id = ?', ID);
  box.up = true;
  db.run("UPDATE servers SET status = 'running' WHERE id = ?", ID);
  recordEvent({ serverId: ID, type: 'started', summary: 'Server start requested.' });
  await containerEnds({ exitCode: 143 }); // some server software ends its auto-stop like this
  assert.deepEqual([row().status, row().stay_off], ['sleeping', 0]);
  assert.equal(await panelRestarts(), false, 'it is not a crash either');
  assert.deepEqual([row().status, row().stay_off], ['sleeping', 0]);
  await mc.login(port, 'Steve');
  await startIsOver();
  assert.equal(row().status, 'starting');
  assert.equal(row().stay_off, 0);
});

test('a panel that ends while it starts a sleeping server finds it running, and a Stop stops it', async (t) => {
  let isUp;
  const up = new Promise((r) => (isUp = r));
  let answer;
  // Also when an assertion fails: the next test waits until this start is over.
  t.after(() => answer?.());
  t.mock.method(containers, 'startContainer', async () => {
    box.up = true;
    isUp();
    await new Promise((r) => (answer = r));
  });
  await fallAsleep();
  const joining = wake.onLogin(ID, 'Steve');
  await up;
  // While it starts, nothing else gets in between, and a second start is the same one.
  for (const what of ['stopServer', 'killServer', 'deleteServer', 'restartServer']) {
    await assert.rejects(servers[what](ID, { actor: 'test' }), { code: 'BUSY' }, what);
  }
  await servers.refreshStatuses();
  assert.ok(row().sleeping_since, 'the start itself writes down that it is awake');
  const left = row();
  answer();
  await joining;
  // The panel ended before Docker's answer: this is what it left in the database.
  db.run('UPDATE servers SET status = ?, sleeping_since = ? WHERE id = ?', left.status, left.sleeping_since, ID);

  await panelRestarts();
  assert.deepEqual([row().status, row().sleeping_since], ['running', null]);
  assert.equal(await taken(port), false, "the port is the server's");
  await servers.stopServer(ID, { actor: 'test' });
  assert.equal(box.up, false, 'and a Stop reaches the container');
  assert.deepEqual([row().status, row().stay_off], ['stopped', 1]);
});

for (const off of ['killServer', 'stopServer']) {
  test(`${off} while it sleeps or wakes: it stays off, also after a panel restart without its history`, async (t) => {
    t.mock.method(containers, 'killContainer', async () => {
      if (box.up) Object.assign(box, { up: false, exitCode: 137 });
    });
    db.run('UPDATE servers SET auto_restart = 1 WHERE id = ?', ID);
    for (const when of ['asleep', 'waking']) {
      await fallAsleep();
      if (when === 'waking') {
        await mc.login(port, 'Steve');
        await startIsOver();
        assert.equal(events('woken').length, 1);
      }
      await servers[off](ID, { actor: 'test' });
      // Its end arrives late, with the lines of an auto-stop in the log.
      if (when === 'waking') await containerEnds({ exitCode: box.exitCode });
      db.run('DELETE FROM events WHERE server_id = ?', ID);
      assert.equal(await panelRestarts(), false, when);
      assert.deepEqual([row().status, row().stay_off, row().sleeping_since], ['stopped', 1, null], when);
      assert.equal(await taken(port), false, when);
      box.exitCode = 0;
    }
    await servers.startServer(ID, { actor: 'test' });
    await fallAsleep();
    assert.equal(row().stay_off, 0, 'and after the next start it may sleep again');
  });
}

test('a server that was turned off does not fall asleep, whatever its history still says', async () => {
  box.up = true;
  db.run("UPDATE servers SET status = 'running', stay_off = 1 WHERE id = ?", ID);
  await containerEnds();
  assert.deepEqual([row().status, row().sleeping_since], ['stopped', null]);
});

// ---- the setting --------------------------------------------------------------

test('the setting: operators and admins may change it, viewers may not, and it needs the auto-stop', async () => {
  const patch = (who, body) => app.req('PATCH', `/api/servers/${ID}`, { cookie: who, body });
  assert.equal((await patch(viewer, { wakeOnJoin: false })).status, 403);
  assert.equal(row().wake_on_join, 1);
  assert.equal((await patch(operator, { wakeOnJoin: false })).status, 200);
  assert.equal(row().wake_on_join, 0);
  const on = await patch(cookie, { wakeOnJoin: true });
  assert.equal(on.status, 200);
  assert.equal(on.json.needsRecreate, false);
  assert.equal(row().wake_on_join, 1);
  // Off with the auto-stop, and not back by itself with it.
  assert.equal((await patch(cookie, { env: {} })).status, 200);
  assert.equal(row().wake_on_join, 0);
  assert.equal((await patch(cookie, { wakeOnJoin: true })).status, 400);
  assert.equal((await patch(cookie, { env: { ENABLE_AUTOSTOP: 'true' } })).status, 200);
  assert.equal(row().wake_on_join, 0);
});

test('switching it off while the server sleeps leaves a stopped server', async () => {
  await fallAsleep();
  await app.req('PATCH', `/api/servers/${ID}`, { cookie, body: { wakeOnJoin: false } });
  await until(async () => row().status === 'stopped' && !(await taken(port)), 'the listener to go');
  assert.equal(row().sleeping_since, null);
});

test('viewers see it asleep but cannot start or stop it', async () => {
  await fallAsleep();
  for (const action of ['start', 'stop']) {
    assert.equal((await app.req('POST', `/api/servers/${ID}/${action}`, { cookie: viewer })).status, 403);
  }
  assert.equal(row().status, 'sleeping');
  assert.equal((await app.req('POST', `/api/servers/${ID}/stop`, { cookie: operator })).status, 200);
  assert.equal(row().status, 'stopped');
});

// ---- what people see ----------------------------------------------------------

test('it reads "Sleeping", with a word on how it wakes, everywhere and as no problem anywhere', async () => {
  db.run(
    "INSERT INTO integrations (server_id, kind, enabled, config_json) VALUES (?, 'status-page', 1, ?)",
    ID,
    '{"slug":"home"}'
  );
  await fallAsleep();
  const get = async (url) => (await app.req('GET', url, { cookie: viewer })).text;
  assert.match(await get('/'), /Sleeping[\s\S]*Join to wake it/);
  assert.match(await get('/'), /1 sleeping/);
  assert.match(await get(`/servers/${ID}`), /Nobody is playing\. Joining the server wakes it up\./);
  assert.match(await get('/status/home'), /Sleeping[\s\S]*Join to wake the server up/);
  const summary = await app.req('GET', '/api/status/summary', { cookie });
  assert.deepEqual(summary.json.problems, []);

  require('../src/services/settings').setPublicApiEnabled(true);
  const made = require('../src/services/apiTokens');
  const { token } = made.createToken({ label: 'wake', scopeAll: true }, { actor: 'test' });
  const headers = { Authorization: `Bearer ${token}` };
  const api = (await app.req('GET', '/api/v1/servers', { headers })).json;
  assert.equal(api.servers[0].state, 'sleeping');
  assert.equal(api.servers[0].joinWakes, true);
  assert.deepEqual([api.total, api.online, api.sleeping], [1, 0, 1]);
  const metrics = (await app.req('GET', '/api/v1/metrics', { headers })).text;
  assert.match(metrics, /msm_server_up\{[^}]*\} 1/);
  assert.match(metrics, /msm_server_sleeping\{[^}]*\} 1/);
});

test('with a Bedrock port, the page says Bedrock players cannot wake it', async () => {
  db.run('UPDATE servers SET port_bedrock = 19140 WHERE id = ?', ID);
  await fallAsleep();
  assert.match((await app.req('GET', `/servers/${ID}`, { cookie })).text, /from Java Edition only/);
  assert.match(
    (await app.req('GET', `/servers/${ID}/settings`, { cookie })).text,
    /Bedrock players who come in through Geyser on this server can(&#x27;|')t/
  );
});

// ---- the server's own files -------------------------------------------------------

/** A PNG header: all the panel looks at. */
function png(width, height, size = 200) {
  const b = Buffer.alloc(size);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(b);
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

test("the server list shows the server's icon, and nothing else that lies in its place", async (t) => {
  const file = dataPath('servers', ID, 'server-icon.png');
  fs.mkdirSync(dataPath('servers', ID), { recursive: true });
  const shown = async () => {
    await wake.shutdown();
    await fallAsleep();
    const { favicon } = (await mc.serverList(port)).status;
    db.run("UPDATE servers SET sleeping_since = NULL, status = 'stopped'");
    return favicon;
  };
  fs.writeFileSync(file, png(64, 64));
  assert.equal(await shown(), `data:image/png;base64,${png(64, 64).toString('base64')}`);
  for (const [what, content] of Object.entries({
    'another file': Buffer.from('password=secret\n'.repeat(20)),
    'another size': png(128, 64),
    'a big file': png(64, 64, 30_000),
    'half a header': png(64, 64).subarray(0, 18),
  })) {
    fs.writeFileSync(file, content);
    assert.equal(await shown(), undefined, what);
  }
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.equal(await shown(), undefined, 'a folder');
  fs.rmSync(file, { recursive: true });

  // A folder in between that leads out of the server's own one (what Windows lets a test make).
  const { readSmallFile } = require('../src/storage/readSmallFile');
  fs.mkdirSync(dataPath('elsewhere'), { recursive: true });
  fs.writeFileSync(dataPath('elsewhere', 'x.txt'), 'not yours');
  fs.symlinkSync(dataPath('elsewhere'), path.join(dataPath('servers', ID), 'link'), 'junction');
  assert.equal(readSmallFile(['servers', ID, 'link', 'x.txt'], 1000), null);
  assert.equal(String(readSmallFile(['elsewhere', 'x.txt'], 1000)), 'not yours');
  assert.equal(readSmallFile(['elsewhere', 'x.txt'], 3), null, 'too big');
  try {
    fs.symlinkSync(dataPath('elsewhere', 'x.txt'), file);
  } catch {
    return t.diagnostic('This machine does not let a test make a link to a file.');
  }
  assert.equal(await shown(), undefined, 'a link to a file');
});

// ---- a panel in Docker --------------------------------------------------------

test('the helper container gets one port and nothing else', () => {
  const spec = helper.helperSpec({ serverId: ID, image: 'sha256:abc', hostPort: 25570, bindHost: '' });
  const h = spec.HostConfig;
  assert.deepEqual(h.PortBindings, { '25565/tcp': [{ HostPort: '25570' }] });
  assert.equal(h.Binds, undefined);
  assert.equal(h.Mounts, undefined);
  assert.equal(h.VolumesFrom, undefined);
  assert.equal(h.Privileged, undefined);
  assert.equal(h.ReadonlyRootfs, true);
  assert.deepEqual(h.CapDrop, ['ALL']);
  assert.deepEqual(h.SecurityOpt, ['no-new-privileges']);
  assert.notEqual(spec.User.split(':')[0], '0');
  assert.doesNotMatch(JSON.stringify(spec), /docker\.sock|SECRET|PASSWORD|TOKEN|DATA_DIR/i);
  // The watcher and the server list must not take it for a Minecraft server.
  assert.equal(spec.Labels['msm.id'], undefined);
  assert.equal(
    helper.helperSpec({ serverId: ID, hostPort: 1, bindHost: '192.0.2.4' }).HostConfig.PortBindings['25565/tcp'][0]
      .HostIp,
    '192.0.2.4'
  );
});

test('a panel in Docker uses the helper, and follows what it reports', async (t) => {
  t.mock.method(persistence, 'inContainer', () => true);
  t.mock.method(helper, 'ownContainer', async () => ({ image: 'x', hostNetwork: false }));
  let options;
  let stops = 0;
  t.mock.method(helper, 'startHelper', async (o) => {
    options = o;
    return { update() {}, stop: async () => void (stops += 1) };
  });
  await fallAsleep();
  assert.equal(options.hostPort, port);
  assert.equal(await taken(port), false, 'the panel itself does not listen');
  options.onJoin('Steve');
  await startIsOver();
  assert.equal(box.starts, 1);
  assert.equal(stops, 1);

  await fallAsleep();
  options.onExit(); // Docker removed it, say
  assert.equal(row().status, 'stopped');
  await wake.syncAll();
  assert.equal(row().status, 'sleeping');
});

test("Docker's words for a busy port are said in plain ones", async (t) => {
  t.mock.method(persistence, 'inContainer', () => true);
  t.mock.method(helper, 'ownContainer', async () => ({ image: 'x', hostNetwork: false }));
  t.mock.method(helper, 'startHelper', async () => {
    throw new Error(
      '(HTTP code 500) server error - Ports are not available: exposing port TCP 0.0.0.0:1: bind: Only one usage'
    );
  });
  await containerEnds();
  assert.equal(row().status, 'stopped');
  assert.match(events('wake-failed')[0], /Something else on this machine is using its port\.$/);
});

test('Docker behind another address is the same machine when the panel finds itself on it', async (t) => {
  t.mock.method(helper, 'dockerIsElsewhere', () => true); // tcp://docker-socket-proxy:2375, say
  t.mock.method(persistence, 'inContainer', () => true);
  const own = t.mock.method(helper, 'ownContainer', async () => ({ image: 'x', hostNetwork: false }));
  let started = 0;
  t.mock.method(helper, 'startHelper', async () => {
    started += 1;
    return { update() {}, stop: async () => {} };
  });
  await fallAsleep();
  assert.equal(started, 1);
  await servers.stopServer(ID, { actor: 'test' });

  for (const notHere of [async () => null, async () => Promise.reject(new Error('not found'))]) {
    own.mock.mockImplementation(notHere);
    db.run("UPDATE servers SET status = 'running', stay_off = 0 WHERE id = ?", ID);
    recordEvent({ serverId: ID, type: 'started', summary: 'Server start requested.' });
    await containerEnds();
    assert.equal(row().status, 'stopped');
    assert.match(events('wake-failed').at(-1), /Docker runs on another machine/);
    await servers.stopServer(ID, { actor: 'test' });
  }
  assert.equal(started, 1);
});

test('finding the own container, and Docker on another machine', () => {
  const id = 'a'.repeat(64);
  assert.deepEqual(
    helper.ownIdCandidates(`1 2 0:1 /var/lib/docker/containers/${id}/hostname /etc/hostname rw`, 'my-name'),
    [id]
  );
  assert.deepEqual(helper.ownIdCandidates('', '0123456789ab'), ['0123456789ab']);
  for (const h of ['tcp://192.168.1.10:2375', 'ssh://me@nas', 'tcp://docker:2375'])
    assert.ok(helper.dockerIsElsewhere(h), h);
  for (const h of [
    '',
    'unix:///var/run/docker.sock',
    'npipe:////./pipe/x',
    'tcp://127.0.0.1:2375',
    'tcp://localhost:2375',
  ]) {
    assert.equal(helper.dockerIsElsewhere(h), false, h);
  }
});
