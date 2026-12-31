'use strict';

// The history shows words, never an internal name such as "outside-power".

const h = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const { eventLabel } = require('../src/events/labels');
const { recordEvent } = require('../src/events');

test('event types read as words', () => {
  assert.equal(eventLabel('backup-created'), 'Backup Created');
  assert.equal(eventLabel('api-token-created'), 'API Token Created');
  assert.equal(eventLabel('oom'), 'Out of Memory');
  assert.equal(eventLabel('mc-version-held'), 'Minecraft Version Kept');
  assert.equal(eventLabel('asleep'), 'Fell Asleep');
  assert.equal(eventLabel('constructor'), 'Constructor', "an object's own names are no labels");
  assert.equal(eventLabel(undefined), '');
});

test('Activity shows the words and still filters by the type', async () => {
  await h.start();
  const cookie = await h.adminCookie();
  recordEvent({ type: 'outside-power', summary: 'Start asked for with an API key.' });
  recordEvent({ type: 'tmp-clean', summary: 'Cleaned temporary files.' });
  const all = (await h.req('GET', '/activity', { cookie })).text;
  assert.match(all, /class="badge shrink-0">API or Discord Action</);
  assert.match(all, /<option value="outside-power"\s*>API or Discord Action</);
  assert.doesNotMatch(all, />outside-power</);
  const one = (await h.req('GET', '/activity?type=tmp-clean', { cookie })).text;
  assert.match(one, /<option value="tmp-clean" selected>Temporary Files Cleaned</);
  assert.doesNotMatch(one, /Start asked for/);
  await h.stop();
});
