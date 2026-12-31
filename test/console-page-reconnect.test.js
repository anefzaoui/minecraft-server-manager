'use strict';

// The console page's side of issue #122: a tab the panel dropped for falling behind
// comes back by itself, says why in a plain sentence, and keeps its lines above that
// sentence with the recent ones below. Runs the page's own module against a small
// stand-in for the browser.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');

class El {
  constructor() {
    Object.assign(this, { children: [], dataset: {}, style: {}, listeners: {}, className: '', own: '' });
    this.classList = { toggle() {}, add() {}, remove() {}, contains: () => false };
    this.parent = null;
  }
  get textContent() {
    return this.own;
  }
  set textContent(v) {
    this.own = v;
  }
  set innerHTML(_html) {
    this.children = [];
  }
  get childElementCount() {
    return this.children.length;
  }
  get firstElementChild() {
    return this.children[0];
  }
  appendChild(child) {
    child.parent = this;
    this.children.push(child);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
  }
  setAttribute() {}
  addEventListener() {}
  querySelector(selector) {
    return selector.startsWith('[') ? null : new El(); // toast() fills its own span and button
  }
  querySelectorAll(selector) {
    return selector === '[data-level]' ? this.children.filter((c) => c.dataset.level) : [];
  }
}

class FakeSocket {
  constructor(url) {
    this.url = url;
    this.on = {};
    FakeSocket.all.push(this);
  }
  addEventListener(name, fn) {
    this.on[name] = fn;
  }
  receive(msg) {
    this.on.message({ data: JSON.stringify(msg) });
  }
}
/** @type {FakeSocket[]} */
FakeSocket.all = [];

test('a tab dropped for falling behind reconnects by itself and says why', async (t) => {
  const log = new El();
  const root = new El();
  root.dataset.consoleServer = 'srv_x';
  const toasts = new El();
  const stubs = {
    document: {
      getElementById: (id) => ({ 'console-log': log, toasts })[id] || null,
      querySelector: (selector) => (selector === '[data-console-server]' ? root : null),
      querySelectorAll: () => [],
      createElement: () => new El(),
      addEventListener() {},
    },
    location: { protocol: 'http:', host: 'panel.test' },
    WebSocket: FakeSocket,
    // What lib/forms.js (the message beside the filter) sets up when it loads.
    window: { addEventListener() {} },
    CSS: { supports: () => true },
    MutationObserver: class {
      observe() {}
    },
  };
  for (const [name, value] of Object.entries(stubs)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  // Bundled as the build does it: the page's module and what it imports, as one ES module.
  const { outputFiles } = await esbuild.build({
    entryPoints: [path.join(__dirname, '../public/js/pages/console.js')],
    bundle: true,
    format: 'esm',
    write: false,
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await import(`data:text/javascript,${encodeURIComponent(outputFiles[0].text)}`);
  const lines = () => log.children.map((c) => c.textContent);

  const [first] = FakeSocket.all;
  first.on.open();
  first.receive({ kind: 'log', text: 'line 1\nline 2\n' });
  first.on.close();
  assert.equal(lines().at(-1), '[panel/WARN]: Log stream disconnected. Reconnecting…');

  t.mock.timers.tick(1000);
  assert.equal(FakeSocket.all.length, 2, 'it did not reconnect');
  const second = FakeSocket.all[1];
  assert.match(second.url, /^ws:\/\/panel\.test\/ws\/console\/srv_x\?tab=[0-9a-f]{24}$/);
  assert.equal(second.url, first.url, 'the panel can only tell a tab it recognises');
  second.on.open();
  second.receive({ kind: 'fell-behind' });
  second.receive({ kind: 'log', text: 'line 9\n' });
  t.mock.timers.tick(20); // new lines go into the page together, a moment later
  assert.deepEqual(lines(), [
    'line 1',
    'line 2',
    '[panel/WARN]: This tab fell behind the live log and was reconnected. Some lines may be missing.',
    'line 9',
  ]);
  assert.equal(toasts.children.length, 1);

  // The backlog of a tab that was asleep: one scroll for all of it, and only the
  // lines the log keeps. One scroll per line took minutes in a real browser.
  let scrolls = 0;
  Object.defineProperty(log, 'scrollTop', {
    set() {
      scrolls += 1;
    },
    get: () => 0,
    configurable: true,
  });
  for (let i = 0; i < 2000; i++) second.receive({ kind: 'log', text: Array(5).fill(`burst ${i}`).join('\n') });
  t.mock.timers.tick(20);
  assert.equal(scrolls, 1);
  assert.equal(log.children.length, 3000);
  assert.equal(lines().at(-1), 'burst 1999');
});
