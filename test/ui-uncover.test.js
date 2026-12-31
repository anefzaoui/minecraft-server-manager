'use strict';

// A field that is wrong has to be seen, or Save looks as if it did nothing
// (public/js/lib/uncover.js). Two things hide one: a closed section, and a
// search over the page's settings, which closes its sections again when cleared.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const browserModule = require('./helpers/browserModule');

/** A field in a section in a section, with the page's search around them. */
function fakePage({ open, searched }) {
  const page = { searched, asked: 0 };
  const outer = { open, parentElement: null };
  const inner = { open, parentElement: outer };
  outer.closest = () => (outer.open ? null : outer);
  inner.closest = () => (inner.open ? outer.closest() : inner);
  outer.parentElement = { closest: () => null };
  const field = {
    closest: () => inner.closest(),
    checkVisibility: () => !page.searched && inner.open && outer.open,
    dispatchEvent(e) {
      assert.equal(e.type, 'msm:uncover');
      assert.equal(e.bubbles, true, 'the page hears it on the form');
      page.asked += 1;
      page.searched = false;
      inner.open = false;
      return true;
    },
  };
  return { page, field };
}

test('a field in closed sections shows without asking the page', async () => {
  const { uncover } = await browserModule('uncover');
  const { page, field } = fakePage({ open: false, searched: false });
  uncover(field);
  assert.equal(field.checkVisibility(), true);
  assert.equal(page.asked, 0, 'a search that hides nothing of it stays');
});

test('a field a search hides shows, although clearing the search closes its section', async () => {
  const { uncover } = await browserModule('uncover');
  const { page, field } = fakePage({ open: true, searched: true });
  uncover(field);
  assert.equal(page.asked, 1);
  assert.equal(field.checkVisibility(), true);
});
