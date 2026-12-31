'use strict';

// What a "Delete Selected" beside a searchable list works on
// (public/js/lib/picks.js): never a row the search hides.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const browserModule = require('./helpers/browserModule');

const picks = async () => (await browserModule('picks')).createPicks();

test('a pick the search hides does not count, and comes back with its row', async () => {
  const picked = await picks();
  for (const id of ['1', '2', '3']) picked.set(id, `crash-${id}.txt`, true);
  assert.deepEqual(picked.among(['2', '4']), { chosen: [['2', 'crash-2.txt']], all: false, some: true });
  assert.deepEqual(picked.among(['4']), { chosen: [], all: false, some: false });
  assert.equal(picked.among(['1', '2', '3', '4']).chosen.length, 3);
});

test('"all" means every listed row, and an empty list has none', async () => {
  const picked = await picks();
  picked.set('1', 'a', true);
  picked.set('2', 'b', true);
  assert.deepEqual(
    [picked.among(['1', '2']).all, picked.among(['1']).all, picked.among([]).all, picked.among(['1', '3']).all],
    [true, true, false, false]
  );
  picked.set('2', 'b', false);
  assert.equal(picked.has('2'), false);
  picked.clear();
  assert.equal(picked.among(['1']).some, false);
});
