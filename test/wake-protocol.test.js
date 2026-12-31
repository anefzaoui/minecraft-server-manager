'use strict';

// The listener on a sleeping server's port, against a client of its own
// (helpers/mcClient.js) and against everything a stranger may send instead.
//
// Whatever a test opens, `t.after` ends: a failed assertion skips the rest of the
// test, and one program or port left open keeps this file from ever finishing.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const mc = require('./helpers/mcClient');
const { createListener } = require('../src/wake/listener');
const { Conversation, LIMITS } = require('../src/wake/protocol');

const answers = { motd: 'Home\nSleeping.', maxPlayers: 12, goodbye: 'Starting now. Try again in a minute.' };
/** @type {string[]} */
let logins = [];
/** @type {ReturnType<typeof createListener>} */
let listener;
let port;

test.before(async () => {
  listener = createListener({ answers, onLogin: (n) => logins.push(n), maxConnections: 20, maxConnectionMs: 700 });
  port = await listener.listen(0, '127.0.0.1');
});
test.after(() => listener.close());
test.beforeEach(() => {
  logins = [];
});

test('the server list shows it as asleep, whatever version asks, and a ping wakes nothing', async () => {
  for (const protocol of [4, 47, 340, 763, 772]) {
    const { status, pong } = await mc.serverList(port, { protocol });
    assert.equal(status.description.text, 'Home\nSleeping.');
    assert.equal(status.version.protocol, protocol, 'never "outdated client"');
    assert.deepEqual(status.players, { max: 12, online: 0 });
    assert.ok(pong);
  }
  assert.deepEqual(logins, []);
});

test('a login is turned away with the message, and its name is passed on once', async () => {
  assert.equal(await mc.login(port, 'Steve'), answers.goodbye);
  assert.deepEqual(logins, ['Steve']);
  assert.equal(await mc.login(port, 'Alex', { next: 3 }), answers.goodbye, 'a transfer from another server');
  // Mod loaders write their mark after the address.
  assert.equal(await mc.login(port, 'Forge_1', { address: 'play.example\0FML3\0' }), answers.goodbye);
  // A Geyser that runs outside the server signs in for its Bedrock players like this.
  assert.equal(await mc.login(port, '.Bedrock_Player16'), answers.goodbye);
  assert.deepEqual(logins, ['Steve', 'Alex', 'Forge_1', '.Bedrock_Player16']);
});

test('it copes with a conversation that arrives byte by byte', () => {
  const talk = new Conversation(() => answers);
  const bytes = Buffer.concat([mc.handshake(2), mc.loginStart('Slow')]);
  let end = null;
  for (const b of bytes) {
    const step = talk.push(Buffer.from([b]));
    if (step.done && !end) end = step;
  }
  assert.equal(end.login, 'Slow');
  assert.ok(end.reply.length > 10);
});

test('changed answers apply at once', async () => {
  listener.update({ ...answers, motd: 'New text' });
  assert.equal((await mc.serverList(port)).status.description.text, 'New text');
  listener.update(answers);
});

test('an icon is shown, and left out when the answer would get too long for the game', async () => {
  const icon = `data:image/png;base64,${'A'.repeat(4000)}`;
  listener.update({ ...answers, favicon: icon });
  assert.equal((await mc.serverList(port)).status.favicon, icon);
  listener.update({ ...answers, favicon: 'A'.repeat(40000) });
  assert.equal((await mc.serverList(port)).status.favicon, undefined);
  listener.update(answers);
});

test('broken and hostile input ends the connection, wakes nothing, and gets no answer', async () => {
  const big = Buffer.alloc(LIMITS.MAX_TOTAL * 2, 0x41);
  const hostile = {
    'random bytes': Buffer.from('9f8e7d6c5b4a39281706f5e4d3c2b1a0', 'hex'),
    'a web request': Buffer.from('GET / HTTP/1.1\r\nHost: x\r\n\r\n'),
    'a TLS hello': Buffer.from('1603010200010001fc0303', 'hex'),
    'an old ping': Buffer.from('fe01fa', 'hex'),
    'a number without end': Buffer.alloc(64, 0xff),
    'a length of zero': Buffer.from([0]),
    'a negative length': Buffer.from('ffffffff0f', 'hex'),
    'a packet that claims to be huge': Buffer.concat([mc.varInt(2 ** 21 - 1), big]),
    'a flood': big,
    'an address that is too long': mc.handshake(2, { address: 'a'.repeat(LIMITS.MAX_ADDRESS_BYTES + 1) }),
    'an address longer than its packet': mc.packet(0, mc.varInt(772), mc.varInt(200), Buffer.from('short')),
    'an unknown wish': mc.handshake(9),
    'something after the handshake': mc.packet(0, mc.varInt(1), mc.text('a'), Buffer.alloc(2), mc.varInt(2), big),
    'a packet out of turn': mc.packet(5, mc.varInt(1)),
    'too many list requests': Buffer.concat([mc.handshake(1), mc.packet(7), mc.packet(0)]),
    'a name that is too long': Buffer.concat([mc.handshake(2), mc.loginStart('A'.repeat(17))]),
    'a name of 2 GB': Buffer.concat([mc.handshake(2), mc.packet(0, mc.varInt(2 ** 31 - 1), Buffer.from('x'))]),
    'no name': Buffer.concat([mc.handshake(2), mc.loginStart('')]),
    'a path as a name': Buffer.concat([mc.handshake(2), mc.loginStart('../../etc')]),
    'line breaks in a name': Buffer.concat([mc.handshake(2), mc.loginStart('a\n{"join":"b"}')]),
    'colour codes in a name': Buffer.concat([mc.handshake(2), mc.loginStart('§kSteve')]),
    'a login without its name': Buffer.concat([mc.handshake(2), mc.packet(0)]),
  };
  for (const [what, bytes] of Object.entries(hostile)) {
    const { data, ms } = await mc.talk(port, [bytes]);
    assert.equal(data.length, 0, what);
    assert.ok(ms < 4000, `${what} was ended (${ms} ms)`);
  }
  assert.deepEqual(logins, []);
  assert.equal(await mc.login(port, 'StillHere'), answers.goodbye);
});

test('random noise after a real start never throws and never wakes', async () => {
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 3000; i += 1) {
    const talk = new Conversation(() => answers);
    const noise = Buffer.from(Array.from({ length: Math.floor(rnd() * 60) }, () => Math.floor(rnd() * 256)));
    try {
      const { login } = talk.push(Buffer.concat([mc.handshake(rnd() < 0.5 ? 1 : 2), noise]));
      assert.ok(login === null || /^\w{1,16}$/.test(login));
    } catch (err) {
      assert.equal(err.constructor.name, 'ProtocolError', String(err.stack));
    }
  }
});

test('a connection that says nothing, or talks too slowly, is ended', async () => {
  assert.ok((await mc.talk(port, [])).ms < 2000);
  const drip = Array.from({ length: 100 }, (_, i) => mc.handshake(2).subarray(i, i + 1));
  const { ms, data } = await mc.talk(port, drip, { gapMs: 60 });
  assert.ok(ms < 2000);
  assert.equal(data.length, 0);
});

test('a flood of idle connections ends the oldest ones, and players still get through', async (t) => {
  const idle = Array.from({ length: 60 }, () => net.connect(port, '127.0.0.1').on('error', () => {}));
  t.after(() => idle.forEach((s) => s.destroy()));
  await Promise.all(idle.map((s) => once(s, 'connect')));
  assert.equal(await mc.login(port, 'GotIn'), answers.goodbye);
  assert.ok(listener.connections() <= 20);
});

test('a flood of logins is passed on only so often', async () => {
  await new Promise((r) => setTimeout(r, 1000 - (Date.now() % 1000) + 5)); // start of a second
  const talks = [];
  for (let i = 0; i < 5; i += 1) {
    talks.push(...Array.from({ length: 15 }, (_, n) => mc.login(port, `Bot_${i}_${n}`)));
    await Promise.all(talks);
  }
  assert.ok(logins.length <= 60 && logins.length >= 20, `${logins.length} passed on`);
});

test('closing lets go of the port at once, with people still connected', async (t) => {
  const [one, two, three] = [1, 2, 3].map(() => createListener({ answers, onLogin() {} }));
  t.after(() => Promise.all([one, two, three].map((l) => l.close())));
  const p = await one.listen(0, '127.0.0.1');
  const socket = net.connect(p, '127.0.0.1').on('error', () => {});
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  await one.close();
  assert.equal(await two.listen(p, '127.0.0.1'), p);
  await assert.rejects(three.listen(p, '127.0.0.1'), { code: 'EADDRINUSE' });
});

test("the helper's program: told what to say, reports joins as lines, and ends with the panel", async (t) => {
  const free = await new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = /** @type {import('node:net').AddressInfo} */ (s.address()).port;
      s.close(() => resolve(p));
    });
  });
  // It says when Node is up: a busy machine can take any time for that, and it says nothing about the helper.
  const sayUp = ['--import', 'data:text/javascript,console.log("up")'];
  const child = spawn(process.execPath, [...sayUp, path.join(__dirname, '../src/wake/helper.js')], {
    env: { MSM_WAKE_TEST_PORT: `${free}`, MSM_WAKE_TEST_HOST: '127.0.0.1', SystemRoot: process.env.SystemRoot },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => child.kill());
  const ended = once(child, 'exit');
  let gone = false;
  const isGone = () => (gone = true);
  ended.then(isGone, isGone); // it ended, or it never started
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  const until = async (re, tries = 500) => {
    for (let i = 0; i < tries && !gone && !re.test(out); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.match(out, re);
  };
  await until(/^up\n/, Infinity);
  // What Docker sometimes puts in front: the body of the request that attached the panel.
  child.stdin.write('{"stream":true,"stdin":true,"stdout":true,"stderr":true,"hijack":true}');
  child.stdin.write(`\n${JSON.stringify({ answers })}\n`);
  await until(/"ready":true/);
  assert.equal(await mc.login(free, 'Steve'), answers.goodbye);
  await until(/\{"join":"Steve"\}\n/);
  child.stdin.write(`${JSON.stringify({ answers: { ...answers, motd: 'New', goodbye: 'Later.' } })}\n`);
  const shown = async () => (await mc.serverList(free)).status.description.text;
  for (let i = 0; i < 500 && (await shown()) !== 'New'; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(await mc.login(free, 'Alex'), 'Later.');
  child.stdin.end();
  assert.equal((await ended)[0], 0);
});
