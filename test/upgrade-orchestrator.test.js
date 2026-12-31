'use strict';

// The pack upgrade / rollback orchestrator, with every collaborator stubbed:
// step ordering, the guards that fire BEFORE any destructive work, failure
// handling (502 + rollback offer), auto-upgrade rollback, and waitForHealthy.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/db/migrate').migrate();
const db = require('../src/db');

// Patch destructured collaborators BEFORE upgrade.js loads.
const containers = require('../src/docker/containers');
const logsMod = require('../src/docker/logs');
let inspectQueue = [];
let logText = '';
containers.inspectStatus = async () => {
  const next = inspectQueue.length > 1 ? inspectQueue.shift() : inspectQueue[0];
  if (next instanceof Error) throw next;
  if (typeof next === 'function') return next();
  return next;
};
let fetchLogsImpl = async () => logText;
logsMod.fetchLogs = (...a) => fetchLogsImpl(...a);

const serversService = require('../src/services/servers');
const packsService = require('../src/services/packs');
const backupsService = require('../src/services/backups');
const { upgradePack, rollbackPack, upgradeStatus, runAutoUpgrades } = require('../src/updates/upgrade');

const calls = [];
let resolved;
let failOn = null;

function stub(obj, name, fn) {
  obj[name] = async (...args) => {
    calls.push(name);
    if (failOn === name) throw new Error(`${name} failed`);
    return fn(...args);
  };
}
stub(packsService, 'resolvePack', async () => resolved);
stub(packsService, 'applyPack', async () => ({ previous: { pinned_version_id: '100' } }));
stub(packsService, 'afterPackOperation', async () => {});
stub(backupsService, 'createBackup', async () => ({ id: 'bk_1' }));
stub(backupsService, 'restoreBackup', async () => {});
stub(serversService, 'stopServer', async () => {});
stub(serversService, 'recreateServer', async () => {});
stub(serversService, 'startServer', async () => {});

// Make the 5s poll interval instant.
const realSetTimeout = globalThis.setTimeout;
test.before(() => {
  globalThis.setTimeout = (fn) => realSetTimeout(fn, 0);
});
test.after(() => {
  globalThis.setTimeout = realSetTimeout;
});

let port = 27100;
function seed(id, { policy = 'manual', status = 'stopped', mc = '1.20.1', pinned = '100', prev = null } = {}) {
  port += 2;
  db.run(
    `INSERT INTO servers (id, display_name, type, mc_version, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status, update_policy, env_json)
     VALUES (?, ?, 'AUTO_CURSEFORGE', ?, ?, ?, 'x', 1024, 1536, ?, ?, '{}')`,
    id,
    id,
    mc,
    port,
    port + 1,
    status,
    policy
  );
  db.run(
    `INSERT INTO server_packs (server_id, platform, project_ref, project_name, pinned_version_id, pinned_version_name, previous_version_id, previous_version_name)
     VALUES (?, 'curseforge', 'atm10', 'All the Mods 10', ?, ?, ?, ?)`,
    id,
    pinned,
    `v${pinned}`,
    prev,
    prev && `v${prev}`
  );
}

// What the pack's site lists, newest first.
const LISTED = ['700', '600', '500', '400', '300', '250', '200', '100', '90'].map((id) => ({ id }));

function reset(opts = {}) {
  calls.length = 0;
  failOn = null;
  logText = 'Done (1.2s)!';
  inspectQueue = [{ exists: true, status: 'running', health: 'healthy' }];
  resolved = { versionId: '200', versionName: 'v200', mcVersion: '1.20.1', allVersions: LISTED, ...opts };
}

function events(serverId, type) {
  return db.all('SELECT * FROM events WHERE server_id = ? AND type = ?', serverId, type);
}

test('a happy-path upgrade runs every step in order and records the event', async () => {
  reset();
  seed('srv_up_ok', { status: 'running' });
  const steps = [];
  const out = await upgradePack('srv_up_ok', { onStep: (s) => steps.push(s), actor: 'tester' });
  assert.deepEqual(out, { ok: true, from: 'v100', to: 'v200', backupId: 'bk_1' });
  assert.deepEqual(steps, ['resolving', 'backing-up', 'stopping', 'applying', 'recreating', 'monitoring', 'overlay']);
  assert.deepEqual(calls, [
    'resolvePack',
    'createBackup',
    'stopServer',
    'applyPack',
    'recreateServer',
    'startServer',
    'afterPackOperation',
  ]);
  assert.equal(events('srv_up_ok', 'update-applied').length, 1);
  assert.equal(upgradeStatus('srv_up_ok'), null, 'the in-flight marker is cleared');
});

test('a stopped server is not stopped again, and skipBackup skips the backup', async () => {
  reset();
  seed('srv_up_stopped');
  await upgradePack('srv_up_stopped', { skipBackup: true });
  assert.ok(!calls.includes('stopServer'));
  assert.ok(!calls.includes('createBackup'));
});

test('a stalled server still counts as running and is stopped before files change', async () => {
  reset();
  seed('srv_up_stalled', { status: 'stalled' });
  await upgradePack('srv_up_stalled');
  assert.ok(calls.indexOf('stopServer') < calls.indexOf('applyPack'));
});

test('the task handle mirrors step labels', async () => {
  reset();
  seed('srv_up_task');
  const labels = [];
  await upgradePack('srv_up_task', { task: { step: (l) => labels.push(l) } });
  assert.equal(labels[0], 'Resolving target version…');
  assert.ok(labels.includes('Restoring custom mod overlay…'));
});

test('guards fire before any destructive work: unknown server, no pack, already current', async () => {
  reset();
  await assert.rejects(
    () => upgradePack('srv_nope'),
    (e) => e.status === 404
  );
  seed('srv_up_nopack');
  db.run('DELETE FROM server_packs WHERE server_id = ?', 'srv_up_nopack');
  await assert.rejects(
    () => upgradePack('srv_up_nopack'),
    (e) => e.status === 400
  );
  seed('srv_up_same', { pinned: '200' });
  await assert.rejects(
    () => upgradePack('srv_up_same'),
    (e) => e.status === 400 && /Already on/.test(e.message)
  );
  assert.ok(!calls.includes('createBackup') && !calls.includes('stopServer'));
});

test('crossing Minecraft versions needs explicit confirmation, before any backup', async () => {
  reset({ mcVersion: '1.21.1' });
  seed('srv_up_mc', { mc: '1.20.1' });
  await assert.rejects(
    () => upgradePack('srv_up_mc'),
    (e) => e.status === 409 && e.requiresVersionConfirm && e.fromMcVersion === '1.20.1' && e.toMcVersion === '1.21.1'
  );
  assert.ok(!calls.includes('createBackup'));
  assert.equal(upgradeStatus('srv_up_mc'), null, 'the marker is cleared after a refusal');
  // Confirming lets it through.
  const out = await upgradePack('srv_up_mc', { allowVersionChange: true });
  assert.equal(out.ok, true);
});

test('LATEST / SNAPSHOT servers do not trip the version gate', async () => {
  reset({ mcVersion: '1.21.1' });
  seed('srv_up_latest', { mc: 'LATEST' });
  assert.equal((await upgradePack('srv_up_latest')).ok, true);
});

test('a second upgrade or a rollback while one is running is refused (409)', async () => {
  reset();
  seed('srv_up_busy', { prev: '90' });
  let release;
  packsService.resolvePack = async () => {
    await new Promise((r) => (release = r));
    return resolved;
  };
  const first = upgradePack('srv_up_busy');
  await new Promise((r) => setImmediate(r));
  assert.equal(upgradeStatus('srv_up_busy').step, 'resolving');
  await assert.rejects(
    () => upgradePack('srv_up_busy'),
    (e) => e.status === 409
  );
  await assert.rejects(
    () => rollbackPack('srv_up_busy'),
    (e) => e.status === 409
  );
  release();
  await first;
  stub(packsService, 'resolvePack', async () => resolved);
});

test('an unhealthy boot throws 502 with a rollback offer and records update-failed', async () => {
  reset();
  seed('srv_up_bad');
  inspectQueue = [{ exists: true, status: 'crashed' }];
  logText = 'java.lang.OutOfMemoryError';
  await assert.rejects(
    () => upgradePack('srv_up_bad'),
    (e) => e.status === 502 && e.rollbackAvailable === true && e.backupId === 'bk_1'
  );
  const [ev] = events('srv_up_bad', 'update-failed');
  assert.ok(ev, 'update-failed recorded');
  assert.ok(!calls.includes('afterPackOperation'), 'the overlay is not restored on a failed boot');
  assert.equal(upgradeStatus('srv_up_bad'), null);
});

test('with the backup skipped, a failed boot offers no rollback', async () => {
  reset();
  seed('srv_up_bad2');
  inspectQueue = [{ exists: false }];
  await assert.rejects(
    () => upgradePack('srv_up_bad2', { skipBackup: true }),
    (e) => e.status === 502 && e.rollbackAvailable === false
  );
});

test('a step failure propagates and still clears the in-flight marker', async () => {
  reset();
  seed('srv_up_boom');
  failOn = 'applyPack';
  await assert.rejects(() => upgradePack('srv_up_boom'), /applyPack failed/);
  assert.equal(upgradeStatus('srv_up_boom'), null);
});

test('waitForHealthy: no healthcheck needs a stable run AND a "Done (" log line', async () => {
  reset();
  seed('srv_up_nohc');
  inspectQueue = [{ exists: true, status: 'running', health: null }];
  logText = 'Loading...';
  // Never prints Done, so make it print Done only after a few polls.
  let polls = 0;
  fetchLogsImpl = async () => (++polls > 3 ? 'Done (9s)!' : 'Loading...');
  const out = await upgradePack('srv_up_nohc', { skipBackup: true });
  assert.equal(out.ok, true);
  assert.ok(polls > 3);
  fetchLogsImpl = async () => logText;
});

test('waitForHealthy: a still-"starting" healthcheck is accepted once the log says Done', async () => {
  reset();
  seed('srv_up_starting');
  inspectQueue = [{ exists: true, status: 'starting', health: 'starting' }];
  logText = '[Server thread/INFO]: Done (41s)! For help, type "help"';
  assert.equal((await upgradePack('srv_up_starting', { skipBackup: true })).ok, true);
});

test('waitForHealthy: an inspect error is treated as unhealthy', async () => {
  reset();
  seed('srv_up_inspecterr');
  inspectQueue = [new Error('docker down')];
  await assert.rejects(
    () => upgradePack('srv_up_inspecterr', { skipBackup: true }),
    (e) => e.status === 502
  );
});

test('rollback needs a recorded previous version', async () => {
  reset();
  seed('srv_rb_none');
  await assert.rejects(
    () => rollbackPack('srv_rb_none'),
    (e) => e.status === 400
  );
});

test('rollback stops, restores the backup, re-pins the previous version, and restarts', async () => {
  reset();
  seed('srv_rb_ok', { pinned: '200', prev: '100' });
  const out = await rollbackPack('srv_rb_ok', { backupId: 'bk_9' });
  assert.deepEqual(out, { ok: true, version: 'v100' });
  assert.deepEqual(calls, ['stopServer', 'restoreBackup', 'resolvePack', 'applyPack', 'recreateServer', 'startServer']);
  const [ev] = events('srv_rb_ok', 'update-rolled-back');
  assert.match(ev.summary, /backup restored/);
  assert.equal(upgradeStatus('srv_rb_ok'), null);
});

test('rollback tolerates a failing stop and works without a backup', async () => {
  reset();
  seed('srv_rb_nobk', { pinned: '200', prev: '100' });
  const realStop = serversService.stopServer;
  serversService.stopServer = async () => {
    throw new Error('already stopped');
  };
  const out = await rollbackPack('srv_rb_nobk');
  serversService.stopServer = realStop;
  assert.equal(out.ok, true);
  assert.ok(!calls.includes('restoreBackup'));
});

function seedCheck(id, latest, ignored = null) {
  db.run(
    `INSERT INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name, ignored_version, checked_at)
     VALUES ('pack', ?, 'v100', ?, ?, ?, datetime('now'))`,
    id,
    latest,
    `v${latest}`,
    ignored
  );
}

test('auto-upgrade applies a pending update and counts it', async () => {
  reset();
  seed('srv_au_ok', { policy: 'auto' });
  seedCheck('srv_au_ok', '200');
  const r = await runAutoUpgrades();
  assert.equal(r.applied >= 1, true);
  assert.equal(events('srv_au_ok', 'update-applied').length, 1);
});

test('auto-upgrade respects "ignore this update"', async () => {
  reset();
  seed('srv_au_ign', { policy: 'auto' });
  seedCheck('srv_au_ign', '250', '250');
  const r = await runAutoUpgrades();
  assert.equal(r.skipped >= 1, true);
  assert.equal(events('srv_au_ign', 'update-applied').length, 0);
});

test('auto-upgrade skips (with an event) a cross-Minecraft-version update', async () => {
  reset({ versionId: '300', versionName: 'v300', mcVersion: '1.21.1' });
  seed('srv_au_mc', { policy: 'auto', mc: '1.20.1' });
  seedCheck('srv_au_mc', '300');
  await runAutoUpgrades();
  assert.equal(events('srv_au_mc', 'auto-update-skipped').length, 1);
  assert.equal(events('srv_au_mc', 'update-applied').length, 0);
});

test('an update that would lose the Bedrock port on TCP stops nothing, and an automatic one says why', async (t) => {
  reset();
  const ports = require('../src/services/ports');
  t.mock.method(ports, 'probe', async (port, protocol) => !(port === 19133 && protocol === 'tcp'));
  seed('srv_au_bed', { policy: 'auto', status: 'running' });
  db.run("UPDATE servers SET port_bedrock = 19133 WHERE id = 'srv_au_bed'");
  inspectQueue = [{ exists: true, status: 'running', health: 'healthy', hostPorts: ['19133/udp'] }];
  await assert.rejects(upgradePack('srv_au_bed', { actor: 'tester' }), { code: 'BEDROCK_PORT_BUSY' });
  await assert.rejects(rollbackPack('srv_au_bed', { actor: 'tester' }));
  assert.deepEqual(calls, []);
  assert.equal(upgradeStatus('srv_au_bed'), null);

  seedCheck('srv_au_bed', '200');
  await runAutoUpgrades();
  const [event] = events('srv_au_bed', 'auto-update-skipped');
  assert.match(event.summary, /skipped\. Bedrock port 19133 has to be open on TCP/);
  assert.equal(events('srv_au_bed', 'update-applied').length, 0);
  db.run("DELETE FROM servers WHERE id = 'srv_au_bed'");
});

test('auto-upgrade rolls back automatically after a failed boot', async () => {
  reset({ versionId: '400', versionName: 'v400' });
  seed('srv_au_rb', { policy: 'auto', prev: '90' });
  seedCheck('srv_au_rb', '400');
  inspectQueue = [{ exists: true, status: 'crashed' }];
  calls.length = 0;
  const r = await runAutoUpgrades();
  assert.equal(r.failed >= 1, true);
  assert.ok(calls.includes('restoreBackup'), 'the pre-update backup was restored');
  assert.equal(events('srv_au_rb', 'update-failed').length, 1);
});

test('a version that was rolled back is not installed by itself again, a newer one is', async () => {
  reset({ versionId: '400', versionName: 'v400' });
  await runAutoUpgrades(); // whatever earlier tests left pending
  seed('srv_au_once', { policy: 'auto', prev: '90' });
  seedCheck('srv_au_once', '400');
  // What applying writes down, here without the pack's files.
  const plain = packsService.applyPack;
  packsService.applyPack = async (id, to) => {
    calls.push('applyPack');
    const previous = packsService.getPack(id);
    db.run(
      `UPDATE server_packs SET pinned_version_id = ?, pinned_version_name = ?, previous_version_id = ?,
         previous_version_name = ? WHERE server_id = ?`,
      to.versionId,
      to.versionName,
      previous.pinned_version_id,
      previous.pinned_version_name,
      id
    );
    return { previous };
  };
  const plainResolve = packsService.resolvePack;
  packsService.resolvePack = async (_platform, _ref, { versionId }) => ({
    ...resolved,
    versionId: String(versionId),
    versionName: `v${versionId}`,
  });
  const pin = () => packsService.getPack('srv_au_once').pinned_version_id;
  try {
    inspectQueue = [{ exists: true, status: 'crashed' }];
    await runAutoUpgrades();
    assert.equal(pin(), '100', 'rolled back');
    assert.match(events('srv_au_once', 'update-rolled-back')[0].summary, /v400 is not installed automatically again\./);

    inspectQueue = [{ exists: true, status: 'running', health: 'healthy' }];
    await runAutoUpgrades();
    assert.equal(pin(), '100', 'the next night leaves it alone');
    assert.equal(events('srv_au_once', 'update-failed').length, 1);

    await upgradePack('srv_au_once', { versionId: '400', actor: 'steve' });
    assert.equal(pin(), '400', 'a person can still take it');
    await rollbackPack('srv_au_once', { actor: 'steve' });
    await runAutoUpgrades();
    assert.equal(pin(), '100', 'nor does it undo what a person rolled back');

    db.run("UPDATE update_checks SET latest_version = '500', latest_name = 'v500' WHERE subject_id = 'srv_au_once'");
    await runAutoUpgrades();
    assert.equal(pin(), '500', 'a newer version gets its chance');
  } finally {
    packsService.applyPack = plain;
    packsService.resolvePack = plainResolve;
  }
});

const { recordEvent } = require('../src/events');
const lifecycle = (serverId, type, actor) => recordEvent({ serverId, actor, type, summary: 'Asked for.' });

test('somebody stops or restarts the server while the change waits for it: no failure, no rollback', async () => {
  for (const [id, type] of [
    ['srv_au_stop', 'stop-requested'],
    ['srv_au_restart', 'restart-requested'],
  ]) {
    reset({ versionId: '600', versionName: 'v600' });
    seed(id, { policy: 'auto', prev: '90' });
    seedCheck(id, '600');
    serversService.startServer = async () => {
      inspectQueue = [
        () => {
          lifecycle(id, type, 'steve');
          return { exists: true, status: 'crashed' }; // how a container looks that Docker had to end
        },
      ];
    };
    db.run("UPDATE servers SET update_policy = 'manual' WHERE id != ?", id);
    const r = await runAutoUpgrades();
    stub(serversService, 'startServer', async () => {});
    assert.deepEqual(r, { applied: 1, skipped: 0, failed: 0 });
    assert.ok(!calls.includes('restoreBackup'));
    assert.equal(events(id, 'update-failed').length, 0);
    assert.match(events(id, 'update-applied')[0].summary, /Somebody stopped or restarted the server before it was up/);
    db.run("UPDATE servers SET update_policy = 'manual' WHERE id = ?", id);
  }
});

test('a server somebody stopped while the pack was being applied is not started', async () => {
  reset();
  seed('srv_up_off');
  const realApply = packsService.applyPack;
  packsService.applyPack = async (...args) => {
    lifecycle('srv_up_off', 'stop-requested', 'steve');
    return realApply(...args);
  };
  try {
    await upgradePack('srv_up_off');
  } finally {
    packsService.applyPack = realApply;
  }
  assert.ok(!calls.includes('startServer'));
});

test('still loading when the time is up: a person is asked, and nothing goes back by itself', async () => {
  reset({ versionId: '700', versionName: 'v700' });
  seed('srv_au_slow', { policy: 'auto', prev: '90' });
  seedCheck('srv_au_slow', '700');
  inspectQueue = [{ exists: true, status: 'starting', health: 'starting' }];
  logText = 'Loading 400 mods';
  const realNow = Date.now;
  let polls = 0;
  Date.now = () => realNow() + polls * 5000;
  const instant = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => {
    polls += 1;
    return realSetTimeout(fn, 0);
  };
  try {
    await runAutoUpgrades();
  } finally {
    Date.now = realNow;
    globalThis.setTimeout = instant;
  }
  assert.ok(!calls.includes('restoreBackup'));
  assert.match(
    events('srv_au_slow', 'update-failed')[0].summary,
    /was not up 20 minutes after .* may still be starting\.$/
  );
  assert.match(events('srv_au_slow', 'auto-update-failed')[0].summary, /nothing was put back/);
  db.run("UPDATE servers SET update_policy = 'manual' WHERE id = 'srv_au_slow'");
});

test('a pack change the panel was restarted in is told about at boot, with what to do', async () => {
  const { resumeInterrupted } = require('../src/updates/resume');
  const { save } = require('../src/updates/runningUpdates');
  const at = async (id, step, { pinned, status }) => {
    reset();
    seed(id, { pinned });
    save(id, 'pack', step, {
      backupId: 'bk_1',
      data: { from: 'v100', to: 'v200', versionId: '200', wasRunning: true },
    });
    inspectQueue = [{ exists: true, status }];
    await resumeInterrupted().done;
    assert.equal(db.get('SELECT COUNT(*) AS n FROM running_updates').n, 0);
    return [...events(id, 'update-failed'), ...events(id, 'update-applied')].map((e) => e.summary);
  };
  assert.deepEqual(await at('srv_rs_a', 'stopping', { pinned: '100', status: 'stopped' }), [
    'The panel was restarted before it could change the pack to v200. The server is still on v100.',
  ]);
  assert.deepEqual(calls, ['startServer'], 'it was running before');
  assert.match(
    (await at('srv_rs_b', 'applying', { pinned: '200', status: 'stopped' }))[0],
    /so the server is off\. Start it to finish the change, or pick another version on the Overview tab\./
  );
  assert.deepEqual(calls, []);
  assert.match(
    (await at('srv_rs_c', 'monitoring', { pinned: '200', status: 'running' }))[0],
    /^Pack version changed: /
  );
});

test('auto-upgrade escalates when the automatic rollback also fails', async () => {
  reset({ versionId: '500', versionName: 'v500' });
  seed('srv_au_rbfail', { policy: 'auto', prev: '90' });
  seedCheck('srv_au_rbfail', '500');
  inspectQueue = [{ exists: true, status: 'crashed' }];
  const realRestore = backupsService.restoreBackup;
  backupsService.restoreBackup = async () => {
    throw new Error('disk full');
  };
  await runAutoUpgrades();
  backupsService.restoreBackup = realRestore;
  assert.equal(events('srv_au_rbfail', 'auto-update-failed').length, 1);
});
