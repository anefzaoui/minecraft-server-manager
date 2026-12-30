'use strict';

// "Popular on ..." lists: right question to the platform, kept in memory, one
// request however many people ask, and quiet when the platform is unreachable.

const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app');
const db = require('../src/db');
const apiKeys = require('../src/services/apiKeys');
const popularContent = require('../src/services/popularContent');

const realFetch = globalThis.fetch;
let calls = [];
let answer = null; // (url) => body, or throws

const hit = (slug) => ({ project_id: `id-${slug}`, slug, title: slug, description: 'd', icon_url: null, downloads: 7 });

test.before(async () => {
  await app.start();
});
test.beforeEach(() => {
  popularContent.clear();
  db.run('DELETE FROM api_cache');
  calls = [];
  answer = () => ({ hits: [hit('one')] });
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (!url.includes('api.modrinth.com') && !url.includes('api.curseforge.com')) return realFetch(input, init);
    calls.push(new URL(url));
    const body = answer(new URL(url));
    return { ok: true, status: 200, json: async () => body };
  };
});
test.after(async () => {
  globalThis.fetch = realFetch;
  test.mock.timers.reset();
  await app.stop();
});

test('asks Modrinth for the most downloaded mods that fit the loader and version and run on a server', async () => {
  const items = await popularContent.popular({ kind: 'mod', loader: 'quilt', mc: '1.21.8' });
  assert.deepEqual(items[0], {
    platform: 'modrinth',
    ref: 'one',
    projectId: 'id-one',
    name: 'one',
    description: 'd',
    iconUrl: null,
    downloads: 7,
  });
  assert.equal(calls[0].searchParams.get('index'), 'downloads');
  assert.equal(calls[0].searchParams.get('query'), '');
  assert.deepEqual(JSON.parse(calls[0].searchParams.get('facets')), [
    ['project_type:mod'],
    ['categories:quilt', 'categories:fabric'],
    ['versions:1.21.8'],
    ['environment!=client_only'],
    ['environment!=singleplayer_only'],
  ]);
});

test('a search somebody typed keeps its own order and hides nothing', async () => {
  await require('../src/services/modBrowser').search({ query: 'sodium', loader: 'fabric', mc: '1.21.8' });
  assert.equal(calls[0].searchParams.get('index'), 'relevance');
  assert.ok(!calls[0].searchParams.get('facets').includes('environment'));
});

test('people opening the page together share one request, and later ones use the kept list', async () => {
  const lists = await Promise.all([1, 2, 3].map(() => popularContent.popular({ kind: 'modpack' })));
  assert.equal(calls.length, 1);
  assert.deepEqual(lists[1], lists[0]);
  db.run('DELETE FROM api_cache'); // so only the memory can answer
  await popularContent.popular({ kind: 'modpack' });
  assert.equal(calls.length, 1);
  await popularContent.popular({ kind: 'mod', loader: 'fabric' });
  assert.equal(calls.length, 2, 'another kind is another list');
});

test('an unreachable platform is an empty list, asked again only after a minute; an old list outlives it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  answer = () => {
    throw new TypeError('fetch failed');
  };
  assert.deepEqual(await popularContent.popular({ kind: 'modpack' }), []);
  assert.deepEqual(await popularContent.popular({ kind: 'modpack' }), []);
  assert.equal(calls.length, 1);

  answer = () => ({ hits: [hit('back')] });
  t.mock.timers.tick(61 * 1000);
  assert.equal((await popularContent.popular({ kind: 'modpack' }))[0].ref, 'back');

  answer = () => {
    throw new TypeError('fetch failed');
  };
  t.mock.timers.tick(4 * 60 * 60 * 1000);
  assert.equal((await popularContent.popular({ kind: 'modpack' }))[0].ref, 'back');
  assert.equal(calls.length, 3);
});

test('CurseForge is only asked with a key, by total downloads', async () => {
  assert.deepEqual(await popularContent.popular({ platform: 'curseforge', kind: 'modpack' }), []);
  assert.equal(calls.length, 0);
  apiKeys.setKey('curseforge', 'k'.repeat(40));
  try {
    answer = () => ({ data: [{ id: 5, slug: 'atm', name: 'ATM', summary: 's', downloadCount: 3 }] });
    const items = await popularContent.popular({ platform: 'curseforge', kind: 'modpack' });
    assert.equal(items[0].ref, 'atm');
    assert.equal(calls[0].searchParams.get('sortField'), '6');
    assert.equal(calls[0].searchParams.get('classId'), '4471');
  } finally {
    apiKeys.deleteKey('curseforge');
  }
});

test('the routes answer 200 with an empty list when the platform is down, and check their input', async () => {
  const cookie = await app.adminCookie();
  answer = () => {
    throw new TypeError('fetch failed');
  };
  for (const url of ['/api/packs/popular', '/api/mods/popular?kind=plugin&loader=paper&mc=1.21.8']) {
    const r = await app.req('GET', url, { cookie });
    assert.equal(r.status, 200, url);
    assert.deepEqual(r.json, { ok: true, results: [] });
  }
  assert.equal((await app.req('GET', '/api/mods/popular?loader=bedrock', { cookie })).status, 400);
  assert.equal((await app.req('GET', '/api/mods/popular?mc=%3Cx%3E', { cookie })).status, 400);
  const page = await app.req('GET', '/modpacks', { cookie });
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('id="packs-popular-wrap"'));
});
