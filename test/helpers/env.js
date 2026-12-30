'use strict';

// Require this FIRST in every test file - before any src/ module - so config
// resolves DATA_DIR/SESSION_SECRET to throwaway test values instead of the real
// panel data. node:test runs each file in its own process, so this is isolated.

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

// Loud failure instead of silent damage: if any src/ module is already loaded,
// config has bound DATA_DIR to the REAL data directory and everything below is
// too late - the test would run migrations and DELETEs against a developer's
// live panel database. (This happened: a test that required
// src/storage/pathGuard before this helper wiped the servers in ./data.)
const early = Object.keys(require.cache).find((k) => /[\\/]src[\\/]/.test(k) && !/[\\/]node_modules[\\/]/.test(k));
if (early) {
  throw new Error(
    `test/helpers/env must be required before any src/ module, but ${path.relative(process.cwd(), early)} is already loaded. ` +
      "Move `require('./helpers/env')` (or './helpers/app') to the top of the test file."
  );
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msm-test-'));
const dir = path.join(root, 'data');
fs.mkdirSync(dir);
// Folders a test makes with os.tmpdir() land beside the data folder (never in
// it: some tests need a path outside), so the cleanup at exit takes them too.
const tmp = path.join(root, 'tmp');
fs.mkdirSync(tmp);
process.env.TMPDIR = process.env.TEMP = process.env.TMP = tmp;
process.env.DATA_DIR = dir;
// src/config refuses to load in a test process without this mark, so a test
// file that skips this helper fails at once instead of using the real ./data.
process.env.MSM_TEST_DATA_DIR = dir;
if (!process.env.SESSION_SECRET) {
  process.env.SESSION_SECRET = 'test-session-secret-0123456789abcdef';
}

// Silence the structured logger for the whole suite. node:test runs each file in
// its own process, so this is isolated. Tests that assert on logging build their
// own logger against a sink (see test/logger.test.js).
if (!process.env.LOG_LEVEL) {
  process.env.LOG_LEVEL = 'silent';
}
process.env.LOG_PRETTY = 'false';
// Never let a developer's real SENTRY_DSN forward telemetry from a test run.
delete process.env.SENTRY_DSN;

// No test reaches the Docker daemon of the machine it runs on: it could read,
// create or remove a developer's containers there. The client gets an address
// where nothing listens, so every call fails at once with ENOENT, as on a machine
// without Docker. A test that needs answers puts its own on the client
// (see test/permissions-authz.test.js). Child processes inherit this too.
process.env.DOCKER_HOST =
  process.platform === 'win32'
    ? `npipe:////./pipe/${path.basename(root)}-no-docker`
    : `unix://${path.join(root, 'no-docker.sock')}`;

// No test reaches the internet either: a result that depends on what Paper or Mojang
// has published today isn't a test result. Requests to this machine (the panel under
// test, a stand-in server) go through; any other fails at once, as if offline. A test
// that needs an answer puts its own `fetch` in place (see test/helpers/fakeHttp.js).
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const { hostname } = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (/^(localhost|127(\.\d+){3}|\[::1\])$/.test(hostname)) return realFetch(input, init);
  throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND', hostname } });
};

// Free-port checks also ask Docker which host ports other containers publish.
// Every suite sees "none", without the failed call and its warning; a test
// of the real function opts back in through `realPublishedHostPorts`. Patched
// when src/docker/containers first loads, not here: requiring it now would bind
// config before a test file sets its own env vars.
const Module = require('node:module');
const containersFile = path.resolve(__dirname, '../../src/docker/containers.js');
let realPublished = null;
// @ts-ignore - Module._load is internal, but the stable seam for this.
const origLoad = Module._load;
// @ts-ignore
Module._load = function load(request, parent, isMain) {
  const exported = origLoad.call(this, request, parent, isMain);
  // Match on the request and file name only: reading a property off every
  // module's exports makes Node warn about half-loaded modules in require cycles.
  // @ts-ignore
  if (
    !realPublished &&
    /containers(\.js)?$/.test(request) &&
    Module._resolveFilename(request, parent, isMain) === containersFile
  ) {
    realPublished = exported.publishedHostPorts;
    exported.publishedHostPorts = async () => new Set();
  }
  return exported;
};
/** @param {any[]} args */
const realPublishedHostPorts = (...args) => realPublished(...args);

// No test writes into the source tree. Every test file runs migrate() against the
// shared migrations folder while the others run, so a file that sits there for a
// moment breaks unrelated tests. The folder's own timestamp changes even when the
// file is deleted again.
const migrationsDir = path.resolve(__dirname, '../../src/db/migrations');
const migrationsState = () =>
  [migrationsDir, ...fs.readdirSync(migrationsDir).map((f) => path.join(migrationsDir, f))]
    .map((f) => `${f} ${fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs}`)
    .join('\n');
const migrationsBefore = migrationsState();

process.on('exit', () => {
  if (migrationsState() !== migrationsBefore) {
    process.exitCode = 1;
    process.stderr.write(
      'src/db/migrations changed while this test file ran. A test wrote into it (give migrate() its own folder with ' +
        '`migrate({ dir })`), or the folder was edited during the run.\n'
    );
  }
  try {
    // Windows can't delete panel.db while SQLite has it open.
    require.cache[path.resolve(__dirname, '../../src/db/index.js')]?.exports.close?.();
    // Retries: a worker thread or a virus scanner can hold a file a moment longer.
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (err) {
    process.exitCode = 1;
    process.stderr.write(
      `Could not remove the test folder ${root}. Something still holds a file in it: ${err.message}\n`
    );
  }
});

module.exports = { dir, realPublishedHostPorts };
