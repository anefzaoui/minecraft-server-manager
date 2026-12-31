'use strict';

// Which .jar and .zip files are let in: whatever Java opens, and nothing that was
// cut off. The odd ones here are built by hand, byte by byte.

require('./helpers/env');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { jarBuffer } = require('./helpers/zipfix');
const { zipProblem, assertReadableZip } = require('../src/utils/zipCheck');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msm-zipcheck-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
function problem(bytes) {
  const file = path.join(dir, `${(n += 1)}.jar`);
  fs.writeFileSync(file, bytes);
  return zipProblem(file);
}
const mod = () => jarBuffer({ 'fabric.mod.json': '{"id":"a"}', 'a/A.class': 'x'.repeat(5000), 'odd\\name': 'y' });
const endOf = (jar) => jar.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));

/** The same archive with the records that a very large one has. */
function asZip64(jar) {
  const at = endOf(jar);
  const end = Buffer.from(jar.subarray(at));
  const record = Buffer.alloc(56);
  record.writeUInt32LE(0x06064b50, 0);
  record.writeBigUInt64LE(44n, 4);
  record.writeBigUInt64LE(BigInt(end.readUInt16LE(8)), 24);
  record.writeBigUInt64LE(BigInt(end.readUInt16LE(10)), 32);
  record.writeBigUInt64LE(BigInt(end.readUInt32LE(12)), 40);
  record.writeBigUInt64LE(BigInt(end.readUInt32LE(16)), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeBigUInt64LE(BigInt(at), 8);
  locator.writeUInt32LE(1, 16);
  end.fill(0xff, 8, 20);
  return Buffer.concat([jar.subarray(0, at), record, locator, end]);
}

test('what Java opens is let in', async () => {
  const jar = await mod();
  const withComment = Buffer.concat([jar, Buffer.from('made by hand')]);
  withComment.writeUInt16LE(12, endOf(jar) + 20);
  const script = Buffer.from('#!/bin/sh\nexec java -jar "$0" "$@"\n');
  const good = {
    'a mod': jar,
    'an empty archive': Buffer.concat([Buffer.from('PK\x05\x06', 'latin1'), Buffer.alloc(18)]),
    'an empty pack made by the panel': await jarBuffer({}),
    'something before it': Buffer.concat([script, jar]),
    'a comment': withComment,
    'something after it': Buffer.concat([jar, Buffer.from('trailing bytes')]),
    Zip64: asZip64(jar),
    'Zip64 with something before it': Buffer.concat([script, asZip64(jar)]),
  };
  for (const [name, bytes] of Object.entries(good)) assert.equal(await problem(bytes), '', name);
});

test('what was cut off, or never was an archive, is not', async () => {
  const jar = await mod();
  const noList = Buffer.from(jar);
  noList.fill(0, endOf(jar) - 60, endOf(jar) - 40);
  const bad = {
    'nothing at all': Buffer.alloc(0),
    'a web page': Buffer.from('<!DOCTYPE html><title>Just a moment</title>'.repeat(50)),
    'half of it': jar.subarray(0, jar.length / 2),
    'all but the last byte': jar.subarray(0, jar.length - 1),
    'the start is missing': jar.subarray(40),
    'zeros where the end was': Buffer.concat([jar.subarray(0, endOf(jar)), Buffer.alloc(22)]),
    'a list with a hole': noList,
  };
  for (const [name, bytes] of Object.entries(bad)) assert.equal(await problem(bytes), 'damaged', name);
});

test('only the end of a large file is read', async (t) => {
  const jar = await mod();
  const file = path.join(dir, 'large.jar');
  const size = 64 * 1024 ** 2;
  const handle = fs.openSync(file, 'w');
  fs.writeSync(handle, jar, 0, jar.length, size); // the rest is a hole
  fs.closeSync(handle);
  t.after(() => fs.rmSync(file, { force: true }));
  let read = 0;
  const { open } = fs.promises;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const real = await open(...args);
    return {
      stat: () => real.stat(),
      close: () => real.close(),
      read: async (...a) => {
        const got = await real.read(...a);
        read += got.bytesRead;
        return got;
      },
    };
  });
  assert.equal(await zipProblem(file), '');
  assert.ok(read > 0 && read < 200_000, `${read} bytes`);
});

test('the sentence says what to do', async () => {
  const file = path.join(dir, 'bad.jar');
  fs.writeFileSync(file, 'no');
  await assert.rejects(assertReadableZip(file), {
    status: 400,
    message: 'The file is damaged or was cut off. Download it again.',
  });
});
