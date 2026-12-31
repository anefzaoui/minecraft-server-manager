'use strict';

require('./helpers/env');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app');
const browserModule = require('./helpers/browserModule');
const db = require('../src/db');
const scheduler = require('../src/services/scheduler');
const mods = require('../src/services/mods');
const auth = require('../src/services/auth');
const servers = require('../src/services/servers');
const chatCommands = require('../src/services/chatCommands');
const { chatCommandWords, modRows } = require('../src/web/viewModels');

const SID = 'srv_page_tables';
const listContent = mods.listContent;
let admin;
let viewer;

before(async () => {
  await app.start();
  admin = await app.adminCookie();
  app.seedServer(SID);
  const login = { username: 'tables-viewer', password: 'tables-viewer-1' };
  await auth.createUser({ ...login, role: 'viewer' }, { actor: 'test' });
  viewer = (await app.req('POST', '/login', { body: login })).setCookie.map((c) => c.split(';')[0]).join('; ');
  chatCommands.createCommand(SID, {
    trigger: 'kit',
    action: 'console',
    params: { commands: ['give {player} bread 16', 'say Enjoy'] },
    permission: 'whitelist',
    cooldownSec: 86400,
  });
  mods.listContent = async () => [
    { kind: 'mod', file: 'a.jar', name: 'Alpha', source: 'overlay', enabled: true, version: '1.0', size: 2048 },
  ];
});
after(async () => {
  mods.listContent = listContent;
  await app.stop();
});

const page = async (tab, cookie) =>
  (await app.req('GET', `/servers/${SID}/${tab}`, { cookie, headers: { Accept: 'text/html' } })).text;

test('a chat command says in words what it does and how often', () => {
  const words = (action, params, cooldown_sec) => chatCommandWords({ action, params, cooldown_sec });
  assert.deepEqual(words('console', { commands: ['list', 'say hi', 'say bye'] }, 90), {
    actionLabel: 'Console Commands',
    actionDetail: 'list and 2 more',
    actionIsText: false,
    cooldownLabel: '90 seconds',
  });
  assert.equal(
    words('rtp', { minDistance: 500, maxDistance: 5000, center: 'origin' }, 0).actionDetail,
    '500 to 5000 blocks from the world center'
  );
  assert.equal(
    words('structure', { structure: '#minecraft:village', random: false }, 0).actionDetail,
    'village, the nearest one'
  );
  assert.equal(words('biome', { biome: 'minecraft:snowy_plains' }, 0).actionDetail, 'snowy plains');
  const cooldowns = {
    0: '',
    1: 'second',
    30: '30 seconds',
    60: 'minute',
    120: '2 minutes',
    3600: 'hour',
    86400: 'day',
  };
  for (const [sec, label] of Object.entries(cooldowns))
    assert.equal(words('rtp', {}, Number(sec)).cooldownLabel, label);
});

test('a mod is filtered by everything it is at once', () => {
  const server = servers.getServer(SID);
  const states = (mod) => modRows([{ file: 'a.jar', source: 'overlay', ...mod }], server)[0].states;
  assert.equal(states({ enabled: true }), 'Enabled');
  assert.equal(states({ enabled: false, updatePinned: true }), 'Disabled|Pinned');
  assert.equal(states({ enabled: true, updateAvailable: '2.0' }), 'Enabled|Update Available');
  assert.equal(states({ enabled: false, missing: true }), 'Missing');
});

test('a viewer reads both tables without a button that would refuse them', async () => {
  const commands = [await page('commands', admin), await page('commands', viewer)];
  for (const html of commands) assert.match(html, /give \{player\} bread 16 and 1 more/);
  assert.match(commands[0], /data-cc-edit/);
  assert.doesNotMatch(commands[1], /data-cc-(edit|delete|test|toggle)|id="cc-(add|prefix)"/);
  assert.match(await page('chat', viewer), /<fieldset class="[^"]* hidden"/);
  const tabs = [await page('mods', admin), await page('mods', viewer)];
  for (const html of tabs) assert.match(html, /data-mod-row[^>]*data-file="a\.jar"/);
  assert.match(tabs[0], /<button[^>]*data-mod-toggle/);
  assert.doesNotMatch(
    tabs[1],
    /<button[^>]*data-mod-(toggle|update)|data-menu="mod-menu"|id="mods-(search|update-all)"/
  );
});

test('a sleeping server: its pages and its schedules say what waits', async (t) => {
  // A schedule that stays armed keeps the test process alive.
  t.after(() => scheduler.listSchedules().forEach((s) => scheduler.deleteSchedule(s.id)));
  const add = (taskType, payload) => scheduler.createSchedule({ serverId: SID, taskType, cron: '0 4 * * 1', payload });
  add('rcon', { command: 'say hi' });
  add('backup', {});
  const schedules = async (cookie = admin) =>
    (await app.req('GET', '/schedules', { cookie, headers: { Accept: 'text/html' } })).text;
  const skipped = (html) => html.split('Skipped while the server is asleep.').length - 1;
  assert.equal(skipped(await schedules()), 0);
  db.run("UPDATE servers SET status = 'sleeping', sleeping_since = datetime('now') WHERE id = ?", SID);
  const html = await schedules();
  assert.match(html, /Every Monday at 04:00/);
  const seen = await schedules(viewer);
  assert.match(seen, /Every Monday at 04:00/);
  assert.match(html, /<button[^>]*data-schedule-edit/);
  assert.doesNotMatch(seen, /<button[^>]*data-schedule-|<input[^>]*data-schedule-|id="schedule-new"/);
  assert.equal(skipped(html), 1, 'the command, not the backup');
  assert.match(await page('commands', admin), /The server is asleep/);
  assert.match(await page('chat', admin), /The server is asleep/);
});

test('broken JSON is told with its line', async () => {
  const { jsonProblem } = await browserModule('jsonProblem');
  assert.equal(jsonProblem('{"a": 1}'), '');
  assert.match(jsonProblem('{\n  "a": 1\n  "b": 2\n}'), /not valid JSON.* Look at line 3\.$/);
  assert.match(jsonProblem('12'), /between \{ and \}/);
});

test('a file that may hold comments is read with them, and what is in quotes is no comment', async () => {
  const { jsonProblem, withoutComments } = await browserModule('jsonProblem');
  const text = '{\n  // how far\n  "url": "http://a.b/*c*/", /* two\n  lines */\n  "list": [1, 2,],\n}';
  assert.equal(jsonProblem(text, { comments: true }), '');
  assert.match(jsonProblem(text), /not valid JSON/);
  assert.equal(JSON.parse(withoutComments(text)).url, 'http://a.b/*c*/');
  assert.equal(withoutComments(text).length, text.length);
  assert.match(jsonProblem('{\n  // one\n  "a": 1\n  "b": 2\n}', { comments: true }), /Look at line 4\.$/);
});

test('Update All updates the mods it named: not one whose file is gone', async (t) => {
  const items = [
    { file: 'a.jar', source: 'overlay', updateAvailable: '2' },
    { file: 'b.jar', source: 'overlay', updateAvailable: '2', missing: true },
    { file: 'c.jar', source: 'overlay', updateAvailable: null },
    { file: 'd.jar', source: 'pack', updateAvailable: '2' },
    { file: 'e.jar', source: 'overlay', updateAvailable: '3' },
  ].map((m) => ({ kind: 'mod', id: `id-${m.file}`, name: m.file, enabled: true, version: '1', size: 1, ...m }));
  assert.deepEqual(
    mods.waitingUpdates(items).map((m) => m.file),
    ['a.jar', 'e.jar']
  );
  const { listContent: before, applyOverlayUpdate } = mods;
  const tried = [];
  mods.listContent = async () => items;
  mods.applyOverlayUpdate = async (id, { contentId }) => {
    tried.push(contentId);
    throw new Error('not in a test');
  };
  t.after(() => Object.assign(mods, { listContent: before, applyOverlayUpdate }));
  const tasks = require('../src/services/tasks');
  const updateAll = async (body) => {
    tried.length = 0;
    const res = await app.req('POST', `/api/servers/${SID}/mods/update-all`, { cookie: admin, body });
    assert.equal(res.status, 202);
    for (let i = 0; i < 100 && tasks.getTask(res.json.taskId)?.status === 'running'; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 20));
    return [...tried];
  };
  assert.deepEqual(await updateAll({}), ['id-a.jar', 'id-e.jar']);
  assert.deepEqual(await updateAll({ files: ['a.jar', 'b.jar'] }), ['id-a.jar']);
});

test('changing a schedule keeps its id, its last run, and whether it is on', async () => {
  const made = scheduler.createSchedule({ serverId: SID, taskType: 'backup', cron: '0 4 * * 1' });
  try {
    db.run("UPDATE schedules SET last_run_at = '2026-01-05 04:00:00' WHERE id = ?", made.id);
    scheduler.setEnabled(made.id, false);
    const put = (body, cookie = admin, id = made.id) => app.req('PUT', `/api/schedules/${id}`, { cookie, body });
    const change = { serverId: SID, taskType: 'rcon', cron: '30 5 * * *', payload: { command: 'say hi' } };
    const res = await put(change);
    assert.equal(res.status, 200, res.text);
    const row = db.get('SELECT * FROM schedules WHERE id = ?', made.id);
    assert.deepEqual(
      [row.task_type, row.cron, row.payload_json, row.last_run_at, row.enabled],
      ['rcon', '30 5 * * *', '{"command":"say hi"}', '2026-01-05 04:00:00', 0]
    );
    assert.equal((await put({ ...change, cron: '99 5 * * *' })).status, 400);
    assert.equal((await put(change, viewer)).status, 403);
    assert.equal((await put({ taskType: 'update-check', cron: '0 1 * * *' }, viewer)).status, 403);
    assert.equal((await put(change, admin, 'sch_gone')).status, 404);
    assert.equal(db.get('SELECT cron FROM schedules WHERE id = ?', made.id).cron, '30 5 * * *');
  } finally {
    scheduler.deleteSchedule(made.id);
  }
});

test('World Controls starts open beside the live tabs and folded beside the wide lists', async () => {
  const rail = async (tab) => {
    const html = await page(tab, admin);
    const [, state] = /class="wc-page" data-rail="(\w+)">\s*<script nonce="[^"]+">/.exec(html);
    const [, expanded] = /aria-controls="wc-rail" aria-expanded="(\w+)"/.exec(html);
    assert.equal(expanded, String(state === 'open'), tab);
    return state;
  };
  for (const tab of ['overview', 'console', 'players', 'worlds']) assert.equal(await rail(tab), 'open', tab);
  for (const tab of ['mods', 'configs', 'commands', 'files', 'backups']) assert.equal(await rail(tab), 'folded', tab);
});
