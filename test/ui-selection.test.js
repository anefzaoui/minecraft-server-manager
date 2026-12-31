'use strict';

// Ticking rows of a list that can be searched (public/js/lib/selection.js):
// what the page then deletes, moves or zips is never a row the search hides.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const browserModule = require('./helpers/browserModule');

/** The little of a table the module asks for: rows with one box each. */
function fakeTable(names) {
  const rows = names.map((name) => {
    const box = { checked: false };
    return { name, box, querySelector: () => box };
  });
  return { rows, querySelectorAll: () => rows, addEventListener() {} };
}

async function setup(names, pageSize = names.length) {
  const { createSelection } = await browserModule('selection');
  const table = fakeTable(names);
  let listed = table.rows;
  let page = 0;
  let press;
  const all = { addEventListener: (_type, fn) => (press = fn) };
  let count = 0;
  let more;
  const selection = createSelection({
    table,
    row: 'tr',
    box: 'input',
    all: [all],
    listed: () => listed,
    shown: () => listed.slice(page * pageSize, (page + 1) * pageSize),
    onChange: (n, rest) => {
      count = n;
      more = rest;
    },
  });
  return {
    table,
    all,
    selection,
    count: () => count,
    more: () => more,
    goTo(n) {
      page = n;
      selection.update();
    },
    names: () => selection.rows().map((r) => r.name),
    search(fn) {
      listed = table.rows.filter((r) => fn(r.name));
      selection.update();
    },
    pressAll(on) {
      all.checked = on;
      press();
    },
  };
}

test('Select All takes only the rows the search leaves', async () => {
  const page = await setup(['a.yml', 'b.yml', 'c.txt']);
  page.search((n) => n.endsWith('.yml'));
  page.pressAll(true);
  assert.deepEqual(page.names(), ['a.yml', 'b.yml']);
  assert.equal(page.table.rows[2].box.checked, false);
  assert.equal(page.all.checked, true);
});

test('a ticked row the search hides is not returned or counted, and comes back with the search gone', async () => {
  const page = await setup(['a.yml', 'b.yml', 'c.txt']);
  page.selection.set([page.table.rows[0], page.table.rows[2]]);
  assert.equal(page.count(), 2);
  page.search((n) => n.endsWith('.txt'));
  assert.deepEqual(page.names(), ['c.txt']);
  assert.equal(page.count(), 1);
  page.search(() => true);
  assert.deepEqual(page.names(), ['a.yml', 'c.txt']);
  assert.equal(page.all.indeterminate, true);
});

test('clearing the selection also clears what the search hides', async () => {
  const page = await setup(['a.yml', 'b.yml', 'c.txt']);
  page.selection.set(page.table.rows);
  page.search((n) => n === 'c.txt');
  page.selection.set([]);
  page.search(() => true);
  assert.deepEqual(page.names(), []);
});

test('the box takes this page only, and everything is a choice of its own', async () => {
  const page = await setup(['a', 'b', 'c', 'd', 'e'], 2);
  page.pressAll(true);
  assert.deepEqual(page.names(), ['a', 'b']);
  assert.deepEqual([page.more().elsewhere, page.more().offer], [0, 5]);
  page.selection.setAll();
  assert.equal(page.count(), 5);
  assert.deepEqual([page.more().elsewhere, page.more().offer], [3, 0]);
});

test('a selection stays on the next page, which counts it and only unticks its own rows', async () => {
  const page = await setup(['a', 'b', 'c', 'd', 'e'], 2);
  page.pressAll(true);
  page.goTo(1);
  assert.equal(page.all.checked, false);
  assert.deepEqual([page.count(), page.more().elsewhere], [2, 2]);
  page.pressAll(true);
  assert.deepEqual(page.names(), ['a', 'b', 'c', 'd']);
  page.pressAll(false);
  assert.deepEqual(page.names(), ['a', 'b']);
});

test('with a search, everything means all that match', async () => {
  const page = await setup(['a.yml', 'b.yml', 'c.yml', 'd.txt'], 2);
  page.search((n) => n.endsWith('.yml'));
  page.selection.setAll();
  assert.deepEqual(page.names(), ['a.yml', 'b.yml', 'c.yml']);
  assert.equal(page.table.rows[3].box.checked, false);
});
