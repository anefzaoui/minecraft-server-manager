'use strict';

// The hints on extra port rows (public/js/lib/portHints.js, the file the browser runs).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// A .js file in a CommonJS package: a data: URL makes Node parse it as ESM.
const src = fs.readFileSync(path.join(__dirname, '../public/js/lib/portHints.js'), 'utf8');
/** @returns {Promise<any>} */
const load = () => import(`data:text/javascript,${encodeURIComponent(src)}`);
const row = (hostPort, containerPort, protocol = 'udp') => ({ hostPort, containerPort, protocol });
const VOICE = { name: 'Simple Voice Chat', ...row(24454, 24454), config: null, taken: false };

test('two equal numbers, or a row still being filled in, get no hint', async () => {
  const { portRowHint } = await load();
  assert.equal(portRowHint(row(24454, 24454)), null);
  assert.equal(portRowHint(row(24454, 0)), null);
  assert.equal(portRowHint(row(0, 24454)), null);
});

test('swapped digits are pointed out, both numbers named', async () => {
  const { portRowHint } = await load();
  const hint = portRowHint(row(24454, 24544));
  assert.equal(hint.warn, true);
  assert.match(hint.text, /^Swapped digits\? 24454 and 24544 /);
});

test('other different numbers are explained, not warned about', async () => {
  const { portRowHint } = await load();
  const hint = portRowHint(row(8124, 8100, 'tcp'));
  assert.equal(hint.warn, false);
  assert.match(hint.text, /players use 8124, and the mod or plugin has to listen on 8100/);
});

test('a row for an installed mod names the mod and the number it needs', async () => {
  const { portRowHint } = await load();
  for (const wrong of [row(24454, 24544), row(24455, 24454)]) {
    assert.deepEqual(portRowHint(wrong, [VOICE]), {
      text: 'For Simple Voice Chat, both numbers should be 24454.',
      warn: true,
    });
  }
  const mapped = { ...VOICE, hostPort: 30000 };
  assert.equal(portRowHint(row(30000, 24454), [mapped]), null, 'voice_host names that port');
  assert.equal(
    portRowHint(row(24455, 24454), [mapped]).text,
    'For Simple Voice Chat, the row should lead from 30000 to 24454.'
  );
});

test("a row to Geyser's port points at the Bedrock port", async () => {
  const { portRowHint } = await load();
  assert.match(portRowHint(row(19132, 19132)).text, /Set a Bedrock port on this page instead/);
});

test('a mod is offered its port until a row leads there on the right protocol', async () => {
  const { missingPorts, rowMeantFor } = await load();
  assert.deepEqual(missingPorts([], [VOICE]), [VOICE]);
  assert.deepEqual(missingPorts([row(24454, 24454, 'tcp')], [VOICE]), [VOICE], 'TCP does not carry voice');
  assert.deepEqual(missingPorts([row(24454, 24454)], [VOICE]), []);
  assert.deepEqual(missingPorts([row(24454, 24454, 'both')], [VOICE]), []);
  assert.equal(rowMeantFor([row(8123, 8123), row(24454, 24544)], VOICE), 1, 'the mistyped row is repaired');
  assert.equal(rowMeantFor([row(8123, 8123)], VOICE), -1);
});
