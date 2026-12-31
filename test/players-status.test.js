'use strict';

// The players table: who is here (Status) apart from what they may do (Roles), a
// "join blocked" hint for un-whitelisted names while enforcement is on, and a list
// of thousands as a page of a sensible size.

// First, before any src/ module: the harness points DATA_DIR at a throwaway
// directory. Loading src/storage/pathGuard ahead of it once ran this file's
// `DELETE FROM servers` against a developer's real panel database.
const app = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { dataPath } = require('../src/storage/pathGuard');

let cookie;

async function login() {
  const auth = require('../src/services/auth');
  const username = `roster${process.pid}`;
  await auth.createUser({ username, password: 'rosterpass123', role: 'admin' }, { actor: 'test' });
  const r = await app.req('POST', '/login', { body: { username, password: 'rosterpass123' } });
  return (r.setCookie || []).map((c) => c.split(';')[0]).join('; ');
}

test.before(async () => {
  await app.start();
  cookie = await login();
});

test.after(async () => {
  await app.stop();
});

test.beforeEach(() => {
  const db = require('../src/db');
  db.run('DELETE FROM servers');
  db.run('DELETE FROM events');
});

const ALICE = '3f5f7c2a-8a4e-4a1a-9c1b-000000000001'; // joined, never whitelisted
const BOB = '3f5f7c2a-8a4e-4a1a-9c1b-000000000002'; // joined + whitelisted
const CAROL = '3f5f7c2a-8a4e-4a1a-9c1b-000000000003'; // joined, then banned

function seed(id) {
  app.seedServer(id);
  const dir = dataPath('servers', id);
  fs.mkdirSync(dir, { recursive: true });
  const write = (file, value) => fs.writeFileSync(dataPath('servers', id, file), JSON.stringify(value, null, 2) + '\n');
  write('usercache.json', [
    { name: 'Alice', uuid: ALICE, expiresOn: '2027-01-01' },
    { name: 'Bob', uuid: BOB, expiresOn: '2027-02-02' },
    { name: 'Carol', uuid: CAROL, expiresOn: '2027-03-03' },
  ]);
  write('whitelist.json', [{ name: 'Bob', uuid: BOB }]);
  write('banned-players.json', [
    {
      name: 'Carol',
      uuid: CAROL,
      created: '2025-01-01 00:00:00 +0000',
      source: 'x',
      expires: 'forever',
      reason: 'bye',
    },
  ]);
  return id;
}

test('the Status column says Offline, and Roles says the rest', async () => {
  const id = seed('srv_roster_off');

  const r = await app.req('GET', `/servers/${id}/players`, { cookie });
  assert.equal(r.status, 200);

  // Status says who is here; what someone may do is under Roles, for the filter and the CSV alike.
  // (The "Online" row needs a live RCON list, so it is not exercised headless.)
  assert.equal(r.text.match(/data-player-status data-value="1" data-text="Offline"/g).length, 3);
  assert.equal(r.text.match(/status-dot bg-stone-500[^>]*><\/span> Offline<\/span>/g).length, 3);
  assert.match(r.text, /data-player-roles data-values="Whitelisted\|"/);
  assert.match(r.text, /data-player-roles data-values="Banned"/);
  assert.match(r.text, /<span data-ts-ago="2025-01-01 00:00:00 \+0000">/, "a ban's date is one the page can format");
  assert.doesNotMatch(r.text, /join blocked/i);

  // The last-seen column and attribute are there for the joined-but-not-whitelisted player.
  assert.match(r.text, /data-last-seen="2026-12-01T00:00:00.000Z"/);
  assert.match(r.text, /<td data-th="Last Seen"[^>]*>\s*<span data-ts-ago="2026-12-01T00:00:00\.000Z">/);
});

test('enforced whitelist turns un-whitelisted players into "Not whitelisted, join blocked"', async () => {
  const id = seed('srv_roster_on');
  fs.writeFileSync(dataPath('servers', id, 'server.properties'), '# test\nwhite-list=true\nonline-mode=true\n');

  const r = await app.req('GET', `/servers/${id}/players`, { cookie });
  assert.equal(r.status, 200);

  assert.match(r.text, /> Offline<\/span>/);
  // Only Alice: Bob is on the whitelist, and Carol's ban says more.
  assert.equal(r.text.match(/>Not whitelisted, join blocked<\/div>/g).length, 1);
  assert.match(r.text, /id="players-wl-enforce" checked/);
  assert.match(r.text, />Whitelist<\/span>/);
  assert.match(r.text, />Banned<\/span>/);
});

test('of a long list the page draws the first rows, sends the rest as data, and can show all', async () => {
  const id = seed('srv_roster_long');
  const names = Array.from({ length: 250 }, (_, i) => `Player${String(i).padStart(3, '0')}`);
  fs.writeFileSync(
    dataPath('servers', id, 'whitelist.json'),
    JSON.stringify(names.map((name, i) => ({ name, uuid: `${ALICE.slice(0, -3)}${100 + i}` })))
  );
  const rowsOf = (html) => html.match(/<tr data-player-row/g).length;

  const page = (await app.req('GET', `/servers/${id}/players`, { cookie })).text;
  const [listed, template] = page.split('<template id="player-row">');
  assert.equal(rowsOf(listed), 100);
  assert.equal(rowsOf(template), 1, 'the row the page copies for everyone else');
  assert.match(page, /<noscript>.*first 100 of 253 players.*href="\?all=1"/);
  assert.equal(page.match(/data-act="ban-reason"/g).length, 1, 'one menu for every row');
  const data = JSON.parse(/id="players-data">([^<]*)</.exec(page)[1]);
  assert.equal(data.length, 253);
  assert.deepEqual(Object.keys(data.find((p) => p.name === 'Player200')).sort(), ['name', 'uuid', 'whitelisted']);

  const all = (await app.req('GET', `/servers/${id}/players?all=1`, { cookie })).text;
  assert.equal(rowsOf(all), 253);
  assert.doesNotMatch(all, /id="player-row"/);
});
