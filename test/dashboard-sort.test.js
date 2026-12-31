'use strict';

// The browser sorts the server cards by the places the page sends (data-at).
// They must be the order the server itself gives for the same choice, also after
// a server started or fell asleep while the page was open (/api/servers/live sends
// the new numbers).

const h = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db');
const browserModule = require('./helpers/browserModule');

test('each card knows its place in every order, the same as the server sorts', async () => {
  const { byPlace } = await browserModule('cardOrder');
  await h.start();
  try {
    const cookie = await h.adminCookie();
    const made = [
      ['srv_a', 'Zebra', '2026-01-01 00:00:00'],
      ['srv_b', 'Mango', '2026-02-01 00:00:00'],
      ['srv_c', 'apple', '2026-02-01 00:00:00'],
      ['srv_d', 'Mango', '2025-01-01 00:00:00'],
    ];
    for (const [id, name, created] of made) {
      h.seedServer(id);
      db.run('UPDATE servers SET display_name = ?, created_at = ? WHERE id = ?', name, created, id);
    }
    const cards = async (sort) => {
      const { text } = await h.req('GET', `/servers?sort=${sort}`, { cookie });
      return [...text.matchAll(/data-server-card="(srv_\w)"[\s\S]*?data-at="([^"]+)"/g)].map((m) => ({
        id: m[1],
        at: JSON.parse(m[2].replaceAll('&quot;', '"')),
      }));
    };
    const sorted = (list, sort) => [...list].sort((a, b) => byPlace(sort)(a.at, b.at)).map((c) => c.id);
    const first = await cards('status');
    assert.equal(first.length, 4);
    for (const sort of ['status', 'name', 'size', 'started', 'created']) {
      const inBrowser = sorted(first, sort);
      assert.deepEqual(
        inBrowser,
        (await cards(sort)).map((c) => c.id),
        sort
      );
    }
    const created = sorted(first, 'created');
    assert.deepEqual(created, ['srv_c', 'srv_b', 'srv_a', 'srv_d'], 'newest first, equal ones by name');

    // The menu at the side keeps its own order, whatever the cards are sorted by.
    const menu = async (path) => {
      const { text } = await h.req('GET', path, { cookie });
      const side = text.slice(text.indexOf('id="sidebar"'), text.indexOf('</aside>'));
      return [...side.matchAll(/href="\/servers\/(srv_\w)"/g)].map((m) => m[1]);
    };
    const sameEverywhere = await menu('/schedules');
    assert.equal(sameEverywhere.length, 4);
    for (const path of ['/', '/servers?sort=name', '/servers?sort=created']) {
      assert.deepEqual(await menu(path), sameEverywhere, path);
    }

    // The page stays open while two servers start and one falls asleep.
    for (const [id, status, started] of [
      ['srv_a', 'running', '2026-03-02 10:00:00'],
      ['srv_d', 'running', '2026-03-02 11:00:00'],
      ['srv_b', 'sleeping', '2026-03-01 10:00:00'],
    ]) {
      db.run('UPDATE servers SET status = ?, last_started_at = ? WHERE id = ?', status, started, id);
    }
    const { servers } = (await h.req('GET', '/api/servers/live', { cookie })).json;
    for (const card of first) Object.assign(card.at, servers[card.id].at);
    assert.deepEqual(sorted(first, 'status'), ['srv_d', 'srv_a', 'srv_b', 'srv_c']);
    assert.deepEqual(sorted(first, 'started'), ['srv_d', 'srv_a', 'srv_b', 'srv_c'], 'one that never ran comes last');
    assert.deepEqual(
      ['srv_a', 'srv_b', 'srv_c'].map((id) => servers[id].power),
      ['up', 'asleep', 'down'],
      'its buttons follow its state'
    );
    for (const sort of ['status', 'started']) {
      assert.deepEqual(
        sorted(first, sort),
        (await cards(sort)).map((c) => c.id),
        `${sort} is the same as after a reload`
      );
    }

    // What needs a look comes before what runs.
    for (const [id, status] of [
      ['srv_a', 'running'],
      ['srv_b', 'unhealthy'],
      ['srv_c', 'crashed'],
      ['srv_d', 'over-quota'],
    ]) {
      db.run('UPDATE servers SET status = ? WHERE id = ?', status, id);
    }
    assert.deepEqual(
      (await cards('status')).map((c) => c.id),
      ['srv_c', 'srv_b', 'srv_d', 'srv_a']
    );

    // The power buttons of a row are there only for somebody who may press them.
    const viewer = { username: 'row-viewer', password: 'passw0rd-12345' };
    await require('../src/services/auth').createUser({ ...viewer, role: 'viewer' }, { actor: 'test' });
    const signIn = await h.req('POST', '/login', { body: viewer });
    const buttons = async (who) =>
      (await h.req('GET', '/servers', { cookie: who })).text.match(/data-server-action="\w+"/g)?.length || 0;
    assert.equal(await buttons(cookie), 4 * 3);
    assert.equal(await buttons(signIn.setCookie.map((c) => c.split(';')[0]).join('; ')), 0);
  } finally {
    await h.stop();
  }
});
