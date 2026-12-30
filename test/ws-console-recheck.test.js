'use strict';

// A console tab stays connected for hours. Each command it sends is judged by what the
// account may do now, not by what it could do when the tab connected.

const harness = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { WebSocket } = require('ws');

// Stand in for Docker before src/ws reads these.
const containers = require('../src/docker/containers');
const ran = [];
containers.inspectStatus = async () => ({ exists: true, status: 'running' });
containers.execCapture = async (_id, args) => {
  ran.push(args.slice(2).join(' '));
  return 'done';
};
require('../src/docker/logs').followLogs = async () => ({ stream: new PassThrough(), stop() {} });

const { attachWebSockets } = require('../src/ws/index');
const db = require('../src/db');
const auth = require('../src/services/auth');

let base;
let admin;
let serverId;
const open = new Set();

test.before(async () => {
  base = await harness.start();
  admin = await harness.adminCookie();
  serverId = harness.seedServer();
  attachWebSockets(harness.httpServer());
});
test.after(async () => {
  for (const ws of open) ws.terminate();
  await harness.stop();
});

async function signIn(username, role) {
  const password = 'supersecret123';
  const made = await harness.req('POST', '/api/users', { cookie: admin, body: { username, password, role } });
  assert.equal(made.status, 201, made.text);
  const r = await harness.req('POST', '/login', { body: { username, password } });
  const cookie = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  return { cookie, id: db.get('SELECT id FROM users WHERE username = ?', username).id };
}

async function connect(cookie) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/console/${serverId}`, { headers: { Cookie: cookie } });
  open.add(ws);
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
  ws.closed = new Promise((resolve) => ws.once('close', resolve));
  ws.run = (command) =>
    new Promise((resolve) => {
      ws.on('message', function on(raw) {
        const msg = JSON.parse(raw);
        if (msg.kind !== 'cmd-result' || msg.command !== command) return;
        ws.off('message', on);
        resolve(msg);
      });
      ws.send(JSON.stringify({ kind: 'cmd', command }));
    });
  return ws;
}

test('someone demoted while their tab is open can no longer run commands', async () => {
  const user = await signIn('opal', 'operator');
  const ws = await connect(user.cookie);
  assert.equal((await ws.run('say before')).output, 'done');
  auth.setRole(user.id, 'viewer');
  assert.match((await ws.run('say demoted')).error, /console permission/);
  auth.setRole(user.id, 'operator');
  assert.equal((await ws.run('say again')).output, 'done', 'the same tab works again once allowed');
  assert.deepEqual(ran.splice(0), ['say before', 'say again']);
});

test('signing out ends the commands of a tab that is still open', async () => {
  const user = await signIn('sofia', 'operator');
  const ws = await connect(user.cookie);
  await harness.req('POST', '/logout', { cookie: user.cookie });
  assert.match((await ws.run('say signed out')).error, /signed out/);
  assert.equal(await ws.closed, 4401);
  assert.deepEqual(ran, []);
});

test('a deleted account and an expired session cannot run commands either', async () => {
  const gone = await signIn('greta', 'operator');
  const goneWs = await connect(gone.cookie);
  auth.deleteUser(gone.id);
  assert.match((await goneWs.run('say deleted')).error, /signed out/);

  const old = await signIn('oscar', 'operator');
  const oldWs = await connect(old.cookie);
  db.run("UPDATE sessions SET expires_at = '2020-01-01T00:00:00.000Z'");
  assert.match((await oldWs.run('say expired')).error, /signed out/);
  assert.deepEqual(ran, []);
});
