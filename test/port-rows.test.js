'use strict';

// Issue #123: an extra port on both TCP and UDP is one row on the page and two
// stored entries. This file runs the browser module itself.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
require('./helpers/env');
const { portBindings } = require('../src/docker/containers');

/** @type {any} */
let lib;
test.before(async () => {
  // A .js file in a CommonJS package: a data: URL makes Node parse it as ESM.
  const src = fs.readFileSync(path.join(__dirname, '../public/js/lib/portRows.js'), 'utf8');
  lib = await import(`data:text/javascript,${encodeURIComponent(src)}`);
});

const GEYSER = { hostPort: 19132, containerPort: 19132, label: 'Geyser' };
const BOTH = [
  { ...GEYSER, protocol: 'tcp' },
  { ...GEYSER, protocol: 'udp' },
];

test('a row on both protocols is stored as two entries and read back as one row', () => {
  const entries = lib.splitPortRow({ ...GEYSER, protocol: 'both' });
  assert.deepEqual(entries, BOTH);
  assert.deepEqual(lib.joinPortRows(entries), [{ ...GEYSER, protocol: 'both' }]);
  assert.deepEqual(BOTH[0].protocol, 'tcp', 'the stored entries are left as they were');
});

test('entries that differ in anything but the protocol stay separate rows', () => {
  const others = [
    { ...GEYSER, protocol: 'tcp' },
    { ...GEYSER, protocol: 'udp', containerPort: 19133 },
    { ...GEYSER, protocol: 'udp', label: 'Other' },
    { ...GEYSER, protocol: 'tcp' },
  ];
  assert.deepEqual(lib.joinPortRows(others), others);
  assert.deepEqual(lib.joinPortRows(undefined), []);
  assert.deepEqual(lib.splitPortRow(others[0]), [others[0]]);
});

test('Docker gets a binding for each protocol', () => {
  const extra = BOTH.map((p) => ({ container: `${p.containerPort}/${p.protocol}`, host: p.hostPort, public: true }));
  const bindings = portBindings({ game: 25565, rcon: 26565 }, extra, '');
  assert.deepEqual(bindings['19132/tcp'], [{ HostPort: '19132' }]);
  assert.deepEqual(bindings['19132/udp'], [{ HostPort: '19132' }]);
});
