'use strict';

// How much memory a container gets around its Java heap: 50% more, and never less than
// 1 GB more. A 1 GB server with 512 MB of room was killed during its first start.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = require('./helpers/app');
const db = require('../src/db');
const config = require('../src/config');
const servers = require('../src/services/servers');
const settings = require('../src/services/settings');
const blueprints = require('../src/blueprints');
const containers = require('../src/docker/containers');
const images = require('../src/docker/images');
const { containerLimitFor, blueprintLimit } = require('../src/utils/memoryRoom');

let cookie;
test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
});
test.after(() => app.stop());
test.afterEach(() => settings.resetDefaults());

test('the limit is 50% above the heap, and at least 1 GB above it', () => {
  const pairs = [512, 1024, 1536, 2048, 2560, 4096, 8192, 262144].map((heap) => [heap, containerLimitFor(heap)]);
  assert.deepEqual(pairs, [
    [512, 1536],
    [1024, 2048],
    [1536, 2560],
    [2048, 3072],
    [2560, 4096],
    [4096, 6144],
    [8192, 12288],
    [262144, 393216],
  ]);
});

test('the panel defaults follow it, also when only the heap was saved', () => {
  assert.equal(config.defaults.containerMemoryMb, containerLimitFor(config.defaults.heapMb));
  assert.equal(settings.setDefaults({ heapMb: 1024 }).containerMemoryMb, 2048);
  assert.equal(settings.setDefaults({ containerMemoryMb: 1536 }).containerMemoryMb, 1536, 'a saved limit stays');
});

test('a new server: a named limit stays, a missing one follows the heap', async (t) => {
  const made = [];
  t.mock.method(require('../src/services/scheduler'), 'createSchedule', () => {});
  t.mock.method(images, 'ensureImage', async () => {});
  t.mock.method(images, 'ensureRecentImage', async () => {});
  t.mock.method(containers, 'publishedHostPorts', async () => new Set());
  t.mock.method(containers, 'inspectStatus', async () => ({ exists: false, status: 'stopped' }));
  t.mock.method(containers, 'createContainer', async (spec) => (made.push(spec.resources.memoryMb), 'c_1'));
  t.mock.method(require('../src/services/ports'), 'probe', async () => true);
  settings.setDefaults({ heapMb: 4096, containerMemoryMb: 5120 });
  const limits = [];
  for (const memory of [
    { heapMb: 1024 },
    { heapMb: 16384 },
    { heapMb: 1024, containerMemoryMb: 1536 },
    {},
    { containerMemoryMb: 9216 },
  ]) {
    const input = { name: 'Room', type: 'VANILLA', mcVersion: '1.21.8', ...memory };
    const { id } = await servers.createServer(input);
    const row = db.get('SELECT heap_mb, container_memory_mb FROM servers WHERE id = ?', id);
    limits.push([row.heap_mb, row.container_memory_mb]);
    // The preview in the wizard names the same number.
    assert.equal(servers.previewCreateSpec(input).resources.memoryMb, row.container_memory_mb);
  }
  assert.deepEqual(limits, [
    [1024, 2048],
    [16384, 24576],
    [1024, 1536],
    [4096, 5120],
    [4096, 9216],
  ]);
  assert.deepEqual(
    made,
    limits.map(([, limit]) => limit)
  );
});

test('a server from a blueprint gets room too, and a limit somebody chose stays', async (t) => {
  assert.equal(blueprintLimit({ heapMb: 1024, containerMemoryMb: 1536 }), 2048, 'the old automatic number');
  assert.equal(blueprintLimit({ heapMb: 8192, containerMemoryMb: 12288 }), 12288);
  assert.equal(blueprintLimit({ heapMb: 8192, containerMemoryMb: 9216 }), 9216);
  const asked = [];
  t.mock.method(servers, 'createServer', async ({ heapMb, containerMemoryMb }) => {
    asked.push([heapMb, containerMemoryMb]);
    throw new Error('stop here');
  });
  const id = app.seedServer('srv_room');
  db.run('UPDATE servers SET heap_mb = 1024, container_memory_mb = 1536 WHERE id = ?', id);
  const made = await blueprints.exportBlueprint(id);
  for (const own of [{}, { heapMb: 6144 }, { heapMb: 2048, containerMemoryMb: 2560 }]) {
    await assert.rejects(blueprints.importBlueprint(made.id, { name: 'Copy', ...own }), /stop here/);
  }
  // Without a limit, creating the server works one out for the heap.
  assert.deepEqual(asked, [
    [1024, 2048],
    [6144, undefined],
    [2048, 2560],
  ]);
});

test('a server that exists keeps its limit, and its settings page hints when the room is small', async () => {
  const id = app.seedServer('srv_small');
  db.run('UPDATE servers SET heap_mb = 1024, container_memory_mb = 1536 WHERE id = ?', id);
  const page = await app.req('GET', `/servers/${id}/settings`, { cookie });
  assert.match(page.text, /id="st-headroom" data-min-room="1024"/);
  assert.equal(db.get('SELECT container_memory_mb AS mb FROM servers WHERE id = ?', id).mb, 1536);

  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'lib', 'memoryHint.js'), 'utf8');
  const { memoryHint } = await import(`data:text/javascript,${encodeURIComponent(src)}`);
  const hint = (heapMb, limitMb) => memoryHint({ heapMb, limitMb, minRoomMb: 1024 });
  assert.equal(hint(1024, 1024).kind, 'danger');
  assert.equal(hint(1024, 1536).kind, 'warn');
  assert.match(hint(1024, 1536).text, /only 512 MB above.*aim for 2048 MB or more/);
  assert.equal(hint(8192, 9216).kind, 'warn', '25% is still the least for a large heap');
  assert.equal(hint(8192, 10240).kind, 'ok');
  // Whatever the panel picks by itself is never called tight.
  for (let heap = 512; heap <= 16384; heap += 512) assert.equal(hint(heap, containerLimitFor(heap)).kind, 'ok');
});
