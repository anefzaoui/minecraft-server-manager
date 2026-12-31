'use strict';

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const browserModule = require('./helpers/browserModule');

const lib = () => browserModule('lightboxMath');
const PICTURE = { width: 400, height: 200 };
const STAGE = { width: 500, height: 500 };
const START = { scale: 1, x: 0, y: 0 };

test('zooming keeps the point under the pointer where it is', async () => {
  const { zoomAt } = await lib();
  const point = { x: 100, y: 40 };
  const v = zoomAt(START, 4, point, PICTURE, STAGE);
  assert.equal(v.scale, 4);
  // The picture's own point under the pointer before and after.
  assert.equal((point.x - v.x) / v.scale, point.x);
  assert.equal((point.y - v.y) / v.scale, point.y);
});

test('the zoom has ends, and a picture can not be pushed out of the stage', async () => {
  const { zoomAt, clampView, MAX_SCALE } = await lib();
  assert.equal(zoomAt(START, 99, { x: 0, y: 0 }, PICTURE, STAGE).scale, MAX_SCALE);
  assert.deepEqual(zoomAt({ scale: 3, x: 200, y: 0 }, 0.2, { x: 9, y: 9 }, PICTURE, STAGE), START);
  assert.deepEqual(clampView({ scale: 2, x: 900, y: -900 }, PICTURE, STAGE), { scale: 2, x: 150, y: 0 });
});

test('a swipe is read by its direction, length and speed', async () => {
  const { swipeMeaning } = await lib();
  assert.equal(swipeMeaning(-120, 10, 500), 'next');
  assert.equal(swipeMeaning(120, -10, 500), 'previous');
  assert.equal(swipeMeaning(-60, 5, 500), '');
  assert.equal(swipeMeaning(-60, 5, 120), 'next');
  assert.equal(swipeMeaning(10, 130, 400), 'close');
  assert.equal(swipeMeaning(10, -130, 400), '');
  assert.equal(swipeMeaning(100, 95, 200), '');
});
