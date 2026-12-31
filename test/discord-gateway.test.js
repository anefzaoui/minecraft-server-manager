'use strict';

// The gateway protocol on its own, over a real socket to a stand-in: heartbeat,
// identify, resume, and above all when it does NOT try again.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { startFakeDiscord, until } = require('./helpers/fakeDiscord');
const { DiscordGateway, FatalGatewayError } = require('../src/integrations/discordGateway');

const FAST = { retryMs: 4, retryMaxMs: 20, invalidSessionMs: [5, 10], closeMs: 50 };
let fake;
/** @type {any[]} */
let running = [];

test.before(async () => {
  fake = await startFakeDiscord();
  fake.takeOver();
});
test.afterEach(async () => {
  await Promise.all(running.map((g) => g.stop()));
  running = [];
  fake.reset();
});
test.after(() => fake.close());

function connect({ freshUrl, timing = {} } = {}) {
  const states = [];
  const events = [];
  let asked = 0;
  const gateway = new DiscordGateway({
    token: fake.token,
    freshUrl: async () => {
      asked += 1;
      return freshUrl ? freshUrl(asked) : fake.gatewayUrl;
    },
    onDispatch: (type) => events.push(type),
    onState: (s) => states.push({ ...s, wait: s.retryAt && s.retryAt - Date.now() }),
    timing: { ...FAST, ...timing },
  });
  running.push(gateway);
  gateway.start();
  const state = () => states[states.length - 1]?.state;
  return { gateway, states, events, state, asked: () => asked };
}
const ops = (op) => fake.received.filter((m) => m.op === op);

test('identifies with no intents, on API v10 with JSON', async () => {
  const g = connect();
  await until(() => g.state() === 'connected');
  assert.match(fake.conns[0].url, /\?v=10&encoding=json$/);
  const [identify] = ops(2);
  assert.equal(identify.d.intents, 0);
  assert.equal(identify.d.token, fake.token);
});

test('heartbeats carry the last sequence number, and Discord may ask for one', async () => {
  const g = connect();
  await until(() => g.state() === 'connected');
  fake.dispatch(fake.last(), 'SOMETHING', {});
  fake.send(fake.last(), { op: 1, d: null });
  const beat = await until(() => ops(1)[0]);
  assert.equal(beat.d, fake.seq);
});

test('heartbeats keep going on the interval Discord names', async () => {
  fake.heartbeatMs = 300; // long enough that a busy machine still answers in time
  const g = connect();
  await until(() => ops(1).length >= 3, 'three heartbeats');
  assert.equal(g.state(), 'connected');
  assert.equal(fake.conns.length, 1, 'answered heartbeats keep the connection');
});

test('an unanswered heartbeat means a dead connection: it resumes, without a new identify', async () => {
  fake.heartbeatMs = 10;
  fake.ackHeartbeats = false;
  fake.onResume = (conn) => {
    fake.ackHeartbeats = true;
    fake.dispatch(conn, 'RESUMED', {});
  };
  const g = connect();
  const resume = await until(() => ops(6)[0], 'a resume');
  assert.equal(resume.d.session_id, 'session-1');
  assert.equal(typeof resume.d.seq, 'number');
  assert.match(resume.conn.url, /^\/resume\?v=10&encoding=json$/, 'on the resume address');
  await until(() => fake.conns[0].closeCode);
  assert.ok(![1000, 1001].includes(fake.conns[0].closeCode), 'a close that keeps the session');
  await until(() => g.state() === 'connected');
  assert.equal(ops(2).length, 1);
});

test('Reconnect (op 7) and a resumable close both resume', async () => {
  const g = connect();
  await until(() => g.state() === 'connected');
  fake.send(fake.last(), { op: 7, d: null });
  await until(() => ops(6).length === 1 && g.state() === 'connected');
  fake.last().ws.close(4000);
  await until(() => ops(6).length === 2 && g.state() === 'connected');
  assert.equal(ops(2).length, 1);
});

test('Invalid Session with false starts a new session', async () => {
  const g = connect();
  await until(() => g.state() === 'connected');
  fake.onResume = (conn) => fake.send(conn, { op: 9, d: false });
  fake.last().ws.close(4000);
  await until(() => ops(2).length === 2 && g.state() === 'connected');
  assert.equal(ops(6).length, 1);
  assert.equal(g.asked(), 2, 'asked for a fresh address');
});

for (const code of [4007, 4009]) {
  test(`close ${code} starts a new session instead of resuming`, async () => {
    const g = connect();
    await until(() => g.state() === 'connected');
    fake.last().ws.close(code);
    await until(() => ops(2).length === 2);
    assert.equal(ops(6).length, 0);
  });
}

for (const [code, reason] of [
  [4004, 'bad-token'],
  [4010, 'refused'],
  [4013, 'refused'],
  [4014, 'refused'],
]) {
  test(`close ${code} is final: no second connection`, async () => {
    fake.onIdentify = (conn) => conn.ws.close(code);
    const g = connect();
    await until(() => g.state() === 'failed');
    assert.equal(g.states.at(-1).reason, reason);
    assert.equal(g.gateway.stopped, true);
    assert.equal(g.gateway.retryTimer, undefined, 'nothing is scheduled');
    assert.equal(fake.conns.length, 1);
  });
}

test('a fatal answer before connecting is final too', async () => {
  const g = connect({
    freshUrl: () => {
      throw new FatalGatewayError('not-in-server');
    },
  });
  await until(() => g.state() === 'failed');
  assert.equal(g.asked(), 1);
  assert.equal(fake.conns.length, 0);
});

test('failing again and again waits longer each time, up to the limit', async () => {
  const g = connect({
    timing: { retryMs: 8, retryMaxMs: 64 },
    freshUrl: () => {
      throw new Error('offline');
    },
  });
  await until(() => g.asked() >= 7);
  await g.gateway.stop();
  // The first retry is quiet ("connecting"); the others say when they will come.
  const waits = g.states.filter((s) => s.state === 'waiting');
  assert.equal(waits[0].reason, 'unreachable');
  waits.slice(0, 5).forEach(({ wait }, n) => {
    const full = Math.min(64, 8 * 2 ** (n + 1));
    assert.ok(wait >= full / 2 - 2 && wait <= full + 2, `retry ${n + 2} waits ${wait} ms, expected up to ${full}`);
  });
});

test('connections that drop right away do not start the waiting over', async () => {
  const g = connect();
  for (let n = 1; n <= 4; n += 1) {
    await until(() => g.state() === 'connected');
    const conn = fake.last();
    conn.ws.close(4000);
    await until(() => fake.last() !== conn);
  }
  assert.ok(g.gateway.attempts >= 4);
});

test('waits as long as Discord says', async () => {
  const g = connect({
    freshUrl: () => {
      throw Object.assign(new Error('limited'), { retryAfterMs: 3_600_000, reason: 'slow-down' });
    },
  });
  await until(() => g.state() === 'waiting');
  const { retryAt, reason } = g.states.at(-1);
  assert.equal(reason, 'slow-down');
  assert.ok(retryAt - Date.now() > 3_500_000);
  assert.equal(g.asked(), 1);
});

test('never sends the token to an address outside Discord', async (t) => {
  let elsewhere = 0;
  const other = await startFakeDiscord();
  t.after(() => other.close());
  other.onIdentify = () => {
    elsewhere += 1;
  };
  const g = connect({ freshUrl: (n) => (n === 1 ? other.gatewayUrl : fake.gatewayUrl) });
  await until(() => g.state() === 'connected');
  assert.equal(other.conns.length, 0);
  assert.equal(elsewhere, 0);
});

test('an address it cannot open is a failed try like any other, not an unhandled rejection', async () => {
  // ws throws on a fragment, before there is any socket.
  const g = connect({ freshUrl: (n) => (n === 1 ? `${fake.gatewayUrl}/#x` : fake.gatewayUrl) });
  await until(() => g.state() === 'connected');
  assert.equal(g.asked(), 2);
  assert.equal(fake.conns.length, 1);
});

test('stop closes with 1000 and nothing comes back', async () => {
  const g = connect();
  await until(() => g.state() === 'connected');
  await g.gateway.stop();
  await until(() => fake.conns[0].closeCode);
  assert.equal(fake.conns[0].closeCode, 1000);
  assert.equal(g.gateway.ws, null);
  assert.equal(fake.conns.length, 1);
});

test('garbage from the other side is a reconnect, not a crash', async () => {
  const g = connect();
  await until(() => g.state() === 'connected');
  for (const junk of ['not json', 'null', '{"op":0,"t":"READY"}']) {
    const conn = fake.last();
    conn.ws.send(junk);
    if (junk.startsWith('{')) conn.ws.close(4000);
    await until(() => fake.last() !== conn && g.state() === 'connected', `a new connection after ${junk}`);
  }
});
