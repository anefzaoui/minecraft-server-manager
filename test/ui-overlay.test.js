'use strict';

// One click, one key: only the layer on top reacts (public/js/lib/overlay.js).
// The module only needs a document that keeps its listeners.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const browserModule = require('./helpers/browserModule');

const heard = {};
/** @type {any} */
let overlay;
test.before(async () => {
  /** @type {any} */ (globalThis).document = {
    addEventListener: (type, fn) => {
      heard[type] = fn;
    },
  };
  overlay = await browserModule('overlay');
});
test.after(() => {
  delete (/** @type {any} */ (globalThis).document);
});

const element = () => {
  const el = { contains: (other) => other === el, querySelectorAll: () => [] };
  return el;
};
const outside = {};

test('a click outside closes the list on top and leaves the dialog under it', () => {
  const dialog = element();
  const list = element();
  const popDialog = overlay.pushLayer({ el: dialog, trap: true });
  let closed = 0;
  const popList = overlay.pushLayer({
    el: list,
    onOutside: () => {
      closed += 1;
      popList();
    },
  });
  // The press: the list closes. The dialog is on top when the click arrives, but the press wasn't on it.
  heard.pointerdown({ target: outside });
  assert.equal(closed, 1);
  assert.equal(overlay.isTopLayer(dialog), true);
  assert.equal(overlay.wasPressedOn(dialog), false);
  // The next press is the dialog's own.
  heard.pointerdown({ target: outside });
  assert.equal(overlay.wasPressedOn(dialog), true);
  assert.equal(closed, 1);
  popDialog();
  heard.pointerdown({ target: outside });
  assert.equal(overlay.wasPressedOn(dialog), false);
});

test('Tab in a list with nothing to move to is handed to the list', () => {
  let tabs = 0;
  const pop = overlay.pushLayer({ el: element(), trap: true, onTab: () => (tabs += 1) });
  let prevented = 0;
  heard.keydown({ key: 'Tab', preventDefault: () => (prevented += 1) });
  assert.deepEqual([tabs, prevented], [1, 1]);
  pop();
  heard.keydown({ key: 'Tab', preventDefault: () => (prevented += 1) });
  assert.deepEqual([tabs, prevented], [1, 1]);
});
