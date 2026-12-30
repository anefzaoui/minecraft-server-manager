'use strict';

// scripts/check.sh is what people and agents run before a pull request, and it promises to be the
// gates CI runs. It can't keep that promise if CI gains a gate the script doesn't have.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test("the check script runs every gate of CI's checks and tests jobs", () => {
  const { jobs } = yaml.load(read('.github/workflows/ci.yml'));
  const gates = [...jobs.checks.steps, ...jobs.tests.steps]
    .flatMap(({ run = '' }) => run.split('\n'))
    .map((line) => line.match(/^\s*pnpm (?:run )?(?!install)([\w:-]+)\s*$/)?.[1])
    .filter(Boolean);
  assert.ok(gates.includes('lint') && gates.includes('test'), `read the gates from ci.yml: ${gates}`);
  const steps = [...read('scripts/check.sh').matchAll(/^step ([\w:-]+)$/gm)].map((m) => m[1]);
  assert.deepEqual([...steps].sort(), [...gates].sort());
});
