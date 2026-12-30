'use strict';

// The rules files each AI coding tool reads are generated from one text. A hand edit to one of them,
// or a change to the source without `pnpm run ai-rules`, would give tools different rules.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { TARGETS, SOURCE, render, outOfDate } = require('../scripts/ai-rules');

const ROOT = path.join(__dirname, '..');

test("every AI assistant's rules file matches its source", () => {
  assert.deepEqual(outOfDate(), [], 'run "pnpm run ai-rules" and commit the files');
});

test('the links in each generated file reach a real file', () => {
  const files = render(fs.readFileSync(path.join(ROOT, SOURCE), 'utf8'));
  assert.equal(files.length, TARGETS.length + 1);
  for (const [file, content] of files) {
    for (const [, link] of content.matchAll(/\]\((?!https?:)([^)#]+)/g)) {
      assert.ok(fs.existsSync(path.join(ROOT, path.dirname(file), link)), `${file} links to ${link}`);
    }
  }
});
