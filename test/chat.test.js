'use strict';

require('./helpers/env'); // sets DATA_DIR/SESSION_SECRET before any src/ module loads

const test = require('node:test');
const assert = require('node:assert');
const containers = require('../src/docker/containers');
let rconAnswer = { stdout: '', exitCode: 0 };
containers.execCaptureChecked = async () => rconAnswer;
containers.inspectStatus = async () => ({ exists: true, status: 'running' }); // before chat.js takes it
require('../src/db/migrate').migrate();
const db = require('../src/db');
const chat = require('../src/services/chat');

test('buildComponent sets only the chosen style props', () => {
  assert.deepEqual(chat.buildComponent({ text: 'hi' }), { text: 'hi' });
  assert.deepEqual(chat.buildComponent({ text: 'hi', color: 'gold', bold: true }), {
    text: 'hi',
    color: 'gold',
    bold: true,
  });
  assert.deepEqual(chat.buildComponent({ text: 'x', bold: false, italic: true }), { text: 'x', italic: true });
});

test('buildComponent drops an unknown color and produces valid, escaped tellraw JSON', () => {
  assert.deepEqual(chat.buildComponent({ text: 'x', color: 'chartreuse' }), { text: 'x' });
  const json = JSON.stringify(chat.buildComponent({ text: 'say "hi"\\', color: 'red', underlined: true }));
  const parsed = JSON.parse(json);
  assert.equal(parsed.text, 'say "hi"\\');
  assert.equal(parsed.color, 'red');
  assert.equal(parsed.underlined, true);
});

test('normalizeTarget accepts selectors and names but rejects entity selectors', () => {
  assert.equal(chat.normalizeTarget('@a'), '@a');
  assert.equal(chat.normalizeTarget('Steve_123'), 'Steve_123');
  assert.throws(() => chat.normalizeTarget('@e[type=cow]'));
  assert.throws(() => chat.normalizeTarget('bad name!'));
  assert.throws(() => chat.normalizeTarget('waytoolongusername_123'));
});

test('normalizeTarget accepts Bedrock (Geyser/Floodgate) names with a leading . or *', () => {
  assert.equal(chat.normalizeTarget('.Steve'), '.Steve');
  assert.equal(chat.normalizeTarget('*Alex'), '*Alex');
});

test('normalizeMessageText preserves deliberate recipe rows only when requested', () => {
  assert.equal(chat.normalizeMessageText('one\ntwo'), 'one two');
  assert.equal(chat.normalizeMessageText('one\r\n\r\n\r\ntwo', true), 'one\n\ntwo');
});

test('deliveryLines turns recipe rows into separate tellraw payloads only when requested', () => {
  assert.deepEqual(chat.deliveryLines('title\n[1][ ][1]\n[1][ ][1]', true), ['title', '[1][ ][1]', '[1][ ][1]']);
  assert.deepEqual(chat.deliveryLines('ordinary\nmessage'), ['ordinary\nmessage']);
});

test('sendChat rejects empty or whitespace-only text before touching RCON', async () => {
  await assert.rejects(() => chat.sendChat('srv_x', { text: '' }), /Message text is required/);
  await assert.rejects(() => chat.sendChat('srv_x', { text: '   \n  ' }), /Message text is required/);
});

test('sendChat rejects messages over the 512-char limit before touching RCON', async () => {
  await assert.rejects(() => chat.sendChat('srv_x', { text: 'x'.repeat(513) }), /too long/);
});

test('sendChat says so when the console did not answer, and does not record the message as sent', async () => {
  const sent = () => db.get("SELECT COUNT(*) AS n FROM events WHERE type = 'chat-sent'").n;
  rconAnswer = { stdout: 'dial tcp 127.0.0.1:25575: connect: connection refused', exitCode: 1 };
  await assert.rejects(() => chat.sendChat(null, { text: 'hi' }), { status: 409, message: /console did not answer/ });
  assert.equal(sent(), 0);
  for (const exitCode of [0, null]) {
    rconAnswer = { stdout: '', exitCode };
    await chat.sendChat(null, { text: 'hi' });
  }
  assert.equal(sent(), 2, 'an unknown exit code is not a failure');
});

test('sendChat says that nobody is online instead of blaming the message', async () => {
  rconAnswer = { stdout: 'No player was found', exitCode: 0 };
  await assert.rejects(() => chat.sendChat(null, { text: 'hi' }), { status: 409, message: /^Nobody is online/ });
  await assert.rejects(() => chat.sendChat(null, { text: 'hi', target: 'Steve' }), {
    status: 409,
    message: /^Steve is not online/,
  });
});
