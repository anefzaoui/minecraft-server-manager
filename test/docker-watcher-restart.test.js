'use strict';

// handleEvent() must drive the auto-restart path from the Docker event stream.
// The historical bug: the handler read only `evt.status`, but newer Docker
// daemons report the event kind as `Action`/`action` (e.g. Action:"die" for a
// crashed container). A SIGSEGV'd Java process emits Action:"die" with no
// `status`, so the old code bailed at the `status !== 'die'` guard and never
// marked the server crashed - let alone restarted it. This file pins that a
// die event reported via Action is treated exactly like a status:"die" one.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { migrate } = require('../src/db/migrate');
migrate();
const db = require('../src/db');

// Patch the watcher's dependencies BEFORE requiring it: watcher.js destructures
// `fetchLogs` and `inspectStatus` at module load, so a stub set later never
// takes effect (the same ordering constraint startup-watchdog.test.js notes).
const logs = require('../src/docker/logs');
logs.fetchLogs = async () => '';

const containers = require('../src/docker/containers');
let inspectResult = { exists: true, status: 'crashed' };
containers.inspectStatus = async () => inspectResult;

const { LABEL } = containers;

let started = 0;
const serversService = require('../src/services/servers');
// Cases that end by themselves (a success, a stop, a schedule turned off) get a
// budget they can never run out of: a short wall-clock budget made them give up
// early whenever a slow runner took longer than it over the first try. Only the
// cases about giving up keep a small one, and those can't pass by luck.
const NO_GIVE_UP_MS = 60_000;

serversService.startServer = async () => {
  started++;
};

const watcher = require('../src/docker/watcher');
const { recordEvent } = require('../src/events');

function seedServer(id, autoRestart) {
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher,
       heap_mb, container_memory_mb, status, auto_restart)
     VALUES (?, ?, 'PAPER', 25599, 26599, 'x', 1024, 1536, 'running', ?)`,
    id,
    'Watcher Test',
    autoRestart ? 1 : 0
  );
  return id;
}

const dieEvent = (id, { viaAction = true, exitCode = '1' } = {}) => ({
  Actor: { Attributes: { [LABEL]: id, exitCode } },
  ...(viaAction ? { Action: 'die' } : { status: 'die' }),
});

test('a die event reported as Action:"die" marks the container crashed', async () => {
  const id = seedServer('srv_watch_act', 0);

  await watcher.handleEvent(dieEvent(id, { viaAction: true }));

  assert.equal(db.get('SELECT status FROM servers WHERE id = ?', id).status, 'crashed');
});

test('an Action:"die" event actually restarts an auto_restart server (the end-to-end bug)', async (t) => {
  const id = seedServer('srv_watch_ar', 1);
  started = 0;
  // Fake timers so the guarded 5s restart backoff can be driven synchronously.
  t.mock.timers.enable({ apis: ['setTimeout'] });

  await watcher.handleEvent(dieEvent(id, { viaAction: true, exitCode: '1' }));

  const crash = db.get("SELECT * FROM events WHERE server_id = ? AND type = 'crashed' ORDER BY id DESC LIMIT 1", id);
  assert.ok(crash, 'a crashed event was recorded');
  assert.equal(JSON.parse(crash.details_json).armedRestart, true, 'the crash armed a restart');
  assert.equal(started, 0, 'no restart before the backoff elapses');

  t.mock.timers.tick(6_000);
  await new Promise((r) => setImmediate(r)); // let the fired restart settle
  t.mock.timers.reset();

  assert.equal(started, 1, 'the crashed server was restarted after the backoff');
  const restarted = db.get(
    "SELECT * FROM events WHERE server_id = ? AND type = 'auto-restarted' ORDER BY id DESC LIMIT 1",
    id
  );
  assert.ok(restarted, 'an auto-restarted event was recorded');
});

test('status:"die" and Action:"die" both reach the restart path identically', async (t) => {
  const viaStatus = seedServer('srv_watch_status', 1);
  const viaAction = seedServer('srv_watch_action', 1);
  started = 0;
  // Fake timers: both crashes arm a real 5 s restart otherwise, and it fires into
  // whichever later test is running then (a busy-retry test's startServer mock).
  t.mock.timers.enable({ apis: ['setTimeout'] });

  await watcher.handleEvent(dieEvent(viaStatus, { viaAction: false }));
  await watcher.handleEvent(dieEvent(viaAction, { viaAction: true }));

  const statusEv = db.get(
    "SELECT * FROM events WHERE server_id = ? AND type = 'crashed' ORDER BY id DESC LIMIT 1",
    viaStatus
  );
  const actionEv = db.get(
    "SELECT * FROM events WHERE server_id = ? AND type = 'crashed' ORDER BY id DESC LIMIT 1",
    viaAction
  );
  assert.equal(JSON.parse(statusEv.details_json).armedRestart, true);
  assert.equal(JSON.parse(actionEv.details_json).armedRestart, true);
  t.mock.timers.reset(); // drop the two armed restarts unfired
});

test('a clean exit the panel never asked for is a stop, not a crash, and is never auto-restarted', async () => {
  const id = seedServer('srv_wcln', true);
  started = 0;
  await watcher.handleEvent(dieEvent(id, { exitCode: '0' }));
  assert.equal(db.get('SELECT status FROM servers WHERE id = ?', id).status, 'stopped');
  assert.ok(
    db.get("SELECT 1 AS x FROM events WHERE server_id = ? AND type = 'stopped'", id),
    'a stopped event was recorded'
  );
  assert.equal(db.get("SELECT COUNT(*) AS n FROM events WHERE server_id = ? AND type = 'crashed'", id).n, 0);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(started, 0, 'an in-game /stop or console stop must not be fought by the watcher');
});

test('a non-zero exit inside a stop/restart window is still recorded as a crash (unarmed)', async () => {
  const id = seedServer('srv_wwin', true);
  const { recordEvent } = require('../src/events');
  recordEvent({ serverId: id, type: 'restart-requested', summary: 'Restart requested.' });
  started = 0;
  await watcher.handleEvent(dieEvent(id, { exitCode: '1' }));
  assert.equal(db.get('SELECT status FROM servers WHERE id = ?', id).status, 'crashed');
  const crash = db.get("SELECT details_json FROM events WHERE server_id = ? AND type = 'crashed'", id);
  assert.ok(crash, 'the crash is visible in history even though a restart was in progress');
  assert.equal(JSON.parse(crash.details_json).armedRestart, false);
  assert.equal(JSON.parse(crash.details_json).duringStopWindow, true);
});

test('a crash restart that finds the server busy retries instead of leaving it down', async (t) => {
  inspectResult = { exists: true, status: 'crashed' }; // the watcher reads this file's inspectStatus stub
  let calls = 0;
  t.mock.method(serversService, 'startServer', async () => {
    calls++;
    if (calls < 3) {
      throw Object.assign(new Error('Cannot start: a port change operation is already in progress for this server'), {
        status: 409,
        code: 'BUSY',
      });
    }
  });
  seedServer('srv_busy1', 1);
  const started = await watcher.restartAfterCrash('srv_busy1', 1, { retryMs: 1, maxWaitMs: NO_GIVE_UP_MS });
  assert.equal(started, true);
  assert.equal(calls, 3);
});

test('a crash restart stops retrying once someone else started the server', async (t) => {
  inspectResult = { exists: true, status: 'crashed' };
  const spy = t.mock.method(serversService, 'startServer', async () => {
    inspectResult = { exists: true, status: 'running' }; // a person started it while we waited
    throw Object.assign(new Error('Cannot start: a backup operation is already in progress for this server'), {
      status: 409,
      code: 'BUSY',
    });
  });
  seedServer('srv_busy2', 1);
  assert.equal(await watcher.restartAfterCrash('srv_busy2', 1, { retryMs: 1, maxWaitMs: NO_GIVE_UP_MS }), false);
  assert.equal(spy.mock.callCount(), 1);
});

test('a crash restart waiting on a busy server stops if auto-restart is turned off meanwhile', async (t) => {
  inspectResult = { exists: true, status: 'crashed' };
  seedServer('srv_busy3', 1);
  const spy = t.mock.method(serversService, 'startServer', async () => {
    db.run("UPDATE servers SET auto_restart = 0 WHERE id = 'srv_busy3'"); // someone turns it off while we wait
    throw Object.assign(new Error('Cannot start: a backup operation is already in progress for this server'), {
      status: 409,
      code: 'BUSY',
    });
  });
  assert.equal(await watcher.restartAfterCrash('srv_busy3', 1, { retryMs: 1, maxWaitMs: NO_GIVE_UP_MS }), false);
  assert.equal(spy.mock.callCount(), 1);
});

test('a crash restart waiting on a busy server stops if someone stops the server meanwhile', async (t) => {
  inspectResult = { exists: true, status: 'crashed' }; // a stopped crashed container still reads as crashed
  seedServer('srv_busy4', 1);
  const spy = t.mock.method(serversService, 'startServer', async () => {
    recordEvent({ serverId: 'srv_busy4', type: 'stop-requested', summary: 'Graceful stop requested.' });
    throw Object.assign(new Error('Cannot start: a backup operation is already in progress for this server'), {
      status: 409,
      code: 'BUSY',
    });
  });
  assert.equal(await watcher.restartAfterCrash('srv_busy4', 1, { retryMs: 1, maxWaitMs: NO_GIVE_UP_MS }), false);
  assert.equal(spy.mock.callCount(), 1);
});

test('a crash restart for a server deleted meanwhile does nothing', async (t) => {
  inspectResult = { exists: true, status: 'crashed' };
  const spy = t.mock.method(serversService, 'startServer', async () => {});
  assert.equal(await watcher.restartAfterCrash('srv_gone', 1, { retryMs: 1, maxWaitMs: NO_GIVE_UP_MS }), false);
  assert.equal(spy.mock.callCount(), 0);
});

test('a Stop pressed during the crash-restart delay is respected', async (t) => {
  inspectResult = { exists: true, status: 'crashed' }; // a stopped crashed container still reads as crashed
  seedServer('srv_delay', 1);
  const armedAt = Date.now() - 5000; // armed 5 s ago
  // A Stop 2 s ago: after the restart was armed, before its timer fired. (History has
  // one-second timestamps, so it is written with that time directly.)
  db.run(
    "INSERT INTO events (server_id, actor, type, summary, created_at) VALUES ('srv_delay', 'admin', 'stop-requested', 'Graceful stop requested.', datetime('now', '-2 seconds'))"
  );
  const spy = t.mock.method(serversService, 'startServer', async () => {});
  assert.equal(
    await watcher.restartAfterCrash('srv_delay', 1, { since: armedAt, retryMs: 1, maxWaitMs: NO_GIVE_UP_MS }),
    false
  );
  assert.equal(spy.mock.callCount(), 0);
});

test('a crash restart that gives up after waiting says so in history', async (t) => {
  inspectResult = { exists: true, status: 'crashed' };
  seedServer('srv_giveup', 1);
  t.mock.method(serversService, 'startServer', async () => {
    throw Object.assign(new Error('Cannot start: a restore operation is already in progress for this server'), {
      status: 409,
      code: 'BUSY',
    });
  });
  await assert.rejects(watcher.restartAfterCrash('srv_giveup', 1, { retryMs: 5, maxWaitMs: 30 }));
  const ev = db.get("SELECT summary FROM events WHERE server_id = 'srv_giveup' AND type = 'auto-restart-gave-up'");
  assert.equal(
    ev.summary,
    'Gave up restarting the server after its crash because another action kept it busy for too long. Start it from the panel.'
  );
});

const statusOf = (id) => db.get('SELECT status FROM servers WHERE id = ?', id).status;
const crashesOf = (id) => db.get("SELECT COUNT(*) AS n FROM events WHERE server_id = ? AND type = 'crashed'", id).n;

test('a kill that ends a requested stop is a stop, even minutes later', async () => {
  const id = seedServer('srv_watch_slowstop', 1);
  recordEvent({ serverId: id, type: 'stop-requested', summary: 'x.' });
  db.run("UPDATE events SET created_at = datetime('now', '-6 minutes') WHERE server_id = ?", id);
  await watcher.handleEvent(dieEvent(id, { exitCode: '137' }));
  assert.equal(statusOf(id), 'stopped');
  assert.equal(crashesOf(id), 0);
});

test('a stop request does not excuse a crash after the server was started again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const id = seedServer('srv_watch_rerun', 1);
  recordEvent({ serverId: id, type: 'restart-requested', summary: 'x.' });
  recordEvent({ serverId: id, type: 'stop-requested', summary: 'x.' });
  recordEvent({ serverId: id, type: 'started', summary: 'x.' });

  await watcher.handleEvent(dieEvent(id, { exitCode: '137' })); // out of memory, two minutes in
  assert.equal(statusOf(id), 'crashed');
  await watcher.handleEvent(dieEvent(id, { exitCode: '1' }));
  const last = db.get("SELECT details_json FROM events WHERE server_id = ? AND type = 'crashed' ORDER BY id DESC", id);
  assert.equal(JSON.parse(last.details_json).armedRestart, true, 'and it is restarted');
});

test("the old container's exit after a rebuild doesn't touch the new one", async () => {
  const id = seedServer('srv_watch_rebuilt', 1);
  db.run("UPDATE servers SET container_id = 'new', status = 'starting' WHERE id = ?", id);
  recordEvent({ serverId: id, type: 'stop-requested', summary: 'x.' });
  recordEvent({ serverId: id, type: 'started', summary: 'x.' });
  const late = dieEvent(id, { exitCode: '137' });
  await watcher.handleEvent({ ...late, Actor: { ...late.Actor, ID: 'old' } });
  assert.equal(statusOf(id), 'starting');
  assert.equal(crashesOf(id), 0);
});

test('events about a deleted server change nothing', async () => {
  const id = seedServer('srv_watch_deleted', 1);
  db.run("UPDATE servers SET deleted_at = datetime('now'), status = 'stopped' WHERE id = ?", id);
  await watcher.handleEvent(dieEvent(id, { exitCode: '1' }));
  assert.equal(statusOf(id), 'stopped');
  assert.equal(crashesOf(id), 0);
});
