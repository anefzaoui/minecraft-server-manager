'use strict';

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { waitingOn, unansweredThreads, mergeState } = require('../scripts/lib/sweep');

const by = (login, at, extra = {}) => ({ author: login && { login }, createdAt: `2026-01-${at}T00:00:00Z`, ...extra });
const issue = (author, comments = [], extra = {}) => ({
  ...by(author, '01'),
  state: 'OPEN',
  comments: { nodes: comments },
  ...extra,
});

test('an item waits when somebody else spoke last', () => {
  assert.equal(waitingOn(issue('ann'), 'me').what, 'opened');
  assert.equal(waitingOn(issue('ann', [by('me', '02')]), 'me'), null);
  assert.equal(waitingOn(issue('me', [by('ann', '02')]), 'me').who, 'ann');
  assert.equal(waitingOn(issue('me'), 'me'), null);
});

test('a bot neither waits nor hides who does, and a deleted account still waits', () => {
  assert.equal(waitingOn(issue('ann', [by('ci[bot]', '03')]), 'me').who, 'ann');
  assert.equal(waitingOn(issue('ann', [by('me', '02'), by('ci[bot]', '03')]), 'me'), null);
  assert.equal(waitingOn(issue(null), 'me').who, 'ghost');
});

test('a contributor who answers a review with commits alone is waiting', () => {
  const pushed = (date) => ({ commits: { nodes: [{ commit: { committedDate: `2026-01-${date}T00:00:00Z` } }] } });
  assert.equal(waitingOn(issue('ann', [by('me', '02')], pushed('03')), 'me').what, 'commit');
  assert.equal(waitingOn(issue('ann', [by('me', '04')], pushed('03')), 'me'), null);
  assert.equal(waitingOn(issue('me', [], pushed('03')), 'me'), null);
  assert.equal(waitingOn(issue('ann', [by('me', '02')], { ...pushed('03'), state: 'MERGED' }), 'me'), null);
});

test('a review counts as a word, and an open review thread waits under a newer comment', () => {
  const review = { reviews: { nodes: [{ author: { login: 'me' }, submittedAt: '2026-01-05T00:00:00Z' }] } };
  assert.equal(waitingOn(issue('ann', [by('ann', '02')], review), 'me'), null);
  const thread = (isResolved) => ({
    reviewThreads: { nodes: [{ isResolved, comments: { nodes: [by('ann', '03')] } }] },
  });
  assert.equal(waitingOn(issue('ann', [by('me', '04')], thread(false)), 'me').what, 'open review thread');
  assert.equal(waitingOn(issue('ann', [by('me', '04')], thread(true)), 'me'), null);
});

test('every discussion thread is a conversation of its own', () => {
  const comment = (login, at, replies = []) => by(login, at, { replies: { nodes: replies } });
  const talk = (comments) => ({ ...by('ann', '01'), comments: { nodes: comments } });
  assert.deepEqual(
    unansweredThreads(talk([]), 'me').map((w) => w.what),
    ['opened']
  );
  const mixed = talk([comment('ann', '02', [by('me', '03')]), comment('bob', '04'), comment('me', '05')]);
  assert.deepEqual(
    unansweredThreads(mixed, 'me').map((w) => w.who),
    ['bob']
  );
  assert.deepEqual(
    unansweredThreads(talk([comment('me', '02', [by('ann', '03')])]), 'me').map((w) => w.what),
    ['reply']
  );
});

test('the merge board puts what can be merged first', () => {
  const pull = (ci, extra = {}) => ({
    ...issue('ann'),
    commits: { nodes: [{ commit: { statusCheckRollup: ci && { state: ci } } }] },
    ...extra,
  });
  assert.equal(mergeState(pull('SUCCESS', { comments: { nodes: [by('me', '02')] } }), 'me').label, 'green, seen');
  assert.equal(mergeState(pull('SUCCESS'), 'me').label, 'green, new');
  assert.equal(mergeState(pull(null), 'me').label, 'no CI yet');
  assert.equal(mergeState(pull('FAILURE'), 'me').label, 'CI failed');
  assert.equal(mergeState(pull('SUCCESS', { mergeable: 'CONFLICTING' }), 'me').label, 'conflicts');
  assert.equal(mergeState(pull('SUCCESS', { isDraft: true }), 'me').label, 'draft');
});
