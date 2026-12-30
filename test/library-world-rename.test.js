'use strict';

// PATCH /api/worlds/:id: the name of a world in the library.

const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app');
const db = require('../src/db');

let cookie;

test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
  const add = (id, category) =>
    db.run(
      `INSERT INTO library_files (id, sha256, filename, name, category, size_bytes, rel_path)
       VALUES (?, ?, 'castle.zip', 'Castle', ?, 10, ?)`,
      id,
      id.padEnd(64, '0'),
      category,
      `library/${id}.zip`
    );
  add('lib_world', 'world');
  add('lib_mod', 'mod');
});
test.after(() => app.stop());

const nameOf = (id) => db.get('SELECT name FROM library_files WHERE id = ?', id).name;

test('a library world gets a new name, and history says so', async () => {
  const r = await app.req('PATCH', '/api/worlds/lib_world', { cookie, body: { name: '  Old Castle ' } });
  assert.equal(r.status, 200);
  assert.equal(nameOf('lib_world'), 'Old Castle');
  const e = db.get("SELECT summary FROM events WHERE type = 'world-renamed' ORDER BY id DESC");
  assert.match(e.summary, /Castle.*Old Castle.*\.$/);
});

test('an empty name, a file that is no world and a missing one are refused', async () => {
  assert.equal((await app.req('PATCH', '/api/worlds/lib_world', { cookie, body: { name: ' ' } })).status, 400);
  assert.equal((await app.req('PATCH', '/api/worlds/lib_mod', { cookie, body: { name: 'No' } })).status, 404);
  assert.equal((await app.req('PATCH', '/api/worlds/lib_none', { cookie, body: { name: 'No' } })).status, 404);
  assert.equal(nameOf('lib_mod'), 'Castle');
});
