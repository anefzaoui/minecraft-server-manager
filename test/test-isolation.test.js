'use strict';

// What test/helpers/env promises to every test file: nothing of a run stays
// behind on the machine, and no Docker daemon is in reach. The cleanup is checked
// from outside, on a process of its own, because it happens when that process
// exits.

const env = require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

/** Run `script` in its own process after the env helper, with its own temp folder. */
function runWithHelper(script) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'isolation-'));
  const res = spawnSync(process.execPath, ['-e', `require('./test/helpers/env');${script}`], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
    encoding: 'utf8',
  });
  return { status: res.status, stderr: res.stderr, left: fs.readdirSync(temp) };
}

const LEAVE_THINGS_OPEN = `
  require('./src/db/migrate').migrate();
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  fs.writeFileSync(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'made-by-a-test-')), 'f'), 'x');
`;

test('a test process removes its data folder and the temp folders it made, with the database still open', () => {
  assert.deepEqual(runWithHelper(LEAVE_THINGS_OPEN), { status: 0, stderr: '', left: [] });
});

test('the cleanup keeps the exit code of a failed test process', () => {
  const r = runWithHelper(`${LEAVE_THINGS_OPEN} process.exitCode = 3;`);
  assert.deepEqual(r, { status: 3, stderr: '', left: [] });
});

test('temp folders are outside the data folder', () => {
  assert.ok(path.relative(env.dir, os.tmpdir()).startsWith('..'), `${os.tmpdir()} is inside ${env.dir}`);
});

test('the Docker client has no daemon to talk to, whatever runs on this machine', async () => {
  const docker = require('../src/docker/connect').getDocker();
  await assert.rejects(docker.ping(), { code: 'ENOENT' });
});

test('a test process started by a test has no daemon either', () => {
  const r = runWithHelper(`
    require('./src/docker/connect').checkDocker().then((s) => {
      if (s.available || s.error !== 'ENOENT') throw new Error(JSON.stringify(s));
    });
  `);
  assert.deepEqual(r, { status: 0, stderr: '', left: [] });
});

test('every test file that loads src/docker loads the env helper first', () => {
  // src/config refuses to load without the helper, but src/docker/connect does not need config.
  const missing = fs
    .readdirSync(__dirname)
    .filter((f) => f.endsWith('.test.js'))
    .filter((f) => {
      const code = fs.readFileSync(path.join(__dirname, f), 'utf8');
      const helper = code.search(/require\('\.\/helpers\/(env|app)'\)/);
      const docker = code.search(/require\('\.\.\/src\/docker\//);
      return docker !== -1 && (helper === -1 || helper > docker);
    });
  assert.deepEqual(missing, []);
});
