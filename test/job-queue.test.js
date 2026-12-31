'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const browserModule = require('./helpers/browserModule');

test('what is added while something runs waits, and the end is told once, with what failed', async () => {
  const { jobQueue } = await browserModule('jobQueue');
  const log = [];
  const open = {};
  let ended;
  const end = new Promise((resolve) => (ended = resolve));
  const add = jobQueue({
    run: (name, { at, total }) => {
      log.push(`${name} ${at}/${total}`);
      return new Promise((resolve, reject) => (open[name] = { resolve, reject }));
    },
    onDone: (result) => {
      log.push('end');
      ended(result);
    },
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  add([]);
  add(['a']);
  add(['b', 'c']);
  assert.deepEqual(log, ['a 1/1'], 'one at a time');
  open.a.resolve();
  await tick();
  open.b.reject(new Error('too large'));
  await tick();
  open.c.resolve();
  const { done, failed } = await end;
  assert.deepEqual(log, ['a 1/1', 'b 2/3', 'c 3/3', 'end']);
  assert.deepEqual(done, ['a', 'c']);
  assert.deepEqual(
    failed.map(({ item, error }) => [item, error.message]),
    [['b', 'too large']]
  );

  add(['d']);
  assert.equal(log.at(-1), 'd 1/1', 'a later round counts from one again');
});
