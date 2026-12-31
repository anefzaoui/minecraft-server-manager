'use strict';

// Where a line may end in a long file name or version (the `breakable` helper).

const test = require('node:test');
const assert = require('node:assert/strict');
const { nameParts } = require('../src/utils/nameParts');

test('a long name ends its line between words, and its ending stays whole', () => {
  assert.deepEqual(nameParts('smp-2026-12-31-scheduled.zip'), ['smp-', '2026-', '12-', '31-', 'scheduled.zip']);
  assert.deepEqual(nameParts('21.8.9+fabric-1.21.8'), ['21.8.9+', 'fabric-', '1.21.8']);
  assert.deepEqual(nameParts('my_world.old.tar'), ['my_', 'world.', 'old.tar']);
  assert.deepEqual(nameParts('ends-'), ['ends-']);
  assert.equal(nameParts('a_b-c+d.e.f').join(''), 'a_b-c+d.e.f');
});
