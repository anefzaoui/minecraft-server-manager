'use strict';

// A server's Crashes tab: the newest report opened up and the rest in a table,
// reports whose file is gone, reading and deleting (one, several, old, all), and
// the badges, the Health page and the dashboard agreeing after each action.

const h = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../src/db');
const crashes = require('../src/crashes');
const permissions = require('../src/services/permissions');
const { guardOp } = require('../src/services/opLock');
const { dataPath } = require('../src/storage/pathGuard');

const A = 'srv_a';
const B = 'srv_b';
const HOUR = 3600e3;
let admin;
let operator;
let viewer;

async function signIn(role) {
  const credentials = { username: `${role}_c`, password: `${role}pass12345` };
  assert.equal((await h.req('POST', '/api/users', { cookie: admin, body: { ...credentials, role } })).status, 201);
  const login = await h.req('POST', '/login', { body: credentials });
  return login.setCookie.map((c) => c.split(';')[0]).join('; ');
}

test.before(async () => {
  await h.start();
  admin = await h.adminCookie();
  h.seedServer(A);
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb)
     VALUES (?, 'Other Server', 'PAPER', 25598, 26598, 'x', 1024, 1536)`,
    B
  );
  operator = await signIn('operator');
  viewer = await signIn('viewer');
});

test.after(async () => {
  await h.stop();
});

test.beforeEach(() => {
  db.run('DELETE FROM alert_dismissals');
  db.run('DELETE FROM crash_reports');
  db.run('DELETE FROM events');
  db.run('DELETE FROM user_server_permissions');
  for (const id of [A, B]) {
    fs.rmSync(dataPath('servers', id), { recursive: true, force: true });
    fs.mkdirSync(dataPath('servers', id, 'crash-reports'), { recursive: true });
  }
});

const fileOf = (serverId, name) => path.join(dataPath('servers', serverId), 'crash-reports', name);

/** A report written `ago` ms ago, with its file, and the crash event of the same moment. */
function seedCrash(
  id,
  ago,
  { serverId = A, file = true, viewed = 0, event = true, cause = `java.lang.Boom: ${id}` } = {}
) {
  const at = new Date(Date.now() - ago);
  const name = `crash-${id}.txt`;
  if (file) fs.writeFileSync(fileOf(serverId, name), `Description: ${id}\n\n${cause}\n\tat a.b.C.d(C.java:1)\n`);
  db.run(
    `INSERT INTO crash_reports (id, server_id, filename, file_mtime, size_bytes, summary, exception, suspected_json, viewed)
     VALUES (?, ?, ?, ?, 50, ?, ?, '["create"]', ?)`,
    id,
    serverId,
    name,
    at.toISOString(),
    cause,
    cause,
    viewed
  );
  if (event) {
    db.run(
      `INSERT INTO events (server_id, actor, type, summary, created_at) VALUES (?, 'system', 'crashed', 'Server crashed.', ?)`,
      serverId,
      at.toISOString().slice(0, 19).replace('T', ' ')
    );
  }
  return { id, name, at: at.toISOString() };
}

const page = async (url, cookie = admin) => {
  const r = await h.req('GET', url, { cookie, headers: { Accept: 'text/html' } });
  assert.equal(r.status, 200, url);
  return r.text;
};
const tab = (cookie, query = '') => page(`/servers/${A}/crashes${query}`, cookie);
const api = (method, url, { cookie = admin, body, server = A } = {}) =>
  h.req(method, `/api/servers/${server}/crashes${url}`, { cookie, body });
const ids = () =>
  db
    .all('SELECT id FROM crash_reports ORDER BY id')
    .map((r) => r.id)
    .join(' ');
const crashEvents = () =>
  db.all("SELECT summary FROM events WHERE type = 'crash-report-deleted'").map((e) => e.summary);

/** The number each place shows for this server and this person (0 when it shows no badge). */
async function numbers(cookie = admin) {
  const crashesTab = await tab(cookie);
  const dashboard = await page('/', cookie);
  const health = await page('/health', cookie);
  const n = (html, re) => Number((html.match(re) || [0, 0])[1]);
  return {
    header: n(crashesTab, /data-many="unread crashes">(\d+)/),
    nav: n(crashesTab, /data-crash-badge>(\d+)</),
    page: n(crashesTab, /data-crash-unread>(\d+)</),
    card: n(dashboard, /title="Unread crash reports\.">(\d+)/),
    sidebar: n(dashboard, /data-health-badge[^>]*>(\d+)/),
    dashboard: n(dashboard, /Health · 24h[\s\S]*?tabular-nums[^>]*>(\d+)</),
    health: (health.match(/data-alert-id=/g) || []).length,
  };
}
const same = (n) => ({ header: n, nav: n, page: n, card: n, sidebar: n, dashboard: n, health: n });

test('the newest report is opened up, the others are rows, and History has neither', async () => {
  seedCrash('cr_new', 1 * HOUR);
  seedCrash('cr_mid', 2 * HOUR);
  seedCrash('cr_old', 3 * HOUR, { viewed: 1 });
  const html = await tab(admin);
  assert.match(html, /Latest Crash Report/);
  assert.match(html, /data-crash-focus data-crash-id="cr_new"/);
  assert.deepEqual(
    [...html.matchAll(/<tr data-crash-row data-crash-id="(\w+)"/g)].map((m) => m[1]),
    ['cr_mid', 'cr_old']
  );
  // A tick restored by position could sit on another report after a new crash.
  for (const box of html.match(/<input[^>]*data-crash-pick[^>]*>/g)) assert.match(box, /autocomplete="off"/);
  assert.doesNotMatch(await page(`/servers/${A}/history`), /data-crash-row|crash-cr_new\.txt/);
});

test('the live page keeps its numbers and links the newest report, without listing them all', async () => {
  for (const id of ['cr_1', 'cr_2'])
    fs.writeFileSync(fileOf(A, `crash-${id}.txt`), `Description: ${id}\n\njava.lang.Boom: x\n`);
  await crashes.scanServer(A);
  seedCrash('cr_event', HOUR);
  const html = await page(`/servers/${A}/metrics`);
  assert.match(html, /Crashes Logged<\/dt><dd class="font-medium">1/);
  assert.match(html, /\/crashes\?report=cr_/);
  assert.match(html, /3 unread crash reports\./);
  assert.doesNotMatch(html, /New crash report:/);
  assert.match(html, /Server crashed\./);
});

test('a link opens the report it names, and says so when that one was deleted', async () => {
  seedCrash('cr_new', 1 * HOUR);
  seedCrash('cr_old', 3 * HOUR);
  seedCrash('cr_else', 1 * HOUR, { serverId: B });
  assert.match(await page('/health'), new RegExp(`/servers/${A}/crashes\\?report=cr_old`));
  const opened = await tab(admin, '?report=cr_old');
  assert.match(opened, /data-crash-focus data-crash-id="cr_old"/);
  assert.match(opened, /Show the Latest/);
  for (const gone of ['cr_nope', 'cr_else']) {
    const html = await tab(admin, `?report=${gone}`);
    assert.match(html, /That crash report was deleted\./);
    assert.match(html, /data-crash-focus data-crash-id="cr_new"/);
    assert.doesNotMatch(html, /cr_else/);
  }
});

test('a report whose file is gone is explained, never a 500, and can be cleared', async () => {
  seedCrash('cr_new', 1 * HOUR, { file: false });
  seedCrash('cr_old', 2 * HOUR, { file: false });
  const html = await tab(admin);
  assert.equal((html.match(/>File Gone</g) || []).length, 2);
  assert.doesNotMatch(html, /data-crash-action="(view|copy|download|share|insights)"/);
  assert.doesNotMatch(html, /export\.zip/);
  for (const [method, url] of [
    ['GET', '/cr_new/text'],
    ['POST', '/cr_new/share'],
    ['POST', '/cr_new/insights'],
  ]) {
    const r = await api(method, url);
    assert.equal(r.status, 404, url);
    assert.match(r.json.error, /no longer in the server folder/);
  }
  assert.equal((await api('GET', '/export.zip')).status, 404);
  const r = await api('DELETE', '/cr_new');
  assert.equal(r.status, 200);
  assert.equal(r.json.freedBytes, 0);
  assert.equal(ids(), 'cr_old');
  assert.deepEqual(crashEvents(), ['Cleared crash report crash-cr_new.txt, whose file was already gone.']);
});

test('every place shows the same number after reading one, reading all, and deleting', async () => {
  for (const [i, id] of ['cr_1', 'cr_2', 'cr_3', 'cr_4'].entries()) seedCrash(id, (i + 1) * HOUR);
  assert.deepEqual(await numbers(), same(4));

  let r = await api('POST', '/cr_2/viewed');
  assert.deepEqual([r.json.unread, r.json.alerts], [3, 3]);
  assert.deepEqual(await numbers(), same(3));

  await api('GET', '/cr_3/text'); // opening a report is reading it
  assert.deepEqual(await numbers(), same(2));

  r = await api('DELETE', '/cr_1');
  assert.deepEqual([r.json.unread, r.json.alerts], [1, 1]);
  assert.deepEqual(await numbers(), same(1));

  const through = db.get('SELECT MAX(file_mtime) AS t FROM crash_reports').t;
  r = await api('POST', '/viewed', { body: { through } });
  assert.deepEqual([r.json.marked, r.json.unread, r.json.alerts], [1, 0, 0]);
  assert.deepEqual(await numbers(), same(0));
});

test("reading a report clears it for everyone, but only the reader's own health alert", async () => {
  const { at } = seedCrash('cr_1', 1 * HOUR);
  await api('POST', '/cr_1/viewed');
  const theirs = await numbers(operator);
  assert.equal(theirs.header, 0);
  assert.equal(theirs.health, 1);
  assert.doesNotMatch(await page('/health', operator), /badge-danger">Unread/);
  // Mark All Read settles their alert too, although the report was read already.
  const r = await api('POST', '/viewed', { cookie: operator, body: { through: at } });
  assert.deepEqual([r.json.marked, r.json.alerts], [0, 0]);
});

test('a crash that came in after the page was opened is neither marked nor deleted with "all"', async () => {
  const shown = seedCrash('cr_shown', 2 * HOUR);
  seedCrash('cr_later', 1 * HOUR);
  await api('POST', '/viewed', { body: { through: shown.at } });
  assert.equal(crashes.unreadCount(A), 1);
  assert.equal((await api('POST', '/delete', { body: { through: shown.at } })).json.deleted, 1);
  assert.equal(ids(), 'cr_later');
});

test("deleting several removes their files, leaves another server's alone, and is one line of history", async () => {
  for (const id of ['cr_1', 'cr_2', 'cr_3']) seedCrash(id, HOUR);
  const other = seedCrash('cr_b', HOUR, { serverId: B });
  const r = await api('POST', '/delete', { body: { ids: ['cr_1', 'cr_3', 'cr_b', 'cr_unknown'] } });
  assert.equal(r.status, 200);
  assert.deepEqual([r.json.deleted, r.json.failed, r.json.freedBytes], [2, 0, 100]);
  assert.equal(ids(), 'cr_2 cr_b');
  assert.deepEqual(fs.readdirSync(fileOf(A, '')), ['crash-cr_2.txt']);
  assert.ok(fs.existsSync(fileOf(B, other.name)));
  assert.deepEqual(crashEvents(), ['Deleted 2 crash reports.']);
  for (const body of [{}, { ids: [] }, { ids: ['../x'] }, { through: 'yesterday' }]) {
    assert.equal((await api('POST', '/delete', { body })).status, 400);
  }
});

test('old reports are deleted by age, and the page says how many each choice covers', async () => {
  seedCrash('cr_new', HOUR);
  seedCrash('cr_10d', 240 * HOUR);
  seedCrash('cr_40d', 960 * HOUR);
  const html = await tab(admin);
  assert.match(html, /Older Than 7 Days \(2\)/);
  assert.match(html, /Older Than 30 Days \(1\)/);
  assert.doesNotMatch(html, /Older Than 90 Days/);
  assert.equal((await api('DELETE', '?olderThanDays=7')).json.deleted, 2);
  assert.equal(ids(), 'cr_new');
});

test('a file that cannot be deleted keeps its report, instead of coming back as a new crash', async () => {
  seedCrash('cr_stuck', HOUR, { file: false });
  seedCrash('cr_fine', 2 * HOUR);
  fs.mkdirSync(fileOf(A, 'crash-cr_stuck.txt')); // unlink refuses a directory on every system
  const alone = await api('DELETE', '/cr_stuck');
  assert.equal(alone.status, 409);
  assert.match(alone.json.error, /could not delete that crash report/);
  assert.equal((await numbers()).health, 2, 'nothing was dealt with, so the alert stays');
  const both = await api('POST', '/delete', { body: { ids: ['cr_stuck', 'cr_fine'] } });
  assert.deepEqual([both.status, both.json.deleted, both.json.failed], [200, 1, 1]);
  assert.equal(ids(), 'cr_stuck');
  assert.equal((await numbers()).health, 1);
});

test('deleting waits its turn while a backup or a restore holds the server', async () => {
  seedCrash('cr_1', HOUR);
  let finish;
  const backup = guardOp('backup', () => new Promise((resolve) => (finish = resolve)))(A);
  const r = await api('DELETE', '/cr_1');
  finish();
  await backup;
  assert.equal(r.status, 409);
  assert.ok(fs.existsSync(fileOf(A, 'crash-cr_1.txt')));
  assert.equal((await api('DELETE', '/cr_1')).status, 200);
});

test("in a crash loop, an alert whose report was deleted doesn't point at the next crash's report", async () => {
  seedCrash('cr_first', 60e3);
  seedCrash('cr_second', 30e3);
  await api('DELETE', '/cr_first', { cookie: operator });
  const html = await page('/health');
  assert.equal((html.match(/data-alert-id=/g) || []).length, 2);
  assert.equal((html.match(/report=cr_second/g) || []).length, 1);
});

test('a server that crashed without a report says so, and points to its history', async () => {
  seedCrash('cr_old', 48 * HOUR);
  db.run("UPDATE servers SET status = 'crashed' WHERE id = ?", A);
  assert.doesNotMatch(await tab(admin), /There is no report here/);
  db.run("INSERT INTO events (server_id, actor, type, summary) VALUES (?, 'system', 'crashed', 'Server crashed.')", A);
  assert.match(await tab(admin), /There is no report here for this server's last crash\./);
  db.run("UPDATE servers SET status = 'stopped' WHERE id = ?", A);
});

test('a viewer reads and exports but changes nothing; a hidden server does not exist', async () => {
  const { at } = seedCrash('cr_1', HOUR);
  seedCrash('cr_2', 2 * HOUR);
  const html = await tab(viewer);
  assert.match(html, /data-crash-action="view"/);
  assert.match(html, /export\.zip/);
  assert.doesNotMatch(
    html,
    /data-crash-action="(read|delete|share|insights)"|data-crash-pick|data-crash-delete|data-crash-read-all/
  );
  assert.equal((await api('GET', '/cr_1/text', { cookie: viewer })).status, 200);
  assert.equal(crashes.unreadCount(A), 2, 'a viewer opening a report leaves the shared badge alone');
  const writes = [
    ['POST', '/viewed', { through: at }],
    ['POST', '/cr_1/viewed'],
    ['POST', '/delete', { ids: ['cr_1'] }],
    ['DELETE', '?olderThanDays=1'],
    ['DELETE', '/cr_1'],
  ];
  const viewerId = db.get("SELECT id FROM users WHERE username = 'viewer_c'").id;
  const operatorId = db.get("SELECT id FROM users WHERE username = 'operator_c'").id;
  for (const [method, url, body] of writes) {
    assert.equal((await api(method, url, { cookie: viewer, body })).status, 403, `${method} ${url}`);
  }
  permissions.setGrant(operatorId, A, [], { actor: 'admin' });
  for (const [method, url, body] of [...writes, ['GET', '/export.zip'], ['GET', '/cr_1/text']]) {
    assert.equal((await api(method, url, { cookie: operator, body })).status, 404, `${method} ${url}`);
  }
  assert.equal((await h.req('GET', `/servers/${A}/crashes`, { cookie: operator })).status, 404);
  assert.equal(ids(), 'cr_1 cr_2');
  permissions.setGrant(viewerId, A, ['view', 'files'], { actor: 'admin' });
  assert.equal((await api('DELETE', '/cr_1', { cookie: viewer })).status, 200);
});

test('two scans at once index a report once', async () => {
  fs.writeFileSync(fileOf(A, 'crash-x.txt'), 'Description: x\n\njava.lang.Boom: x\n');
  const [one, two] = await Promise.all([crashes.scanServer(A), crashes.scanServer(A)]);
  assert.equal(one.length, 1);
  assert.deepEqual(one, two);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM events WHERE type = 'crash-report'").n, 1);
});

test('a link among the reports is left out, and the real ones are still found', async () => {
  const target = dataPath('servers', B);
  fs.mkdirSync(path.dirname(fileOf(A, 'x.txt')), { recursive: true });
  // A folder junction: the kind of link Windows makes without special rights.
  fs.symlinkSync(target, fileOf(A, 'a-link.txt'), 'junction');
  fs.writeFileSync(fileOf(A, 'crash-real.txt'), 'Description: real\n\njava.lang.Boom: x\n');
  try {
    assert.equal((await crashes.scanServer(A)).length, 1);
  } finally {
    fs.unlinkSync(fileOf(A, 'a-link.txt'));
  }
});
