'use strict';

// The Activity page's address: what the table in the browser writes (tableModel.js)
// is what the server reads, nobody finds more through a filter than without one,
// and the export holds what the page lists.

const h = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db');
const permissions = require('../src/services/permissions');
const settings = require('../src/services/settings');
const { recordEvent } = require('../src/events');
const { eventLabel } = require('../src/events/labels');
const { dayStart } = require('../src/events/activityQuery');
const { encodeChoice } = require('../src/utils/choiceList');
const browserModule = require('./helpers/browserModule');

let admin;
let viewer;
const at = (id, when) => db.run('UPDATE events SET created_at = ? WHERE id = ?', when, id);

test.before(async () => {
  await h.start();
  admin = await h.adminCookie();
  h.seedServer('srv_act_a');
  h.seedServer('srv_act_b');
  db.run("UPDATE servers SET display_name = 'Fox | Friends 100%' WHERE id = 'srv_act_a'");
  db.run("UPDATE servers SET display_name = 'Secret Base' WHERE id = 'srv_act_b'");
  const add = (serverId, type, actor, summary) => recordEvent({ serverId, type, actor, summary });
  at(add('srv_act_a', 'backup-created', 'maria', 'Backup created (manual).'), '2026-03-10 23:30:00');
  at(add('srv_act_a', 'started', 'zoe', 'Server start requested.'), '2026-03-11 12:00:00');
  at(add('srv_act_b', 'backup-created', 'maria', 'Backup of the hidden one.'), '2026-03-11 13:00:00');
  const body = { username: 'viewer_a', password: 'viewerpass12345', role: 'viewer' };
  assert.equal((await h.req('POST', '/api/users', { cookie: admin, body })).status, 201);
  const { id } = db.get("SELECT id FROM users WHERE username = 'viewer_a'");
  permissions.setGrant(id, 'srv_act_b', [], { actor: 'admin' });
  const login = await h.req('POST', '/login', { body });
  viewer = login.setCookie.map((c) => c.split(';')[0]).join('; ');
});
test.after(() => h.stop());

const list = async (query, cookie = admin) => {
  const { text, status } = await h.req('GET', `/activity?${query}`, { cookie });
  assert.equal(status, 200, query);
  return [...text.matchAll(/anywhere\]">([^<]+)<\/span>/g)].map((m) => m[1]);
};

test('search, server, type, who, and days narrow the list', async () => {
  const mine = 'f.server=' + encodeURIComponent(`${encodeChoice('Fox | Friends 100%')}|Secret Base`);
  assert.equal((await list(mine)).length, 4, 'the three, and who may see what');
  assert.deepEqual(await list(`${mine}&f.type=Backup+Created&f.who=~MAR`), [
    'Backup of the hidden one.',
    'Backup created (manual).',
  ]);
  assert.deepEqual(await list('q=requested+friends'), ['Server start requested.'], 'every word, the server name too');
  assert.deepEqual(await list('q="backup of the"'), ['Backup of the hidden one.']);
  assert.deepEqual(await list(`${mine}&sort=who,-when&f.when=..2026-03-31`), [
    'Backup of the hidden one.',
    'Backup created (manual).',
    'Server start requested.',
  ]);
  assert.deepEqual(await list('q=100%25+backup'), ['Backup created (manual).'], '% is a letter');
});

test('days are the ones of the panel time zone', async () => {
  settings.setTimezone('Africa/Tunis'); // UTC+1, so 23:30 UTC is the next day there
  try {
    assert.deepEqual(await list('f.when=2026-03-10..2026-03-10'), []);
    assert.equal((await list('f.when=2026-03-11..2026-03-11')).length, 3);
  } finally {
    settings.setTimezone('auto');
  }
  assert.equal(dayStart('2026-03-29', 'Europe/Berlin', 1), '2026-03-29 22:00:00', 'a day of 23 hours');
  assert.equal(dayStart('2026-10-25', 'Europe/Berlin', 1), '2026-10-25 23:00:00', 'a day of 25 hours');
  assert.equal(dayStart('2026-02-31', 'UTC'), null);
});

test('what the browser writes is what the server reads', async () => {
  const model = await browserModule('tableModel');
  const filters = {
    server: { kind: 'choice', values: ['Fox | Friends 100%'] },
    who: { kind: 'text', text: 'mari' },
    when: { kind: 'range', from: '2026-03-01', to: '' },
  };
  const sort = [{ key: 'when', dir: 'asc' }];
  const query = model.writeAddress(new URLSearchParams(), { q: 'backup', sort, filters, page: 1, size: 25 });
  assert.deepEqual(await list(query.toString()), ['Backup created (manual).']);
  const { text } = await h.req('GET', `/activity?${query}`, { cookie: admin });
  assert.match(text, /data-total="1" data-page="1" data-size="25"/);
});

test('an address made up by hand changes nothing and breaks nothing', async () => {
  const plain = await list('');
  for (const query of [
    'sort=password&size=100000&page=-4',
    'sort=constructor',
    'f.when=yesterday..&f.nope=1&f.type=',
    'sort[]=when&f.who[a]=b&q[]=x',
    'page=9999',
  ]) {
    assert.deepEqual(await list(query), plain, query);
  }
  assert.deepEqual(await list('f.type=No+Such+Type'), []);
});

test('a viewer finds nothing about a hidden server, and is not offered the export', async () => {
  for (const query of ['', 'q=hidden', 'f.server=Secret+Base', 'q=Secret', 'f.type=Backup+Created']) {
    assert.ok(!(await list(query, viewer)).some((s) => /hidden/.test(s)), query);
  }
  const { text } = await h.req('GET', '/activity', { cookie: viewer });
  assert.doesNotMatch(text, /Secret Base|events\/export/);
  const offered = (html) => /data-choices="([^"]*)"[^>]*>Type</.exec(html)[1];
  assert.doesNotMatch(offered(text), new RegExp(eventLabel('permissions-changed')), 'nor the kinds only admins see');
  assert.match(
    offered((await h.req('GET', '/activity', { cookie: admin })).text),
    new RegExp(eventLabel('permissions-changed'))
  );
  assert.match(
    (await h.req('GET', '/activity', { cookie: admin })).text,
    /Secret Base[\s\S]*events\/export|events\/export[\s\S]*Secret Base/
  );
});

test('old addresses lead to the new ones', async () => {
  const to = async (query, cookie) => {
    const { status, headers } = await h.req('GET', `/activity?${query}`, { cookie });
    return `${status} ${decodeURIComponent(headers.get('location'))}`;
  };
  assert.equal(
    await to('q=x&server=srv_act_a&type=backup-created', admin),
    `302 /activity?q=x&f.server=${encodeChoice('Fox | Friends 100%').replaceAll(' ', '+')}&f.type=Backup+Created`
  );
  assert.equal(await to('server=srv_act_b', viewer), '302 /activity', 'and never name a hidden server');
});

test('a server with a bar in its name is one choice, and picking it finds its events', async () => {
  const { splitChoices, joinChoices } = await browserModule('tableModel');
  const { text } = await h.req('GET', '/activity', { cookie: admin });
  const offered = splitChoices(/data-choices="([^"]*)"[^>]*>Server</.exec(text)[1]);
  assert.deepEqual(offered, ['Panel', 'Fox | Friends 100%', 'Secret Base']);
  assert.deepEqual(await list(new URLSearchParams({ 'f.server': joinChoices([offered[1]]) }).toString()), [
    'Server start requested.',
    'Backup created (manual).',
  ]);
});

test('the export holds what the page lists', async () => {
  const got = async (query) =>
    (await h.req('GET', `/api/events/export?format=json&${query}`, { cookie: admin })).json.map((e) => e.summary);
  assert.deepEqual(await got('f.server=Secret+Base&f.type=Backup+Created'), ['Backup of the hidden one.']);
  assert.deepEqual(await got('server=srv_act_a&type=started'), ['Server start requested.'], 'and still takes ids');
});
