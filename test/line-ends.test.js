'use strict';

require('./helpers/env');
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const browserModule = require('./helpers/browserModule');

let keepLineEnds;
before(async () => {
  ({ keepLineEnds } = await browserModule('lineEnds'));
});

test('a text area gives every line its own end back', () => {
  const inArea = (text) => text.replace(/\r\n|\r/g, '\n');
  for (const file of ['a\r\nb\r\n', '\ufeffa\r\n\r\nb', 'a\rb\r', 'a\n', '\r\n', ''])
    assert.equal(keepLineEnds(file, inArea(file)), file);
  assert.equal(keepLineEnds('a\r\nb\r\nc', 'a\nnew\nb\nc\n'), 'a\r\nnew\r\nb\r\nc\r\n');
  const mixed = 'a\r\nb\n\nc\r\nd\ne\r\n';
  assert.equal(keepLineEnds(mixed, inArea(mixed)), mixed);
  assert.equal(keepLineEnds(mixed, 'A\nb\n\nc\nd\nE\n'), 'A\r\nb\n\nc\r\nd\nE\r\n');
  assert.equal(keepLineEnds('a\r\nb\nc\r\n', 'a\nB\nc\n'), 'a\r\nB\nc\r\n', 'an edited line too');
  assert.equal(keepLineEnds('a\nb', 'a\nb\nc'), 'a\nb\nc');
  assert.equal(keepLineEnds('', 'a\nb'), 'a\nb');
});
