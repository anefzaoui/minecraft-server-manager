'use strict';

// The number on the task list in the top bar (public/js/lib/taskBadge.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const browserModule = require('./helpers/browserModule');

test('the badge counts what runs and what failed unseen, never what finished', async () => {
  const { taskBadge } = await browserModule('taskBadge');
  const task = (id, state) => ({ id, state });
  const count = (tasks, seen = []) => taskBadge(tasks, new Set(seen)).count;
  assert.equal(count([task('a', 'done'), task('b', 'done')]), 0);
  assert.equal(count([task('a', 'done'), task('b', 'running')]), 1);
  assert.equal(count([task('a', 'failed'), task('b', 'running')]), 2);
  assert.equal(count([task('a', 'failed'), task('b', 'failed')], ['a']), 1);
  assert.equal(taskBadge([task('a', 'failed')], new Set()).label, 'Background tasks: 1 failed');
  assert.equal(taskBadge([task('a', 'done')], new Set()).label, 'Background tasks');
});
