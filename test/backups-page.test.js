'use strict';

// The two backup lists (Backups page, a server's Backups tab): the reason in
// words, the whole total when the list is cut, and buttons only for people who
// may use them.

const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app');
const db = require('../src/db');

let admin;
let viewer;

test.before(async () => {
  await app.start();
  admin = await app.adminCookie();
  await require('../src/services/auth').createUser(
    { username: 'bkpageviewer', password: 'viewerpass123', role: 'viewer' },
    { actor: 'test' }
  );
  const r = await app.req('POST', '/login', { body: { username: 'bkpageviewer', password: 'viewerpass123' } });
  viewer = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status)
     VALUES ('srv_bkpage', 'Backup Page', 'PAPER', 25711, 26711, 'x', 1024, 1536, 'stopped')`
  );
});

test.after(() => app.stop());

test.beforeEach(() => db.run('DELETE FROM backups'));

function seed(n, { reason = 'manual', forMods = 0 } = {}) {
  db.transaction(() => {
    for (let i = 0; i < n; i++) {
      db.run(
        `INSERT INTO backups (id, server_id, filename, rel_path, size_bytes, reason, for_mods, created_at)
         VALUES (?, 'srv_bkpage', ?, ?, 1024, ?, ?, datetime('2026-01-01', ?))`,
        `bk_${reason}${forMods}_${i}`,
        `${reason}-${i}.tar.gz`,
        `backups/srv_bkpage/${reason}${forMods}-${i}.tar.gz`,
        reason,
        forMods,
        `+${i} minutes`
      );
    }
  });
}

const page = async (url, cookie) => (await app.req('GET', url, { cookie })).text;
const PAGES = ['/backups', '/servers/srv_bkpage/backups'];

test('a backup says why it was made in words', async () => {
  seed(1);
  seed(1, { reason: 'pre-restore' });
  seed(1, { reason: 'pre-update' });
  seed(1, { reason: 'pre-update', forMods: 1 });
  for (const url of PAGES) {
    const html = await page(url, admin);
    for (const word of ['Manual', 'Safety', 'Pre-update', 'Pre-update (Mods)']) {
      assert.ok(html.includes(`>${word}</span></td>`), `${url} says ${word}`);
    }
  }
});

test('a long list is cut at the newest 500, says so, and still counts everything', async () => {
  seed(503);
  for (const url of PAGES) {
    for (const [query, drawn] of [
      ['', 100],
      ['?all=1', 500],
    ]) {
      const html = await page(url + query, admin);
      const [listed, template] = html.split('<template id="backup-row">');
      assert.equal(listed.match(/<tr data-backup-row/g).length, drawn, url);
      assert.match(html, /Showing the newest 500 of 503 backups\./);
      assert.match(html, /data-count="503" data-bytes="515072"/);
      assert.ok(
        html.includes('manual-502.tar.gz') && !html.includes('manual-2.tar.gz'),
        'the oldest are the ones left out'
      );
      // The rest goes along as data, with a row to build theirs from.
      const data = /<script type="application\/json" id="backups-rest">(.*?)<\/script>/s.exec(html);
      assert.equal(data ? JSON.parse(data[1]).length : 0, 500 - drawn);
      if (template) assert.match(template, /<tr data-backup-row[\s\S]*data-if="canManage"/);
    }
  }
});

test('a short list says nothing about a cut', async () => {
  seed(2);
  for (const url of PAGES) assert.doesNotMatch(await page(url, admin), /Showing the newest/);
});

test('a viewer reads the list without the buttons they may not use', async () => {
  seed(1);
  for (const url of PAGES) {
    const html = await page(url, viewer);
    assert.ok(html.includes('manual-0.tar.gz'), `${url} lists it`);
    assert.doesNotMatch(html, /data-backup-action|\/download|id="bk-now"/, url);
    assert.match(await page(url, admin), /data-backup-action="restore"/);
  }
});

test('two servers with the same name are two choices, and a deleted one says so', async () => {
  const add = (id, port, deletedAt) => {
    db.run(
      `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status, deleted_at)
       VALUES (?, 'Backup Page', 'PAPER', ?, ?, 'x', 1024, 1536, 'stopped', ?)`,
      id,
      port,
      port + 1000,
      deletedAt
    );
    db.run(
      "INSERT INTO backups (id, server_id, filename, rel_path, size_bytes, reason) VALUES (?, ?, 'x.zip', ?, 1, 'manual')",
      `bk_${id}`,
      id,
      `backups/${id}/x.zip`
    );
  };
  const labels = (html) => [...html.matchAll(/data-th="Server" data-text="([^"]*)"/g)].map((m) => m[1]).sort();
  seed(1);
  assert.deepEqual(labels(await page('/backups', admin)), ['Backup Page'], 'a name of its own stays as it is');
  add('srv_bktwin', 25712, null);
  add('srv_bkgone', 25713, '2026-01-02 10:00:00');
  add('srv_bkgone2', 25714, '2026-01-02 11:30:00');
  const found = labels(await page('/backups', admin));
  assert.equal(new Set(found).size, 4, found.join());
  assert.ok(found.includes('Backup Page (port 25711)') && found.includes('Backup Page (port 25712)'), found.join());
  assert.equal(found.filter((l) => l.includes('(deleted ')).length, 2, found.join());
});
