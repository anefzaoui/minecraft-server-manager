'use strict';

// A link inside a world or folder is left out of copies and zips, and the panel says so.
// Copying one failed on Windows; elsewhere it made two worlds share the same files.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const tar = require('tar');
const app = require('./helpers/app');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const { readZipIndex } = require('../src/utils/zip');
const { leftOutNote } = require('../src/utils/copyTree');
const worlds = require('../src/services/worlds');
const blueprints = require('../src/blueprints');

const NOTE = /^1 link was left out, because it could lead anywhere on this machine: world\/linked\.$/;
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'msm-outside-'));
let cookie;

/** A server whose world has a linked folder in it. A junction needs no extra rights on Windows. */
function linkedWorld(id) {
  app.seedServer(id);
  const world = dataPath('servers', id, 'world');
  fs.mkdirSync(path.join(world, 'region'), { recursive: true });
  fs.writeFileSync(path.join(world, 'level.dat'), zlib.gzipSync('level'));
  fs.writeFileSync(path.join(world, 'region', 'r.0.0.mca'), 'region');
  fs.symlinkSync(outside, path.join(world, 'linked'), 'junction');
  return world;
}
const lastEvent = () => db.get('SELECT summary FROM events ORDER BY rowid DESC LIMIT 1').summary;
const names = (/** @type {string} */ dir) => fs.readdirSync(dir).sort();

test.before(async () => {
  fs.writeFileSync(path.join(outside, 'private.txt'), 'private');
  await app.start();
  cookie = await app.adminCookie();
});
test.after(async () => {
  await app.stop();
  fs.rmSync(outside, { recursive: true, force: true });
});

test('duplicating a world leaves the link out and names it', async () => {
  linkedWorld('srv_link_dup');
  const r = await app.req('POST', '/api/servers/srv_link_dup/worlds/duplicate', { cookie, body: { world: 'world' } });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.leftOut, NOTE);
  assert.deepEqual(names(dataPath('servers', 'srv_link_dup', 'world-copy')), ['level.dat', 'region']);
  assert.match(lastEvent(), /duplicated as "world-copy" \(.*\)\. 1 link was left out/);
  assert.deepEqual(names(outside), ['private.txt']);
});

test('copying a world to another server and saving it to the library do too', async () => {
  linkedWorld('srv_link_from');
  app.seedServer('srv_link_to');
  const saved = await app.req('POST', '/api/worlds/extract', { cookie, body: { serverId: 'srv_link_from' } });
  assert.equal(saved.status, 201, saved.text);
  assert.match(saved.json.leftOut, NOTE);
  const r = await app.req('POST', '/api/servers/srv_link_from/worlds/copy-to', {
    cookie,
    body: { targetServerId: 'srv_link_to', mode: 'alongside', newName: 'moved', confirm: true },
  });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.leftOut, NOTE);
  assert.deepEqual(names(dataPath('servers', 'srv_link_to', 'moved')), ['level.dat', 'region']);
});

test('a downloaded world has no link in it', async () => {
  linkedWorld('srv_link_dl');
  const zip = await worlds.prepareWorldDownload('srv_link_dl', 'world');
  const { entries } = await readZipIndex(zip.absPath);
  const list = JSON.stringify(entries);
  assert.match(list, /level\.dat/);
  assert.doesNotMatch(list, /linked|private/);
  assert.match(lastEvent(), /downloaded \(.*\)\. 1 link was left out/);
});

test('a blueprint with the world in it has no link either', async () => {
  linkedWorld('srv_link_bp');
  const { id } = await blueprints.exportBlueprint('srv_link_bp', { includeWorld: true });
  assert.match(lastEvent(), /Blueprint exported.*\)\. 1 link was left out/);
  const { entries } = await readZipIndex(blueprints.getBlueprintPath(id));
  const list = JSON.stringify(entries);
  assert.match(list, /payload\/world\/world\/level\.dat/);
  assert.doesNotMatch(list, /linked|private/);
});

test('an uploaded tar with a link in it says what is missing', async () => {
  const file = dataPath('tmp', 'linked.tar');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const entry = (name, type, body = '', linkpath) => {
    const header = new tar.Header({ path: name, type, size: body.length, mode: 0o644, mtime: new Date(0), linkpath });
    header.encode();
    return [header.block, Buffer.from(body.padEnd(body && 512, '\0'))];
  };
  const blocks = [...entry('world/level.dat', 'File', 'level'), ...entry('world/linked', 'SymbolicLink', '', outside)];
  fs.writeFileSync(file, Buffer.concat([...blocks, Buffer.alloc(1024)]));
  assert.match((await worlds.importArchive(file, { originalName: 'linked.tar' })).leftOut, NOTE);
});

test('the file manager copies a folder without its links, and refuses a link itself', async () => {
  const world = linkedWorld('srv_link_files');
  const base = dataPath('servers', 'srv_link_files');
  fs.mkdirSync(path.join(base, 'a'));
  fs.mkdirSync(path.join(base, 'b'));
  const post = (url, body) => app.req('POST', `/api/servers/srv_link_files/files/${url}`, { cookie, body });
  const one = await post('copy', { path: 'world', dest: 'a' });
  assert.equal(one.status, 200, one.text);
  assert.match(one.json.leftOut, NOTE);
  const many = await post('selection/copy', { paths: ['world'], dest: 'b' });
  assert.equal(many.status, 200, many.text);
  assert.match(many.json.leftOut, NOTE);
  for (const dir of ['a', 'b']) assert.deepEqual(names(path.join(base, dir, 'world')), ['level.dat', 'region']);

  // A link that stays inside the server's folder gets past the path guard.
  fs.symlinkSync(path.join(world, 'region'), path.join(base, 'shortcut'), 'junction');
  const link = await post('copy', { path: 'shortcut', dest: 'a' });
  assert.deepEqual([link.status, link.json.error], [400, '"shortcut" is a link, and links are not copied.']);
});

test('a complete copy says nothing, and a long list is cut short', async () => {
  app.seedServer('srv_link_none');
  fs.mkdirSync(dataPath('servers', 'srv_link_none', 'world'), { recursive: true });
  fs.writeFileSync(dataPath('servers', 'srv_link_none', 'world', 'level.dat'), 'x');
  assert.equal((await worlds.duplicateWorld('srv_link_none', 'world')).leftOut, null);
  assert.match(lastEvent(), /\)\.$/);
  const many = leftOutNote(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  assert.equal(
    many,
    '7 links were left out, because they could lead anywhere on this machine: a, b, c, d, e, and 2 more.'
  );
});
