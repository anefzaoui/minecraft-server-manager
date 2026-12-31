'use strict';

// What the Settings page makes of the panel's answers while the panel is replaced
// (public/js/lib/panelUpdateStatus.js). This file runs that browser module itself.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/** @type {any} */
let lib;
test.before(async () => {
  const src = fs.readFileSync(path.join(__dirname, '../public/js/lib/panelUpdateStatus.js'), 'utf8');
  lib = await import(`data:text/javascript,${encodeURIComponent(src)}`);
});

const seen = { version: '2.0.0', current: '1.0.0' };
const read = (answer, more = {}) => lib.readAnswer(answer, { ...seen, ...more });
const old = (more) => ({ version: '1.0.0', update: null, result: null, preparing: false, ...more });

test('only a panel that says nothing is going on and nothing came of it means that it failed', () => {
  assert.deepEqual(read(old()), { stopped: true });
  const going = [
    null,
    'other',
    old({ preparing: true }),
    old({ update: { phase: 'creating', ended: false } }),
    old({ update: { phase: 'undone', ended: true } }),
    old({ result: { worked: false } }),
    { version: '2.0.0', update: { phase: 'waiting', ended: false }, result: null },
    { version: '2.0.0', update: null, result: null },
    { version: '2.0.0', update: null, result: { worked: true } },
  ];
  for (const answer of going) assert.ok(!read(answer).stopped, JSON.stringify(answer));
});

test('the page loads again once there is a result, or a panel that does not know it', () => {
  assert.equal(read(old({ result: { worked: false } })).reload, true);
  assert.equal(read({ version: '2.0.0', update: null, result: { worked: true } }).reload, true);
  assert.ok(!read('other', { odd: 1 }).reload, 'once is what a stopping panel does');
  assert.equal(read('other', { odd: 3 }).reload, true, 'signed out by the snapshot from before');
  assert.equal(read('other', { odd: 1, wasAway: true }).reload, true);
});

test('each moment has its own words', () => {
  const on = (version, phase, more) => read({ version, update: { phase, ended: false }, result: null }, more).say;
  assert.equal(read(null).say, 'The panel is restarting…');
  assert.equal(read(old({ preparing: true })).say, 'Preparing version 2.0.0…');
  assert.equal(on('1.0.0', 'creating'), 'The panel is about to restart…');
  assert.equal(on('2.0.0', 'waiting'), 'Version 2.0.0 has started. Checking that it works…');
  assert.equal(on('1.0.0', 'undoing'), 'Bringing the old version back…');
  assert.equal(on('1.0.0', 'waiting', { wasAway: true }), 'Bringing the old version back…');
});
