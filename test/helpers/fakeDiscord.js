'use strict';

// A stand-in for Discord on this machine: the HTTP routes the bot calls and a
// gateway that speaks hello, identify, resume, heartbeat. It only knows what
// Discord's docs say, so a test sees what the bot really sends over a socket.

const http = require('node:http');
const { WebSocketServer } = require('ws');

const IDS = {
  app: '100000000000000001',
  guild: '200000000000000002',
  otherGuild: '200000000000000099',
  modRole: '300000000000000003',
  otherRole: '300000000000000004',
  alex: '400000000000000004',
  steve: '400000000000000005',
};
// Shaped like a bot token, and obviously not one.
const TOKEN = 'not-a-real-token.test01.not-a-real-token-for-tests-only';

/** Poll until `check` is truthy; rejects after five seconds. */
async function until(check, what = 'the expected state') {
  const giveUp = Date.now() + 5000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > giveUp) throw new Error(`Waited five seconds for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function startFakeDiscord() {
  /** Every HTTP call: { method, path, auth, body }. */
  const calls = [];
  /** Every gateway message the bot sent: { conn, op, d }. */
  const received = [];
  /** Every gateway connection: { ws, url, closeCode }. */
  const conns = [];
  const fake = {
    ...IDS,
    token: TOKEN,
    calls,
    received,
    conns,
    heartbeatMs: 40_000,
    ackHeartbeats: true,
    /** What to do with an IDENTIFY; default READY. */
    onIdentify: (conn) => fake.ready(conn),
    onResume: (conn) => fake.dispatch(conn, 'RESUMED', {}),
    /** Override an answer: 'METHOD /path-prefix' -> (call) => ({ status, body }), or a promise of it. */
    replies: new Map(),
    sessionsLeft: 1000,
    seq: 0,
  };

  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const call = {
      method: req.method,
      path: String(req.url),
      auth: req.headers.authorization,
      agent: req.headers['user-agent'],
      body: text ? JSON.parse(text) : undefined,
    };
    calls.push(call);
    const { status = 200, body } = await answer(call);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  });

  function answer(call) {
    for (const [key, reply] of fake.replies) {
      if (`${call.method} ${call.path}`.startsWith(key)) return reply(call);
    }
    const open = call.path.startsWith('/interactions/') || call.path.startsWith('/webhooks/');
    if (!open && call.auth !== `Bot ${TOKEN}`) return { status: 401, body: { message: '401: Unauthorized', code: 0 } };
    if (call.path === '/applications/@me') return { body: { id: IDS.app, name: 'Test Bot', bot_public: false } };
    if (call.path === '/gateway/bot') {
      return {
        body: {
          url: fake.gatewayUrl,
          shards: 1,
          session_start_limit: {
            total: 1000,
            remaining: fake.sessionsLeft,
            reset_after: 3_600_000,
            max_concurrency: 1,
          },
        },
      };
    }
    if (call.path === `/applications/${IDS.app}/guilds/${IDS.guild}/commands`) return { body: call.body };
    if (call.path === `/guilds/${IDS.guild}/roles`) {
      return {
        body: [
          { id: IDS.guild, name: '@everyone', position: 0, managed: false },
          { id: IDS.otherRole, name: 'Builders', position: 1, managed: false },
          { id: IDS.modRole, name: 'Moderators', position: 2, managed: false },
          { id: '300000000000000009', name: 'Test Bot', position: 3, managed: true },
        ],
      };
    }
    if (open) return { status: call.method === 'POST' ? 204 : 200, body: call.method === 'POST' ? undefined : {} };
    return { status: 404, body: { message: 'Unknown Guild', code: 10004 } };
  }

  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws, req) => {
    const conn = { ws, url: String(req.url), closeCode: 0 };
    conns.push(conn);
    ws.on('error', () => {});
    ws.on('close', (code) => {
      conn.closeCode = code;
    });
    ws.on('message', (raw) => {
      const { op, d } = JSON.parse(String(raw));
      received.push({ conn, op, d });
      if (op === 1 && fake.ackHeartbeats) fake.send(conn, { op: 11 });
      if (op === 2) fake.onIdentify(conn, d);
      if (op === 6) fake.onResume(conn, d);
    });
    fake.send(conn, { op: 10, d: { heartbeat_interval: fake.heartbeatMs } });
  });

  fake.send = (conn, msg) => conn.ws.send(JSON.stringify(msg));
  fake.dispatch = (conn, t, d) => fake.send(conn, { op: 0, t, s: ++fake.seq, d });
  fake.ready = (conn) =>
    fake.dispatch(conn, 'READY', {
      v: 10,
      user: { id: IDS.app, username: 'test-bot' },
      guilds: [],
      session_id: `session-${conns.length}`,
      resume_gateway_url: `${fake.gatewayUrl}/resume`,
      application: { id: IDS.app, flags: 0 },
    });

  let interactions = 0;
  /** Send an interaction the way Discord does. Returns it; its answers are found with answerTo(). */
  fake.interact = (name, { server: value, user = IDS.alex, username = 'alex', roles = [], type = 2, ...over } = {}) => {
    interactions += 1;
    const interaction = {
      id: String(500000000000000000n + BigInt(interactions)),
      token: `interaction-secret-${interactions}`,
      application_id: IDS.app,
      type,
      guild_id: IDS.guild,
      context: 0,
      member: { user: { id: user, username, global_name: 'Not Their Real Name' }, roles },
      data: { name, options: value === undefined ? [] : [{ type: 3, name: 'server', value, focused: type === 4 }] },
      ...over,
    };
    fake.dispatch(conns[conns.length - 1], 'INTERACTION_CREATE', interaction);
    return interaction;
  };
  const callFor = (i, method) => calls.find((c) => c.method === method && c.path.includes(`/${i.token}/`));
  /** The first answer to an interaction (the callback). */
  fake.firstAnswer = (i) => until(() => callFor(i, 'POST'), 'the first answer').then((c) => c.body);
  /** The text the person ends up seeing. */
  fake.finalText = (i) => until(() => callFor(i, 'PATCH'), 'the final answer').then((c) => c.body.content);
  fake.answered = (i) => Boolean(callFor(i, 'POST'));
  /** Resolves once everything sent so far was handled: a marked suggestion request goes round. */
  fake.settle = async () => {
    const probe = fake.interact('status', { type: 4, server: '', user: IDS.steve, username: 'probe' });
    await fake.firstAnswer(probe);
  };

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  fake.api = `http://127.0.0.1:${port}`;
  fake.gatewayUrl = `ws://127.0.0.1:${port}`;
  fake.last = () => conns[conns.length - 1];
  fake.reset = () => {
    calls.length = 0;
    received.length = 0;
    conns.length = 0;
    fake.replies.clear();
    fake.heartbeatMs = 40_000;
    fake.ackHeartbeats = true;
    fake.sessionsLeft = 1000;
    fake.onIdentify = (conn) => fake.ready(conn);
    fake.onResume = (conn) => fake.dispatch(conn, 'RESUMED', {});
  };
  fake.close = async () => {
    for (const { ws } of conns) ws.terminate();
    wss.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  /** Point the bot at this stand-in. */
  fake.takeOver = () => {
    const { endpoints } = require('../../src/integrations/discordApi');
    endpoints.api = fake.api;
    endpoints.isGateway = (url) => url.hostname === '127.0.0.1' && url.port === String(port);
  };
  return fake;
}

module.exports = { startFakeDiscord, until, IDS, TOKEN };
