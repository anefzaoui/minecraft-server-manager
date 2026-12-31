'use strict';

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const browserModule = require('./helpers/browserModule');

const lib = () => browserModule('placement');
const at = (left, top, width = 40, height = 30) => ({ left, top, right: left + width, bottom: top + height });
const VIEW = { width: 400, height: 600 };

const covers = (p, box, a) =>
  p.left < a.right &&
  p.left + box.width > a.left &&
  p.top < a.bottom &&
  p.top + Math.min(box.height, p.maxHeight) > a.top;
const inside = (p, box) =>
  p.left >= 0 &&
  p.top >= 0 &&
  p.left + box.width <= VIEW.width &&
  p.top + Math.min(box.height, p.maxHeight) <= VIEW.height;

test('a box goes on the wanted side, and on the other one when it does not fit there', async () => {
  const { placeBox } = await lib();
  const box = { width: 100, height: 200 };
  assert.deepEqual(placeBox(at(50, 100), box, VIEW), { side: 'bottom', left: 50, top: 134, maxHeight: 458 });
  assert.equal(placeBox(at(50, 500), box, VIEW).side, 'top');
  assert.equal(placeBox(at(50, 500), box, VIEW).top, 296);
  assert.equal(placeBox(at(50, 10), box, VIEW, { side: 'top' }).side, 'bottom');
});

test('a box too tall for both sides takes the roomier one and gets a height to scroll in', async () => {
  const { placeBox } = await lib();
  const p = placeBox(at(50, 200), { width: 100, height: 900 }, VIEW);
  assert.equal(p.side, 'bottom');
  assert.equal(p.maxHeight, 600 - 230 - 4 - 8);
});

test('start, center and end line up with the anchor', async () => {
  const { placeBox } = await lib();
  const box = { width: 100, height: 50 };
  assert.equal(placeBox(at(200, 100), box, VIEW, { align: 'start' }).left, 200);
  assert.equal(placeBox(at(200, 100), box, VIEW, { align: 'center' }).left, 170);
  assert.equal(placeBox(at(200, 100), box, VIEW, { align: 'end' }).left, 140);
});

test('wherever the anchor is, the box stays in the window and off the anchor', async () => {
  const { placeBox } = await lib();
  for (const align of ['start', 'center', 'end']) {
    for (let left = 0; left <= 360; left += 40) {
      for (let top = 0; top <= 570; top += 30) {
        for (const box of [
          { width: 250, height: 60 },
          { width: 90, height: 420 },
        ]) {
          const a = at(left, top);
          const p = placeBox(a, box, VIEW, { align, side: 'top', sides: true, gap: 8, margin: 4 });
          assert.ok(inside(p, box), `inside: ${JSON.stringify({ a, box, p })}`);
          assert.ok(!covers(p, box, a), `off the anchor: ${JSON.stringify({ a, box, p })}`);
        }
      }
    }
  }
});

test('with sides, a tall box goes beside an anchor that has no room above or below', async () => {
  const { placeBox } = await lib();
  const p = placeBox(at(20, 280), { width: 120, height: 400 }, VIEW, { sides: true });
  assert.equal(p.side, 'right');
  assert.equal(p.left, 64);
});
