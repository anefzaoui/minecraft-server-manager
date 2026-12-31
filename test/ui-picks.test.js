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
  const { chosen, all, some } = picked.among(['2', '4']);
  assert.deepEqual({ chosen, all, some }, { chosen: [['2', 'crash-2.txt']], all: false, some: true });
  assert.deepEqual([picked.among(['4']).chosen, picked.among(['4']).some], [[], false]);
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

test('with pages, the box speaks for this page, and the rest is counted and offered', async () => {
  const picked = await picks();
  const listed = ['1', '2', '3', '4', '5'];
  for (const id of ['1', '2']) picked.set(id, id, true);
  const first = picked.among(listed, ['1', '2']);
  assert.deepEqual([first.all, first.some, first.elsewhere, first.offer], [true, false, 0, 5]);
  const second = picked.among(listed, ['3', '4']);
  assert.deepEqual([second.all, second.some, second.elsewhere, second.offer], [false, false, 2, 0]);
  assert.equal(second.chosen.length, 2);
  for (const id of listed) picked.set(id, id, true);
  assert.deepEqual([picked.among(listed, ['1', '2']).elsewhere, picked.among(listed, ['1', '2']).offer], [3, 0]);
});

test('the box says that it takes a page when there are more', async () => {
  const { boxLabel } = await browserModule('picks');
  assert.deepEqual(
    [boxLabel(76, 50), boxLabel(21, 21), boxLabel(0, 0)],
    ['Select This Page', 'Select All', 'Select All']
  );
});

test('a dialog names the rows on other pages, and says nothing when there are none', async () => {
  const { elsewhereNote } = await browserModule('picks');
  assert.equal(elsewhereNote(0), '');
  assert.match(elsewhereNote(1), /^1 of them is on/);
  assert.match(elsewhereNote(81), /^81 of them are on/);
});
