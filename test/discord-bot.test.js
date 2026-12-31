'use strict';

// The Discord bot end to end against a stand-in for Discord: who may do what,
// what people see, what history says, and that the token stays where it is.

const app = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const { startFakeDiscord, until } = require('./helpers/fakeDiscord');
const db = require('../src/db');
const servers = require('../src/services/servers');
const outsidePower = require('../src/services/outsidePower');
const bot = require('../src/integrations/discordBot');
const auth = require('../src/services/auth');

let fake;
let cookie;
const done = []; // power calls that reached the service functions
const SMP = 'srv_smp';
const CREATIVE = 'srv_creative';
const MODS = () => ({ roles: [fake.modRole] });

let opCookie;
/** The cookie of an operator, made on first use. */
async function operator() {
  if (!opCookie) {
    await auth.createUser({ username: 'op', password: 'operatorpass1', role: 'operator' });
    const login = await app.req('POST', '/login', { body: { username: 'op', password: 'operatorpass1' } });
    opCookie = login.setCookie.map((c) => c.split(';')[0]).join('; ');
  }
  return opCookie;
}

test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
  app.seedServer(SMP);
  app.seedServer(CREATIVE);
  db.run("UPDATE servers SET display_name = 'SMP' WHERE id = ?", SMP);
  db.run("UPDATE servers SET display_name = 'Creative' WHERE id = ?", CREATIVE);
  // Stand in for the panel's own power functions: no Docker in tests.
  for (const action of ['start', 'stop', 'restart']) {
    servers[`${action}Server`] = async (id, { actor }) => {
      done.push({ action, id, actor });
      db.run('UPDATE servers SET status = ? WHERE id = ?', action === 'stop' ? 'stopped' : 'starting', id);
    };
  }
  fake = await startFakeDiscord();
  fake.takeOver();
  bot._setTiming({ retryMs: 4, retryMaxMs: 20, invalidSessionMs: [5, 10], closeMs: 50 });
});
test.beforeEach(async () => {
  await bot.stop();
  fake.reset();
  done.length = 0;
  outsidePower._turns.clear();
  db.run("DELETE FROM integrations WHERE kind = 'discord-bot'");
  db.run("DELETE FROM api_keys WHERE provider = 'discord-bot'");
  db.run("DELETE FROM settings WHERE key = 'discord_bot'");
  db.run("UPDATE servers SET status = 'stopped'");
  db.run('DELETE FROM events');
});
test.after(async () => {
  await bot.stop();
  await fake.close();
  await app.stop();
});

const save = (body, as = cookie) => app.req('POST', '/api/settings/discord-bot', { cookie: as, body });
const open = (id, body, as = cookie) => app.req('PUT', `/api/servers/${id}/discord-bot`, { cookie: as, body });
const state = () => bot.getState().state;

async function connect() {
  const r = await save({ enabled: true, guildId: fake.guild, token: fake.token });
  assert.equal(r.status, 200, r.text);
  await until(() => state() === 'connected', 'the bot to connect');
}
const history = (id) =>
  db.all('SELECT actor, type, summary, details_json FROM events WHERE server_id = ? ORDER BY id', id);

test('off by default: no settings, no connection, not a single call', async () => {
  bot.start();
  assert.equal(state(), 'off');
  assert.deepEqual([bot.getState().enabled, bot.getState().hasToken], [false, false]);
  assert.equal(fake.calls.length, 0);
});

test('turning it on needs a token and a server id, and says which is missing', async () => {
  const noToken = await save({ enabled: true, guildId: fake.guild });
  assert.equal(noToken.status, 400);
  assert.match(noToken.json.error, /token/i);
  const noGuild = await save({ enabled: true, guildId: '', token: fake.token });
  assert.equal(noGuild.status, 400);
  assert.match(noGuild.json.error, /ID/);
  assert.equal((await save({ enabled: true, guildId: 'my server', token: fake.token })).status, 400);
  assert.equal((await save({ enabled: true, guildId: fake.guild, token: 'hello' })).status, 400);
  assert.equal(bot.getState().hasToken, false, 'a refused save stores nothing');
});

test('connects, registers exactly four guild commands, and asks for no intents', async () => {
  await connect();
  const put = fake.calls.find((c) => c.method === 'PUT');
  assert.equal(put.path, `/applications/${fake.app}/guilds/${fake.guild}/commands`);
  assert.deepEqual(put.body.map((c) => c.name).sort(), ['restart', 'start', 'status', 'stop']);
  for (const c of put.body) {
    assert.ok(c.description.length <= 100);
    assert.deepEqual(
      [c.options[0].name, c.options[0].type, c.options[0].required, c.options[0].autocomplete],
      ['server', 3, true, true]
    );
  }
  assert.equal(fake.received.find((m) => m.op === 2).d.intents, 0);
  assert.match(fake.calls[0].agent, /^DiscordBot \(https:\/\/.+, .+\)$/);
});

test('the token is encrypted at rest and shows up nowhere else', async () => {
  await connect();
  const row = db.get("SELECT key_cipher FROM api_keys WHERE provider = 'discord-bot'");
  assert.ok(row.key_cipher && !row.key_cipher.includes(fake.token));
  const everything = ['settings', 'events', 'integrations', 'api_keys']
    .map((t) => JSON.stringify(db.all(`SELECT * FROM ${t}`)))
    .join('\n');
  assert.equal(everything.includes(fake.token), false, 'no table holds it in the clear');
  for (const [method, path] of [
    ['GET', '/api/settings/discord-bot'],
    ['GET', '/settings'],
    ['GET', `/servers/${SMP}/discord`],
    ['GET', '/api/events/export?format=json'],
    ['GET', `/api/servers/${SMP}/integrations`],
  ]) {
    const r = await app.req(method, path, { cookie, headers: path.startsWith('/api') ? {} : { Accept: 'text/html' } });
    assert.equal(r.status, 200, path);
    assert.equal(r.text.includes(fake.token), false, path);
    assert.equal(r.text.includes(fake.token.split('.')[2]), false, path);
  }
});

test('nobody listed means nobody: no suggestions, no action', async () => {
  await connect();
  const list = fake.interact('start', { type: 4, server: '', ...MODS() });
  assert.deepEqual((await fake.firstAnswer(list)).data.choices, []);
  const go = fake.interact('start', { server: SMP, ...MODS() });
  assert.match(await fake.finalText(go), /no server by that name/);
  assert.deepEqual(done, []);
  assert.equal(history(SMP).length, 0);
});

test('suggests only the servers this member may use, narrowed by what was typed', async () => {
  await open(SMP, { roleIds: [fake.modRole], userIds: [] });
  await open(CREATIVE, { roleIds: [], userIds: [fake.steve] });
  await connect();
  const choices = async (over) =>
    (await fake.firstAnswer(fake.interact('stop', { type: 4, server: '', ...over }))).data;
  assert.deepEqual((await choices(MODS())).choices, [{ name: 'SMP', value: SMP }]);
  assert.deepEqual((await choices({ user: fake.steve })).choices, [{ name: 'Creative', value: CREATIVE }]);
  assert.deepEqual((await choices({ roles: [fake.otherRole] })).choices, []);
  assert.deepEqual((await choices({ server: 'cre', ...MODS() })).choices, []);
  assert.equal((await choices({ server: 'sm', ...MODS() })).choices.length, 1);
});

for (const [action, words] of [
  ['start', /is starting/],
  ['stop', /has stopped/],
  ['restart', /is starting/],
]) {
  test(`/${action} works for a listed role: private answer, the panel's own function, history`, async () => {
    await open(SMP, { roleIds: [fake.modRole], userIds: [] });
    await connect();
    const i = fake.interact(action, { server: SMP, ...MODS() });
    assert.deepEqual(await fake.firstAnswer(i), { type: 5, data: { flags: 64 } }, 'deferred, only for them');
    assert.match(await fake.finalText(i), words);
    const actor = `Discord: alex (${fake.alex})`;
    assert.deepEqual(done, [{ action, id: SMP, actor }]);
    const asked = history(SMP).find((e) => e.type === 'outside-power');
    assert.equal(asked.actor, actor);
    assert.match(asked.summary, /from Discord\.$/);
    assert.equal(JSON.parse(asked.details_json).discordUserId, fake.alex);
  });
}

test('a listed person needs no role, and a typed name works like a picked one', async () => {
  await open(SMP, { roleIds: [], userIds: [fake.alex] });
  await connect();
  await fake.finalText(fake.interact('start', { server: 'smp' }));
  assert.equal(done.length, 1);
});

test('a server they may not use answers like one that does not exist', async () => {
  await open(SMP, { roleIds: [fake.modRole], userIds: [] });
  await connect();
  const texts = [];
  for (const server of [CREATIVE, 'Creative', 'srv_missing', '', 'x'.repeat(200)]) {
    for (const name of ['stop', 'status']) {
      outsidePower._turns.clear();
      texts.push(await fake.finalText(fake.interact(name, { server, ...MODS() })));
    }
  }
  assert.equal(new Set(texts).size, 1, texts.join('\n'));
  assert.deepEqual(done, []);
  assert.equal(history(CREATIVE).length, 0);
});

test('permission is asked again when the command arrives: a role that was taken away counts at once', async () => {
  await open(SMP, { roleIds: [fake.modRole], userIds: [] });
  await connect();
  await fake.finalText(fake.interact('stop', { server: SMP, ...MODS() }));
  assert.equal(done.length, 1);
  // The member lost the role in Discord.
  assert.match(await fake.finalText(fake.interact('stop', { server: SMP, roles: [] })), /no server by that name/);
  // An admin closed the server in the panel, without a restart of the bot.
  await open(SMP, { roleIds: [], userIds: [] });
  assert.match(await fake.finalText(fake.interact('stop', { server: SMP, ...MODS() })), /no server by that name/);
  assert.equal(done.length, 1);
});

test('ignores other Discord servers, direct messages, other apps, bots, and unknown commands', async () => {
  await open(SMP, { roleIds: [fake.modRole], userIds: [fake.alex] });
  await connect();
  const member = { user: { id: fake.alex, username: 'alex' }, roles: [fake.modRole] };
  const ignored = [
    fake.interact('stop', { server: SMP, guild_id: fake.otherGuild, ...MODS() }),
    fake.interact('stop', { server: SMP, type: 4, guild_id: fake.otherGuild, ...MODS() }),
    fake.interact('stop', { server: SMP, guild_id: undefined, member: undefined, user: member.user, context: 1 }),
    fake.interact('stop', { server: SMP, guild_id: undefined, member }),
    fake.interact('stop', { server: SMP, application_id: '100000000000000777', ...MODS() }),
    fake.interact('stop', { server: SMP, member: { ...member, user: { ...member.user, bot: true } } }),
    fake.interact('kill', { server: SMP, ...MODS() }),
    fake.interact('toString', { server: SMP, ...MODS() }),
    fake.interact('stop', { server: SMP, type: 3, ...MODS() }),
  ];
  await fake.settle();
  assert.deepEqual(
    ignored.map(fake.answered),
    ignored.map(() => false)
  );
  assert.deepEqual(done, []);
});

test('does nothing when Discord no longer takes the answer (an old command after a reconnect)', async () => {
  await open(SMP, { roleIds: [fake.modRole], userIds: [] });
  await connect();
  fake.replies.set('POST /interactions/', () => ({
    status: 404,
    body: { message: 'Unknown interaction', code: 10062 },
  }));
  const i = fake.interact('stop', { server: SMP, ...MODS() });
  await until(() => fake.answered(i));
  await fake.settle();
  assert.deepEqual(done, []);
  assert.deepEqual(
    history(SMP).filter((e) => e.type.startsWith('outside-power')),
    []
  );
});

test('has a budget per person, and one person using it up does not stop another', async () => {
  await open(SMP, { roleIds: [fake.modRole], userIds: [] });
  await connect();
  for (let n = 0; n < 10; n += 1) await fake.finalText(fake.interact('start', { server: SMP, ...MODS() }));
  assert.equal(done.length, 10);
  assert.match(await fake.finalText(fake.interact('stop', { server: SMP, ...MODS() })), /too many requests/i);
  assert.equal(done.length, 10);
  await fake.finalText(fake.interact('stop', { server: SMP, user: fake.steve, username: 'steve', ...MODS() }));
  assert.equal(done.length, 11);
});

test('/status says what is going on without touching the server', async () => {
  await open(SMP, { roleIds: [fake.modRole], userIds: [] });
  await connect();
  assert.equal(await fake.finalText(fake.interact('status', { server: SMP, ...MODS() })), '**SMP** is stopped.');
  db.run("UPDATE servers SET status = 'running' WHERE id = ?", SMP);
  assert.match(await fake.finalText(fake.interact('status', { server: SMP, ...MODS() })), /^\*\*SMP\*\* is running\./);
  assert.deepEqual(done, []);
});

test('/status does not say running while the panel stops or restarts the server', async () => {
  const { guardOp } = require('../src/services/opLock');
  await open(SMP, { roleIds: [fake.modRole], userIds: [] });
  await connect();
  db.run("UPDATE servers SET status = 'running' WHERE id = ?", SMP); // as it stays until the server has exited
  for (const [op, text] of [
    ['stop', '**SMP** is stopping.'],
    ['restart', '**SMP** is restarting.'],
    ['backup', '**SMP** is running.'],
  ]) {
    let finish;
    const under = guardOp(op, () => new Promise((resolve) => (finish = resolve)))(SMP);
    await until(() => finish);
    assert.equal(await fake.finalText(fake.interact('status', { server: SMP, ...MODS() })), text);
    finish();
    await under;
  }
});

test('a failure is said in general words in Discord and lands in history', async (t) => {
  await open(SMP, { roleIds: [fake.modRole], userIds: [] });
  await connect();
  const real = servers.stopServer;
  t.after(() => {
    servers.stopServer = real;
  });
  servers.stopServer = async () => {
    throw Object.assign(new Error('(HTTP code 404) no such container: /var/lib/secret'), { statusCode: 404 });
  };
  const text = await fake.finalText(fake.interact('stop', { server: SMP, ...MODS() }));
  assert.match(text, /did not work/);
  assert.equal(/container|HTTP|secret/.test(text), false);
  assert.deepEqual(
    history(SMP).map((e) => e.type),
    ['discord-bot-access-changed', 'outside-power', 'outside-power-failed']
  );
  servers.stopServer = async () => {
    throw Object.assign(new Error('Cannot stop: a backup operation is in progress'), { status: 409, code: 'BUSY' });
  };
  assert.match(
    await fake.finalText(fake.interact('stop', { server: SMP, ...MODS() })),
    /already running on this server/
  );
});

test("an error of the panel's own that names a custom container stays in the panel", async (t) => {
  await open(SMP, { roleIds: [fake.modRole], userIds: [] });
  await connect();
  const real = servers.startServer;
  t.after(() => {
    servers.startServer = real;
  });
  servers.startServer = async () => {
    throw Object.assign(new Error('Container name "admins-only" is already in use by another Docker container.'), {
      status: 409,
    });
  };
  const text = await fake.finalText(fake.interact('start', { server: SMP, ...MODS() }));
  assert.match(text, /did not work/);
  assert.equal(text.includes('admins'), false);
});

test('two servers with one name: a typed name does nothing, and the suggestions tell them apart', async (t) => {
  db.run("UPDATE servers SET display_name = 'smp ' WHERE id = ?", CREATIVE);
  t.after(() => db.run("UPDATE servers SET display_name = 'Creative' WHERE id = ?", CREATIVE));
  await open(SMP, { roleIds: [fake.modRole], userIds: [] });
  await open(CREATIVE, { roleIds: [fake.modRole], userIds: [] });
  await connect();
  for (const name of ['stop', 'start', 'restart', 'status']) {
    assert.match(await fake.finalText(fake.interact(name, { server: 'SMP', ...MODS() })), /Pick the one you mean/);
  }
  assert.deepEqual(done, []);
  const { data } = await fake.firstAnswer(fake.interact('stop', { type: 4, server: 'smp', ...MODS() }));
  assert.deepEqual(data.choices.map((c) => c.name).sort(), [`SMP (${SMP})`, `smp  (${CREATIVE})`].sort());
  // Picked from the list, or the whole suggestion typed: that one, and the answer says which.
  assert.match(await fake.finalText(fake.interact('stop', { server: CREATIVE, ...MODS() })), /creative/);
  await fake.finalText(fake.interact('stop', { server: `SMP (${SMP})`, ...MODS() }));
  assert.deepEqual(
    done.map((d) => d.id),
    [CREATIVE, SMP]
  );
  // Somebody who may use only one of the two never hears of the other.
  await open(CREATIVE, { roleIds: [], userIds: [] });
  outsidePower._turns.clear();
  assert.equal(await fake.finalText(fake.interact('stop', { server: 'smp', ...MODS() })), '**SMP** has stopped.');
});

test('names cannot ping people or fake formatting', async () => {
  await open(SMP, { roleIds: [fake.modRole], userIds: [] });
  db.run("UPDATE servers SET display_name = '@everyone **x**' WHERE id = ?", SMP);
  await connect();
  const i = fake.interact('status', { server: SMP, ...MODS() });
  assert.equal(await fake.finalText(i), '**\\@everyone \\*\\*x\\*\\*** is stopped.');
  const patch = fake.calls.find((c) => c.method === 'PATCH');
  assert.deepEqual(patch.body.allowed_mentions, { parse: [] });
  db.run("UPDATE servers SET display_name = 'SMP' WHERE id = ?", SMP);
});

test('a wrong token shows as a clear state, after one call and no connection', async () => {
  fake.replies.set('GET /applications/@me', () => ({ status: 401, body: { message: '401: Unauthorized' } }));
  await save({ enabled: true, guildId: fake.guild, token: fake.token });
  await until(() => state() === 'failed');
  assert.match(bot.getState().reason, /did not accept the bot token/);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.conns.length, 0);
});

test('a bot that is not in the server says so and offers the invite link, without retrying', async () => {
  await save({ enabled: true, guildId: fake.otherGuild, token: fake.token });
  await until(() => state() === 'failed');
  const { reason, inviteUrl } = bot.getState();
  assert.match(reason, /not in that Discord server/);
  const url = new URL(inviteUrl);
  assert.equal(url.origin, 'https://discord.com');
  assert.equal(url.searchParams.get('client_id'), fake.app);
  assert.equal(url.searchParams.get('permissions'), '0');
  assert.equal(fake.conns.length, 0);
  // Invited by now: Connect Again is all it takes.
  await save({ enabled: true, guildId: fake.guild });
  await until(() => state() === 'connected');
});

test('an app that sends its commands to a web address is caught before it looks connected', async () => {
  fake.replies.set('GET /applications/@me', () => ({
    status: 200,
    body: { id: fake.app, interactions_endpoint_url: 'https://example.com/x' },
  }));
  await save({ enabled: true, guildId: fake.guild, token: fake.token });
  await until(() => state() === 'failed');
  assert.match(bot.getState().reason, /Interactions Endpoint URL/);
});

test('keeps trying when Discord is down, and waits when no sessions are left', async () => {
  let down = 0;
  fake.replies.set('GET /applications/@me', () => ({ status: (down += 1) && 503 }));
  await save({ enabled: true, guildId: fake.guild, token: fake.token });
  await until(() => down >= 3);
  fake.replies.clear();
  await until(() => state() === 'connected');

  await bot.stop();
  fake.sessionsLeft = 0;
  bot.start();
  await until(() => state() === 'waiting');
  assert.match(bot.getState().reason, /asked the panel to wait/);
  assert.ok(bot.getState().retryInSec > 3000);
});

test('turning it off disconnects, takes the commands away, and ends what was going on', async () => {
  await open(SMP, { roleIds: [fake.modRole], userIds: [] });
  await connect();
  const conn = fake.last();
  const r = await save({ enabled: false, guildId: fake.guild });
  assert.equal(r.json.bot.state, 'off');
  assert.equal(r.json.bot.hasToken, true, 'the token stays for next time');
  await until(() => conn.closeCode);
  assert.equal(conn.closeCode, 1000);
  const last = await until(() => fake.calls.filter((c) => c.method === 'PUT')[1]);
  assert.deepEqual(last.body, []);
});

const puts = () => fake.calls.filter((c) => c.method === 'PUT');
/** Hold back one answer of Discord's until release() is called. */
function hold(key, reply) {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  fake.replies.set(key, async (call) => {
    fake.replies.delete(key);
    await gate;
    return reply(call);
  });
  return release;
}

test('turned off while its commands are being registered: they are taken out again', async () => {
  const release = hold('PUT /applications/', (call) => ({ body: call.body }));
  await save({ enabled: true, guildId: fake.guild, token: fake.token });
  await until(() => puts().length === 1);
  await save({ enabled: false, guildId: fake.guild });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(puts().length, 1, 'waits for the first one, or that would win');
  release();
  await until(() => puts().length === 2);
  assert.deepEqual(puts()[1].body, []);
  assert.equal(fake.conns.length, 0);
  assert.equal(state(), 'off');
});

for (const [status, cleared, why] of [
  [502, true, 'they may be there all the same'],
  [403, false, 'a refusal put nothing there'],
]) {
  test(`turned off while registering, and Discord answers ${status}: ${why}`, async () => {
    const release = hold('PUT /applications/', () => ({ status, body: {} }));
    await save({ enabled: true, guildId: fake.guild, token: fake.token });
    await until(() => puts().length === 1);
    await save({ enabled: false, guildId: fake.guild });
    release();
    if (cleared) await until(() => puts().length === 2);
    else await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(
      puts().map((c) => c.body.length),
      cleared ? [4, 0] : [4]
    );
  });
}

test('turned off while it reads its application: registers nothing', async () => {
  const release = hold('GET /applications/@me', () => ({ body: { id: fake.app } }));
  await save({ enabled: true, guildId: fake.guild, token: fake.token });
  await until(() => fake.calls.length === 1);
  await save({ enabled: false, guildId: fake.guild });
  release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fake.calls.length, 1);
});

test('moved to another Discord server while registering: the old one is cleared before the new one is filled', async () => {
  const release = hold('PUT /applications/', (call) => ({ body: call.body }));
  await save({ enabled: true, guildId: fake.guild, token: fake.token });
  await until(() => puts().length === 1);
  await save({ enabled: true, guildId: fake.otherGuild });
  release();
  await until(() => puts().length === 3);
  assert.deepEqual(
    puts().map((c) => [c.path.includes(fake.guild), c.body.length]),
    [
      [true, 4],
      [true, 0],
      [false, 4],
    ]
  );
});

test('who may use the bot is for admins only, in every list, page and export', async () => {
  await open(SMP, { roleIds: [fake.modRole], userIds: [fake.alex] });
  const op = await operator();
  const html = { Accept: 'text/html' };
  assert.equal((await app.req('GET', '/api/events/export?format=json', { cookie })).text.includes(fake.modRole), true);
  assert.match((await app.req('GET', `/servers/${SMP}/history`, { cookie, headers: html })).text, /Discord bot opened/);
  for (const path of ['/api/events/export?format=json', '/api/events/export?format=csv']) {
    const r = await app.req('GET', path, { cookie: op });
    assert.equal(r.status, 200);
    assert.equal(
      [fake.modRole, fake.alex, 'discord-bot-access'].some((x) => r.text.includes(x)),
      false,
      path
    );
  }
  for (const path of ['/activity', '/', `/servers/${SMP}`, `/servers/${SMP}/history`]) {
    const r = await app.req('GET', path, { cookie: op, headers: html });
    assert.equal(r.status, 200, path);
    assert.equal(/Discord bot opened|discord-bot-access/.test(r.text), false, path);
  }
});

test('who may use it is counted in words, without the kind nobody is in', async () => {
  const cell = async () => {
    const { text } = await app.req('GET', '/settings', { cookie, headers: { Accept: 'text/html' } });
    const others = JSON.parse(text.match(/id="bot-others">(.*?)<\/script>/s)[1]);
    const listed = text.match(/data-th="Open To"[^>]*>(.*?)<\/td>/);
    // A server is in the list or behind Add Server, never in both.
    assert.equal(Boolean(listed), !others.some((s) => s.id === first.id));
    assert.match(text, others.length ? /id="bot-add-server"/ : /Who May Use It/);
    return listed && listed[1].replace(/<[^>]*>/g, '');
  };
  const [first] = servers.listServers();
  for (const [roleIds, userIds, shown, said] of [
    [[fake.modRole], [], '1 role', 'opened to 1 role.'],
    [[], [fake.alex, fake.steve], '2 people', 'opened to 2 people.'],
    [[fake.modRole, fake.otherRole], [fake.alex], '2 roles, 1 person', 'opened to 2 roles and 1 person.'],
    [[], [], null, 'closed to everybody.'],
  ]) {
    await open(first.id, { roleIds, userIds });
    assert.equal(await cell(), shown);
    assert.equal(history(first.id).at(-1).summary, `Discord bot ${said}`);
  }
});

test('too many roles, or a token that is too long, is said in words', async () => {
  const ids = Array.from({ length: 51 }, (_, n) => String(300000000000000100n + BigInt(n)));
  for (const body of [
    { roleIds: ids, userIds: [] },
    { roleIds: [], userIds: ids },
  ]) {
    const r = await open(SMP, body);
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'List up to 50 roles and 50 people. For more people, use a role.');
  }
  const long = await save({ enabled: true, guildId: fake.guild, token: 'x'.repeat(201) });
  assert.equal(long.status, 400);
  assert.match(long.json.error, /too long to be a bot token/);
});

test('a command that is under way when the bot is turned off does nothing', async () => {
  await open(SMP, { roleIds: [fake.modRole], userIds: [] });
  await connect();
  fake.replies.set('POST /interactions/', () => {
    bot.stop(); // between the first answer and the action
    return { status: 204 };
  });
  assert.match(await fake.finalText(fake.interact('stop', { server: SMP, ...MODS() })), /no server by that name/);
  assert.deepEqual(done, []);
});

test('removing the token turns the bot off and forgets the token', async () => {
  await connect();
  const r = await app.req('DELETE', '/api/settings/discord-bot/token', { cookie });
  assert.equal(r.status, 200);
  assert.deepEqual([r.json.bot.enabled, r.json.bot.hasToken, r.json.bot.state], [false, false, 'off']);
  assert.equal(db.get("SELECT 1 AS x FROM api_keys WHERE provider = 'discord-bot'"), undefined);
});

test('lists role names to pick from, without @everyone and the roles of bots', async () => {
  await connect();
  const r = await app.req('GET', '/api/settings/discord-bot/roles', { cookie });
  assert.deepEqual(r.json.roles, [
    { id: fake.modRole, name: 'Moderators' },
    { id: fake.otherRole, name: 'Builders' },
  ]);
});

test('refuses @everyone and things that are not IDs', async () => {
  await connect();
  const everyone = await open(SMP, { roleIds: [fake.guild], userIds: [] });
  assert.equal(everyone.status, 400);
  assert.match(everyone.json.error, /@everyone/);
  assert.equal((await open(SMP, { roleIds: ['Moderators'], userIds: [] })).status, 400);
  assert.deepEqual(bot.getAccess(SMP), { roleIds: [], userIds: [] });
});

test('only an admin sets any of it; an operator with the settings permission does not', async () => {
  const op = await operator();
  for (const [method, path, body] of [
    ['GET', '/api/settings/discord-bot'],
    ['POST', '/api/settings/discord-bot', { enabled: false, guildId: '' }],
    ['POST', '/api/settings/discord-bot/reconnect', {}],
    ['DELETE', '/api/settings/discord-bot/token'],
    ['GET', '/api/settings/discord-bot/roles'],
    ['PUT', `/api/servers/${SMP}/discord-bot`, { roleIds: [fake.modRole], userIds: [] }],
  ]) {
    assert.equal((await app.req(method, path, { cookie: op, body })).status, 403, `${method} ${path}`);
  }
  assert.deepEqual(bot.getAccess(SMP), { roleIds: [], userIds: [] });
  const page = await app.req('GET', `/servers/${SMP}/discord`, { cookie: op, headers: { Accept: 'text/html' } });
  assert.equal(page.status, 200);
  assert.equal(page.text.includes('id="ig-bot"'), false, 'the card is not on their page');
});
