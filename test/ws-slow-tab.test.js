'use strict';

// A browser tab that can't keep up with the live console (issue #122). The panel
// holds the unsent part of the log in memory per tab, so a tab that stops reading
// is dropped: at once above a hard ceiling, or after a grace period above a lower
// mark, checked on a timer too because a burst can be followed by silence. The
// tab is told why when it comes back. A tab that keeps up is never dropped.

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { PassThrough } = require('node:stream');
const WebSocket = require('ws');
const app = require('./helpers/app');

// Stand in for Docker before src/ws binds these functions.
/** @type {PassThrough[]} */
const logStreams = [];
require('../src/docker/logs').followLogs = async () => {
  const stream = new PassThrough();
  logStreams.push(stream);
  return { stream, stop: () => stream.destroy() };
};
/** @type {(sample: object) => void} */
let pushSample = () => {};
require('../src/docker/stats').statsStream = async (_serverId, onSample) => {
  pushSample = onSample;
  return () => {};
};

const { attachWebSockets, subscribeConsole } = require('../src/ws');

const MB = 1024 * 1024;
const CEILING = 16 * MB;
const SERVER = 'srv_slow_tab';
let cookie;
let wss;
let base;
/** @type {WebSocket[]} */
const opened = [];

test.before(async () => {
  base = (await app.start()).replace('http', 'ws');
  wss = attachWebSockets(app.httpServer());
  cookie = await app.adminCookie();
  app.seedServer(SERVER);
});
test.after(async () => {
  // A failed test leaves its sockets open, and they would keep this process alive.
  for (const socket of [...opened, ...wss.clients]) socket.terminate();
  await app.stop();
});

/** Open a socket and collect its messages; `next()` resolves with the next unread one. */
async function open(path) {
  const ws = new WebSocket(`${base}${path}`, { headers: { Cookie: cookie } });
  opened.push(ws);
  const queue = [];
  let wake = () => {};
  ws.on('message', (raw) => {
    queue.push(JSON.parse(raw.toString()));
    wake();
  });
  const before = new Set(wss.clients);
  await once(ws, 'open');
  const serverSide = [...wss.clients].find((c) => !before.has(c));
  const next = async () => {
    while (!queue.length) await new Promise((r) => (wake = () => r(undefined)));
    return queue.shift();
  };
  return { ws, serverSide, next };
}

test('a tab that stops reading is dropped at the ceiling; a tab that keeps up gets every line', async () => {
  const healthy = await open(`/ws/console/${SERVER}?tab=healthytab1`);
  const stuck = await open(`/ws/console/${SERVER}?tab=stucktab001`);
  stuck.ws.on('error', () => {}); // the cut can surface as a reset
  stuck.ws.pause();
  const log = logStreams.at(-1);

  const filler = 'x'.repeat(256 * 1024);
  let peak = 0;
  let dropped = false;
  // One chunk at a time, each read by the healthy tab before the next is written,
  // so that tab is never behind however slow this machine is.
  for (let i = 0; i < 200 && !dropped; i++) {
    log.write(`${i} ${filler}\n`);
    const msg = await healthy.next();
    assert.equal(msg.kind, 'log');
    assert.equal(msg.text.split(' ')[0], String(i));
    dropped = stuck.serverSide.readyState !== WebSocket.OPEN;
    if (!dropped) peak = Math.max(peak, stuck.serverSide.bufferedAmount);
  }
  assert.ok(dropped, `the stuck tab was still open with ${Math.round(peak / MB)} MB waiting for it`);
  assert.ok(peak <= CEILING, `${peak} bytes were held for the stuck tab`);
  assert.equal(healthy.serverSide.readyState, WebSocket.OPEN);

  // The held memory is let go at once, not after a close handshake the tab can't answer.
  if (wss.clients.has(stuck.serverSide)) await once(stuck.serverSide, 'close');
  assert.equal(stuck.serverSide.bufferedAmount, 0);

  // Coming back, the same tab is told why, then gets the recent lines and the live log.
  const back = await open(`/ws/console/${SERVER}?tab=stucktab001`);
  assert.deepEqual(await back.next(), { kind: 'fell-behind' });
  assert.equal((await back.next()).kind, 'log');
  log.write('live again\n');
  assert.deepEqual(await back.next(), { kind: 'log', text: 'live again\n' });
  back.ws.close();
  await once(back.serverSide, 'close');

  // Told once, and only that tab.
  for (const tab of ['stucktab001', 'othertab001']) {
    const again = await open(`/ws/console/${SERVER}?tab=${tab}`);
    assert.equal((await again.next()).kind, 'log', tab);
    again.ws.close();
  }
  healthy.ws.close();
});

test('stats samples are skipped for a socket that is behind, not queued up', async () => {
  const tab = await open(`/ws/stats/${SERVER}`);
  pushSample({ cpuPct: 1 });
  assert.equal((await tab.next()).cpuPct, 1);
  Object.defineProperty(tab.serverSide, 'bufferedAmount', { value: 1 * MB, configurable: true });
  pushSample({ cpuPct: 2 });
  delete tab.serverSide.bufferedAmount; // back to the real getter: caught up
  pushSample({ cpuPct: 3 });
  assert.equal((await tab.next()).cpuPct, 3);
  tab.ws.close();
});

// ---- The rules over time, on a fake clock and a socket whose backlog the test sets ----

/** Subscribe a stand-in socket to a console and record whether it gets dropped. */
function fakeTab(serverId) {
  const tab = { ws: { OPEN: 1, readyState: 1, bufferedAmount: 0 }, drops: 0, reads: 0, unsubscribe: () => {} };
  let backlog = 0;
  Object.defineProperty(tab.ws, 'bufferedAmount', {
    get: () => {
      tab.reads++;
      return backlog;
    },
    set: (v) => {
      backlog = v;
    },
  });
  tab.unsubscribe = subscribeConsole(serverId, {
    ws: tab.ws,
    onLog() {},
    onEnd() {},
    onError() {},
    onDropped() {
      tab.drops++;
      tab.ws.readyState = 3;
    },
  });
  return tab;
}

test('with no new log lines, the timer still drops a tab over the ceiling or over 4 MB for 5 seconds', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const over = fakeTab('srv_quiet');
  const behind = fakeTab('srv_quiet');
  const fine = fakeTab('srv_quiet');
  over.ws.bufferedAmount = CEILING + 1;
  behind.ws.bufferedAmount = 5 * MB;
  fine.ws.bufferedAmount = 3 * MB;

  t.mock.timers.tick(1000);
  assert.deepEqual([over.drops, behind.drops, fine.drops], [1, 0, 0]);
  t.mock.timers.tick(4000);
  assert.equal(behind.drops, 0, 'dropped inside the grace period');
  t.mock.timers.tick(3000);
  assert.equal(behind.drops, 1);
  t.mock.timers.tick(10 * 60_000);
  assert.deepEqual([over.drops, behind.drops, fine.drops], [1, 1, 0], 'dropped once each, the healthy tab never');
  for (const tab of [over, behind, fine]) tab.unsubscribe();
});

test('a tab that keeps catching up is never dropped, and the check stops with the last tab', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const tab = fakeTab('srv_bursty');
  for (let i = 0; i < 50; i++) {
    tab.ws.bufferedAmount = 15 * MB;
    t.mock.timers.tick(3000);
    tab.ws.bufferedAmount = 0;
    t.mock.timers.tick(1000);
  }
  assert.equal(tab.drops, 0);
  tab.unsubscribe();
  const reads = tab.reads;
  t.mock.timers.tick(60_000);
  assert.equal(tab.reads, reads, 'the check kept running with no tab connected');
});
