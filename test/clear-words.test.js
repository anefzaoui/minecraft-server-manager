'use strict';

// Words that say what happens: what an update does to the people playing, and the right name for
// what a server is extended with.

const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app');
const db = require('../src/db');
const browserModule = require('./helpers/browserModule');

let admin;
const page = async (path, cookie = admin) => (await app.req('GET', path, { cookie })).text;

test.before(async () => {
  await app.start();
  admin = await app.adminCookie();
  app.seedServer('srv_words1');
});
test.after(() => {
  const scheduler = require('../src/services/scheduler');
  for (const { id } of scheduler.listSchedules()) scheduler.deleteSchedule(id); // their timers keep the test running
  return app.stop();
});

const setType = (type) => db.run("UPDATE servers SET type = ? WHERE id = 'srv_words1'", type);

test('the question before an update says that the server restarts, and who is playing', async () => {
  const { restartWords } = await browserModule('restartWords');
  const running = (online) => ({ status: 'running', players: online === null ? null : { online } });
  assert.equal(restartWords(running(7)), 'The server restarts now. 7 people are playing.');
  assert.equal(restartWords(running(1)), 'The server restarts now. 1 person is playing.');
  assert.equal(restartWords(running(0)), 'The server restarts now. Nobody is playing.');
  assert.equal(restartWords(running(null)), 'The server restarts now.', 'no count is not nobody');
  assert.equal(restartWords({ status: 'unhealthy', players: null }), 'The server restarts now.');
  assert.equal(restartWords({ status: 'stopped', players: null }), '');
  assert.equal(restartWords(null), 'If the server is running, it restarts now.');
});

test('a server that runs plugins says Plugins, one that runs mods says Mods', async () => {
  const words = {
    PAPER: ['Plugins', 'Mods', 'plugin|plugins'],
    CANYON: ['Plugins', 'Mods', 'plugin|plugins'],
    FABRIC: ['Mods', 'Plugins', 'mod|mods'],
  };
  for (const [type, [says, not]] of Object.entries(words)) {
    setType(type);
    const html = await page('/servers/srv_words1/mods');
    assert.match(html, new RegExp(`Search ${says}</button>`), type);
    assert.match(html, new RegExp(`No ${says} Installed Yet`), type);
    assert.doesNotMatch(html, new RegExp(`(Search|No) ${not}\\b`), type);
    const nav = html.match(/href="\/servers\/srv_words1\/mods"[\s\S]*?<\/a>/g).join('');
    assert.match(nav, new RegExp(says), type);
    assert.doesNotMatch(nav, new RegExp(not), type);
  }
});

test('a server that runs both says where its plugins go', async () => {
  setType('ARCLIGHT');
  assert.match(await page('/servers/srv_words1/mods'), /id="mods-plugins-too"/);
  setType('FABRIC');
  assert.doesNotMatch(await page('/servers/srv_words1/mods'), /id="mods-plugins-too"/);
});

test('a moment that is coming is said the way people say it', () => {
  const { soonText } = require('../src/utils/soonText');
  const now = Date.parse('2026-03-05T18:00:00Z'); // a Thursday, 19:00 in Paris
  const say = (at) => soonText(Date.parse(at), { timezone: 'Europe/Paris', locale: 'en-GB', now });
  assert.equal(say('2026-03-06T02:15:00Z'), 'tonight at 03:15');
  assert.equal(say('2026-03-05T21:00:00Z'), 'today at 22:00');
  assert.equal(say('2026-03-06T13:00:00Z'), 'tomorrow at 14:00');
  assert.equal(say('2026-03-09T03:00:00Z'), 'on Monday at 04:00');
  assert.equal(say('2026-03-20T03:00:00Z'), 'on 20 Mar 2026 at 04:00');
});

test('a new server says when its first backup comes, from the schedule that makes it', async () => {
  const scheduler = require('../src/services/scheduler');
  const add = (taskType, serverId = null) => scheduler.createSchedule({ taskType, serverId, cron: '15 3 * * *' });
  assert.equal(scheduler.nextBackups(['srv_words1']).size, 0);
  const none = await page('/servers/srv_words1/backups');
  assert.match(none, /No Backups Yet/);
  assert.doesNotMatch(none, /made by itself/);

  add('restart', 'srv_words1');
  assert.equal(scheduler.nextBackups(['srv_words1']).size, 0, 'only a backup counts');
  const nightly = add('backup-all');
  const at = scheduler.nextBackups(['srv_words1']).get('srv_words1');
  assert.ok(at > Date.now() && at < Date.now() + 25 * 3600e3);
  assert.match(await page('/servers/srv_words1/backups'), /The first one is made by itself tonight at/);
  assert.match(await page('/servers'), /First Backup<\/span>\s*<span[^>]*>Tonight at/);

  scheduler.setEnabled(nightly.id, false);
  assert.equal(scheduler.nextBackups(['srv_words1']).size, 0, 'a paused schedule makes none');
  assert.doesNotMatch(await page('/servers'), /First Backup/);
});

test("the panel's own tasks have a list of their own, and the last of a kind can't be deleted", async () => {
  const scheduler = require('../src/services/scheduler');
  const first = scheduler.createSchedule({ taskType: 'storage-scan', cron: '0 4 * * *' });
  const lists = (html) => html.split('id="schedules-own-list" hidden');
  const [yours, own] = lists(await page('/schedules'));
  assert.doesNotMatch(yours, /Storage Re-Scan<\/td>|Storage Re-Scan\s/);
  assert.match(yours, /Show the Panel(&#x27;|')s Own Tasks/);
  assert.match(own, new RegExp(first.id));
  assert.doesNotMatch(own, /data-schedule-delete/);
  scheduler.createSchedule({ taskType: 'storage-scan', cron: '0 5 * * *' });
  const [, both] = lists(await page('/schedules'));
  assert.equal(both.match(/data-schedule-delete/g).length, 2, 'of two, either one may go');
});

test('a column the page starts without is not a change somebody made', async () => {
  const { columnsChosen } = await browserModule('tableModel');
  const columns = [{ key: 'name', locked: true }, { key: 'size' }, { key: 'path', hidden: true }];
  assert.equal(columnsChosen(['path'], columns), false);
  assert.equal(columnsChosen([], columns), true, 'shown by hand');
  assert.equal(columnsChosen(['path', 'size'], columns), true, 'hidden by hand');
});

test('the first stop of the Tab key leads past the menu, and the open page is marked in it', async () => {
  const html = await page('/analytics');
  assert.match(html, /<body[^>]*>\s*<a class="skip-link" href="#content">Skip to Content<\/a>/);
  assert.match(html, /<main id="content" tabindex="-1"/);
  assert.match(html, /aria-current="page" href="\/analytics"/);
});
