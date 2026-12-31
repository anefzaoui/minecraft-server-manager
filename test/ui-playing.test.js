'use strict';

// What the power buttons ask, and when (public/js/lib/playing.js).

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const browserModule = require('./helpers/browserModule');

const lib = () => browserModule('playing');

test('an empty server is stopped, restarted and rebuilt without a question', async () => {
  const { powerQuestion } = await lib();
  for (const action of ['start', 'stop', 'restart', 'recreate', 'constructor']) {
    assert.equal(powerQuestion(action, 'Survival', 0), null, action);
  }
});

test('with people playing it asks, and says how many', async () => {
  const { powerQuestion } = await lib();
  const stop = powerQuestion('stop', 'Survival', 7);
  assert.equal(stop.title, 'Stop Survival?');
  assert.equal(stop.message, '7 people are playing. They will be disconnected.');
  assert.equal(stop.confirmLabel, 'Stop');
  assert.match(powerQuestion('restart', 'Survival', 1).message, /^1 person is playing\. /);
  assert.equal(powerQuestion('recreate', 'Survival', 2).confirmLabel, 'Rebuild');
  assert.equal(powerQuestion('start', 'Survival', 2), null);
});

test('a force stop always asks, and names the players when there are some', async () => {
  const { powerQuestion } = await lib();
  assert.match(powerQuestion('kill', 'Survival', 0).message, /^A force stop skips/);
  assert.match(powerQuestion('kill', 'Survival', 3).message, /^3 people are playing\. A force stop skips/);
});

test("the number is the panel's own live one, and 0 when it can't say", async (t) => {
  const { playingNow } = await lib();
  let answer = { servers: { srv_a: { players: { online: 4 } }, srv_b: { players: null } } };
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, '/api/servers/live');
    if (!answer) throw new Error('offline');
    return { json: async () => answer };
  });
  assert.equal(await playingNow('srv_a'), 4);
  assert.equal(await playingNow('srv_b'), 0);
  assert.equal(await playingNow('srv_c'), 0);
  answer.servers.srv_d = { players: { online: 3 } };
  assert.equal(await playingNow('srv_a', 'srv_b', 'srv_d'), 7, 'several servers together');
  answer = null;
  assert.equal(await playingNow('srv_a'), 0);
});
