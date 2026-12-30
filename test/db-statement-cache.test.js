'use strict';

// The prepared-statement cache (issue #111) is keyed on the SQL text and lives as
// long as the panel. A query that spelled its list out as `IN (?, ?, …)` was a new
// text, so a new cached statement, for every list length. Lists now travel as one
// JSON parameter, and the cache has a cap for whatever else varies.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = require('./helpers/app');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const events = require('../src/events');
const viewModels = require('../src/web/viewModels');
const mods = require('../src/services/mods');
const stats = require('../src/analytics/stats');
const checker = require('../src/updates/checker');

/** Every SQL text the panel prepared, in order: one entry per cache miss. */
const prepared = [];
let admin;
let operator;

test.before(async () => {
  // Pages ask Docker about their servers; this daemon has no containers.
  const docker = require('../src/docker/connect').getDocker();
  const missing = () => Promise.reject(Object.assign(new Error('no such container'), { statusCode: 404 }));
  test.mock.method(
    docker,
    'getContainer',
    () => new Proxy({}, { get: (_, key) => (key === 'then' ? undefined : missing) })
  );
  test.mock.method(docker, 'listContainers', async () => []);
  const connection = db.open();
  const prepare = connection.prepare.bind(connection);
  test.mock.method(connection, 'prepare', (sql) => {
    prepared.push(sql);
    return prepare(sql);
  });
  await app.start();
  admin = await app.adminCookie();
  const auth = require('../src/services/auth');
  await auth.createUser({ username: 'operator_c', password: 'operatorpass123', role: 'operator' }, { actor: 'test' });
  const login = await app.req('POST', '/login', { body: { username: 'operator_c', password: 'operatorpass123' } });
  operator = login.setCookie.map((c) => c.split(';')[0]).join('; ');
});
test.after(() => app.stop());

const MAIN = 'srv_cache_main';
const uuid = (n) => `3f5f7c2a-8a4e-4a1a-9c1b-${String(n).padStart(12, '0')}`;

/** Grow every list by one: server `n` with a pack, a pending update, a mod, a player, a crash and a backup. */
function grow(n) {
  const id = n === 1 ? MAIN : `srv_cache_${n}`;
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, update_policy)
     VALUES (?, ?, 'FABRIC', ?, ?, 'x', 1024, 1536, 'notify')`,
    id,
    `Server ${n}`,
    30000 + n,
    40000 + n
  );
  db.run(
    `INSERT INTO server_packs (server_id, platform, project_ref, project_name, pinned_version_id, pinned_version_name)
     VALUES (?, 'modrinth', 'p', 'Pack', 'old', 'Old')`,
    id
  );
  db.run(
    `INSERT INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name)
     VALUES ('pack', ?, 'old', 'new', 'New'), ('content', ?, 'old', 'new', 'New')`,
    id,
    `sc_${n}`
  );
  db.run('INSERT INTO storage_index (rel_path, size_bytes, file_count) VALUES (?, ?, 1)', `servers/${id}`, n * 1000);
  for (const lib of [`lib_${n}`, `prev_${n}`]) {
    db.run(
      `INSERT INTO library_files (id, category, name, filename, rel_path, sha256, size_bytes)
       VALUES (?, 'mod', ?, ?, ?, ?, 1)`,
      lib,
      lib,
      `${lib}.jar`,
      `library/${lib}.jar`,
      lib
    );
  }
  for (const file of [dataPath('servers', MAIN, 'mods', `lib_${n}.jar`), dataPath('library', `prev_${n}.jar`)]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'jar');
  }
  db.run(
    `INSERT INTO server_content (id, server_id, library_id, previous_library_id, previous_version, kind, managed_by, name, filename, version)
     VALUES (?, ?, ?, ?, 'older', 'mod', 'overlay', ?, ?, 'old')`,
    `sc_${n}`,
    MAIN,
    `lib_${n}`,
    `prev_${n}`,
    `Mod ${n}`,
    `lib_${n}.jar`
  );
  db.run(
    `INSERT INTO crash_reports (id, server_id, filename, file_mtime, size_bytes) VALUES (?, ?, 'c.txt', '2026-01-01', 1)`,
    `cr_${n}`,
    id
  );
  db.run(
    `INSERT INTO backups (id, server_id, filename, rel_path, reason, size_bytes) VALUES (?, ?, 'b', 'b', 'manual', 10)`,
    `bk_${n}`,
    id
  );
  // One player whose first snapshot is old, one whose snapshots are all recent.
  const snapshot = 'INSERT INTO player_stat_snapshots (server_id, uuid, name, ts, stats_json) VALUES (?, ?, ?, ?, ?)';
  db.run(snapshot, MAIN, uuid(n), `Old${n}`, '2020-01-01T00:00:00.000Z', '{"playtimeTicks":1}');
  db.run(snapshot, MAIN, uuid(n), `Old${n}`, new Date().toISOString(), '{"playtimeTicks":5}');
  db.run(snapshot, MAIN, uuid(1000 + n), `New${n}`, new Date().toISOString(), '{"playtimeTicks":3}');
  const dir = dataPath('servers', MAIN, 'world', 'players', 'stats');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${dir}/${uuid(2000 + n)}.json`, '{"stats":{}}');
  events.recordEvent({ serverId: id, actor: 'test', type: 'started', summary: `Server ${n} started.` });
}

/** Run every query that takes a list, with lists of `n`, and check what comes back. */
async function exercise(n) {
  const servers = db.all('SELECT * FROM servers ORDER BY created_at, id');
  const ids = servers.map((s) => s.id);
  assert.equal(viewModels.sidebarServerVMs().filter((s) => s.disk.used > 0).length, n);
  const ctx = viewModels.buildServerContext(servers);
  for (const id of ids) {
    assert.ok(ctx.disk(id) > 0 && ctx.update(id) === true && ctx.packVM(id), id);
  }
  assert.equal(
    viewModels.eventsVM(ids.map((id) => ({ server_id: id, details: {} }))).filter((e) => e.serverId).length,
    n
  );
  assert.equal(checker.countOutdatedByKind({ serverIds: ids }).all, 2 * n);
  assert.equal(checker.countOutdatedByKind({ serverIds: [] }).all, 0);

  const content = await mods.listContent(MAIN);
  assert.equal(content.length, n);
  for (const item of content) {
    assert.deepEqual([item.updateAvailable, item.sharedWith, item.revertTo], ['New', 1, 'older'], item.file);
  }

  assert.equal((await stats.ingestStats(MAIN)).players, n);
  const board = stats.scoreboard(MAIN, { window: '24h' });
  assert.equal(board.length, 3 * n);
  assert.equal(board.filter((row) => row.value === 4).length, n); // played since the old snapshot
  stats.xrayReport(MAIN);

  for (let i = 0; i < n; i++) {
    db.run("INSERT INTO events (actor, type, summary, created_at) VALUES ('a', 'old', 's', '2020-01-01 00:00:00')");
  }
  assert.equal((await events.pruneEvents(365, { actor: 'test' })).removed, n);

  const op = { cookie: operator };
  for (const page of ['/', '/backups', '/activity', '/updates']) {
    assert.equal((await app.req('GET', page, op)).status, 200, page);
  }
  assert.ok((await app.req('GET', '/api/events/export?format=json', op)).text.includes(`Server ${n} started.`));
  const types = Array.from({ length: n }, (_, i) => ['join', 'death', 'chat'][i % 3]).join(',');
  const timeline = await app.req('GET', `/api/servers/${MAIN}/analytics/timeline?type=${types}`, { cookie: admin });
  assert.equal(timeline.status, 200);
}

test('longer lists reuse the same statements', async () => {
  const seen = new Set();
  const added = [];
  for (let n = 1; n <= 8; n++) {
    grow(n);
    prepared.length = 0;
    await exercise(n);
    // The first rounds meet each query for the first time; after that only a
    // query whose text follows its list length is new.
    for (const sql of prepared) if (n > 2 && !seen.has(sql)) added.push(sql.replace(/\s+/g, ' ').trim());
    for (const sql of prepared) seen.add(sql);
  }
  assert.deepEqual(added, [], `${added.length} more statements were cached for 6 more list lengths`);
});

test('the cache has a cap: it drops the least recently used statement and prepares it again when needed', () => {
  const sql = (i) => `SELECT ${i} AS n`;
  db.get(sql('0.5'));
  for (let i = 0; i < 3000; i++) {
    assert.equal(db.get(sql(i)).n, i);
    db.get(sql('0.5')); // in constant use
  }
  prepared.length = 0;
  assert.equal(db.get(sql('0.5')).n, 0.5);
  assert.equal(db.get(sql(2999)).n, 2999);
  assert.deepEqual(prepared, [], 'a statement in use was dropped');
  assert.equal(db.get(sql(0)).n, 0);
  assert.deepEqual(prepared, [sql(0)], 'the oldest of 3000 statements was still cached');
});
