'use strict';

// Automations: what may be saved, what a command may become once a name from the
// game is filled in, what sets one off, and everything that keeps them from
// running wild. Docker, Discord, backups and restarts are stand-ins.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
require('../src/db/migrate').migrate();
const db = require('../src/db');

const containers = require('../src/docker/containers');
/** @type {string[][]} what reached a console, without `rcon-cli --` */
const sent = [];
let answer = () => '';
let exitCode = 0;
let containerStatus = 'running';
containers.execCaptureChecked = async (id, args) => {
  const words = args.slice(2);
  if (words[0] !== 'list') sent.push(words);
  return { stdout: answer(words), exitCode };
};
containers.inspectStatus = async () => ({ exists: true, status: containerStatus });

const backups = require('../src/services/backups');
const made = [];
let backupImpl = async () => {};
backups.createBackup = async (id, opts) => {
  made.push([id, opts.reason, opts.actor]);
  return backupImpl(id);
};
let redundant = false;
backups.isScheduledBackupRedundant = async () => redundant;

const servers = require('../src/services/servers');
const restarts = [];
let restartImpl = async () => {};
servers.restartServer = async (id, opts) => {
  restarts.push([id, opts.actor]);
  return restartImpl();
};

const discord = require('../src/integrations/discord');
const posts = [];
let discordReady = true;
let discordTakes = true;
discord.getConfig = () => ({ enabled: discordReady, hasWebhook: discordReady, events: {} });
discord.notify = async (id, kind, message) => {
  posts.push([id, kind, message]);
  return discordTakes;
};

const indexer = require('../src/storage/indexer');
let freeGb = 500;
const realDiskFree = indexer.diskFree;
indexer.diskFree = async () => ({ free: 0, unreserved: freeGb * 1024 ** 3, total: 1000 * 1024 ** 3 });

const liveCache = require('../src/services/liveCache');
let players = null;
liveCache.get = () => ({ players });

const { dataPath } = require('../src/storage/pathGuard');
const auth = require('../src/services/auth');
const permissions = require('../src/services/permissions');
const { recordEvent } = require('../src/events');
const { EVENTS, ACTIONS, EXAMPLES } = require('../src/automations/catalog');
const commands = require('../src/automations/commands');
const automations = require('../src/automations');
const engine = require('../src/automations/engine');

const MINUTE = 60_000;
let admin;
let n = 0;

function server(name) {
  n += 1;
  const id = `srv_auto${n}`;
  db.run(
    `INSERT INTO servers (id, display_name, type, status, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb)
     VALUES (?, ?, 'PAPER', 'running', ?, ?, 'secret-cipher', 1024, 1536)`,
    id,
    name || id,
    28800 + n * 2,
    28801 + n * 2
  );
  return id;
}

const history = (id, type) =>
  db.all('SELECT * FROM events WHERE server_id = ? AND type = ? ORDER BY id', id, type).map((e) => e.summary);
const add = (id, spec, user = admin) => automations.create(id, spec, user);
const setStatus = (id, status) => db.run('UPDATE servers SET status = ? WHERE id = ?', status, id);
const join = (id, player, at = new Date().toISOString()) => engine.playerMoved(id, 'join', player, at);
const refused = (spec, pattern) => assert.throws(() => automations.validate(spec), pattern);

test.before(async () => {
  engine.configure({ joinDelayMs: 0, joinRetryMs: [1, 1, 1, 1], discordRetryMs: [], busyRetryMs: 1 });
  admin = await auth.createUser({ username: 'boss', password: 'bosspassword1', role: 'admin' }, { actor: 'test' });
});

test.beforeEach(() => {
  db.run('DELETE FROM automations');
  engine.reset();
  sent.length = made.length = restarts.length = posts.length = 0;
  answer = () => '';
  exitCode = 0;
  containerStatus = 'running';
  backupImpl = async () => {};
  restartImpl = async () => {};
  redundant = false;
  discordReady = discordTakes = true;
  freeGb = 500;
  players = null;
});

// ------------------------------------------------------------------ saving

test('every example can be saved as it is', () => {
  const id = server();
  for (const example of EXAMPLES) add(id, example);
  assert.equal(automations.list(id).length, EXAMPLES.length);
});

test('no automation can set off another: nothing that starts a server hangs on it starting or stopping', () => {
  for (const event of ['server-ready', 'server-stop', 'server-crash', 'backup-failed']) {
    assert.ok(!EVENTS[event].actions.includes('restart'), event);
  }
  assert.ok(!EVENTS['backup-failed'].actions.includes('backup'));
  refused({ event: 'server-ready', action: 'restart' }, /can't restart the server/);
  refused({ event: 'toString', action: 'say', text: 'x' }, /Pick what/);
  for (const e of Object.values(EVENTS)) for (const a of e.actions) assert.ok(ACTIONS[a]);
});

test('a text can only be filled in from the fixed list, where it makes sense', () => {
  automations.validate({ event: 'player-join', action: 'say', text: '{player} {server} {online}' });
  for (const text of ['{rcon_password}', '{ip}', '{world}', '{free}']) {
    refused(
      { event: 'player-join', action: 'say', text },
      /can't be used here\. These can: \{player\}, \{server\}, \{online\}\./
    );
  }
  refused({ event: 'server-ready', action: 'notify', text: 'Hi {player}' }, /can't be used here/);
  refused({ event: 'player-join', action: 'say', text: ' \n ' }, /Type the message/);
  refused({ event: 'player-join', action: 'say', text: 'x'.repeat(257) }, /256/);
  refused({ event: 'server-empty', minutes: 7, action: 'backup' }, /pick one of the choices/);
});

test('a command that stops the server, or hands out rights because someone joined, is refused', () => {
  const playerEvent = { player: true };
  const other = { player: false };
  for (const c of [
    'stop',
    '/stop',
    'STOP',
    'minecraft:stop',
    'restart',
    'execute as @a run stop',
    'execute at Steve run execute as @a run minecraft:stop',
    'return run stop',
  ]) {
    assert.ok(commands.problem(commands.clean(c), playerEvent), c);
    assert.ok(commands.problem(commands.clean(c), other), c);
  }
  for (const c of ['op {player}', 'minecraft:op {player}', 'whitelist off', 'execute as {player} run ban Alex']) {
    assert.ok(commands.problem(commands.clean(c), playerEvent), c);
  }
  assert.equal(commands.problem('whitelist reload', other), null);
  assert.ok(commands.problem('{player} hi', playerEvent), 'a name as the command');
  assert.ok(commands.problem('execute as @a run {player}', playerEvent), 'a name as the nested command');
  assert.ok(commands.problem('give {server} dirt', playerEvent), 'server names are not for commands');
  assert.ok(commands.problem('give {player} dirt', other), 'no player here');
  assert.equal(commands.problem('say time to run stop signs', playerEvent), null);
  assert.equal(commands.problem('give {player} minecraft:bread 16', playerEvent), null);
});

test('only a real player name is ever filled into a command, as one word', () => {
  const event = { player: true };
  assert.deepEqual(commands.build('give {player} bread', event, 'Steve_1'), ['give', 'Steve_1', 'bread']);
  assert.deepEqual(commands.build('give {player} bread', event, '.Bedrock'), ['give', '.Bedrock', 'bread']);
  for (const name of ['@a', 'a b', 'Steve run stop', 'x\nstop', '', null, '{player}', '--help', 'a'.repeat(30)]) {
    assert.throws(() => commands.build('give {player} bread', event, name), /not a player name/, String(name));
  }
});

test('a server has a limit, and an automation is reached only through its own server', () => {
  const id = server();
  const other = server();
  const a = add(id, { event: 'player-join', action: 'say', text: 'hi' });
  assert.throws(() => automations.remove(other, a.id, admin), { status: 404 });
  for (let i = 1; i < automations.MAX_PER_SERVER; i += 1) add(id, { event: 'player-join', action: 'say', text: 'hi' });
  assert.throws(() => add(id, { event: 'player-join', action: 'say', text: 'hi' }), { status: 409 });
});

// ------------------------------------------------------------------ joining

test('a join sends the message as data, never as console text', async () => {
  const id = server('My "Server"');
  answer = (words) => (words[0] === 'list' ? 'There are 2 of a max of 20 players online: Steve, Alex' : '');
  add(id, { event: 'player-join', action: 'say', text: 'Hi {player} on {server}, {online} here' });
  await join(id, 'Steve');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].slice(0, 2), ['tellraw', '@a']);
  assert.match(JSON.stringify(JSON.parse(sent[0][2])), /Hi Steve on My \\"Server\\", 2 here/);
  assert.deepEqual(history(id, 'automation-ran').length, 1);
  assert.equal(automations.list(id)[0].runs, 1);
});

test('a name that is not a player name does nothing', async () => {
  const id = server();
  add(id, { event: 'player-join', action: 'command', command: 'give {player} bread' });
  for (const name of ['@a', 'a b', '§cSteve']) await join(id, name);
  assert.deepEqual(sent, []);
});

test('a value that looks like a placeholder is not filled in again', async () => {
  const id = server('{player}');
  add(id, { event: 'player-join', action: 'say', text: '{server}!' });
  await join(id, 'Steve');
  assert.match(sent[0][2], /\{player\}!/);
});

test('first join: not for someone the record or the world already knows', async () => {
  const id = server();
  add(id, { event: 'player-first-join', action: 'whisper', text: 'Welcome {player}' });
  const at = new Date().toISOString();
  const seen = (player, ts) =>
    db.run('INSERT INTO player_events (server_id, player, type, ts) VALUES (?, ?, ?, ?)', id, player, 'join', ts);
  seen('Steve', at); // this very join
  await join(id, 'Steve', at);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][1], 'Steve');

  seen('Alex', '2020-01-01T00:00:00.000Z');
  await join(id, 'Alex', at);
  assert.equal(sent.length, 1, 'the record knows Alex');

  const uuid = '11111111-2222-3333-4444-555555555555';
  const world = dataPath('servers', id, 'world', 'playerdata');
  fs.mkdirSync(world, { recursive: true });
  fs.writeFileSync(dataPath('servers', id, 'usercache.json'), JSON.stringify([{ uuid, name: 'Kai' }]));
  const file = path.join(world, `${uuid}.dat`);
  fs.writeFileSync(file, 'x');
  fs.utimesSync(file, new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
  await join(id, 'Kai', at);
  assert.equal(sent.length, 1, 'the world knows Kai');
});

// ------------------------------------------------------------------- limits

test('the same player sets it off once a minute; many players until it needs a rest, said once', async () => {
  const id = server();
  const a = add(id, { event: 'player-join', action: 'command', command: 'give {player} bread' });
  await join(id, 'Steve');
  await join(id, 'steve');
  assert.equal(sent.length, 1);
  for (let i = 1; i < engine.BURST + 10; i += 1) await join(id, `P${i}`);
  assert.equal(sent.length, engine.BURST);
  assert.equal(history(id, 'automation-paused').length, 1);
  assert.match(history(id, 'automation-paused')[0], /resting for 10 minutes, because it ran 30 times/);
  assert.ok(engine.pausedUntil(a.key));
  assert.equal(engine.pausedUntil(a.key, Date.now() + engine.BURST_MS + 1000), null);
  assert.equal(automations.listFor(id, admin)[0].paused, true);
});

test('one automation resting does not hold back another', async () => {
  const id = server();
  add(id, { event: 'player-join', action: 'command', command: 'give {player} bread' });
  for (let i = 0; i < engine.BURST + 1; i += 1) await join(id, `P${i}`);
  add(id, { event: 'player-leave', action: 'command', command: 'say bye {player}' });
  sent.length = 0;
  await engine.playerMoved(id, 'leave', 'Steve', new Date().toISOString());
  assert.deepEqual(sent, [['say', 'bye', 'Steve']]);
});

// -------------------------------------------------------------------- owner

test('it stops when the person it acts for loses the permission, and says why', async () => {
  const id = server();
  const owner = await auth.createUser(
    { username: 'olga', password: 'olgapassword1', role: 'viewer' },
    { actor: 'test' }
  );
  permissions.setGrant(owner.id, id, ['view', 'console'], { actor: 'test' });
  const a = add(id, { event: 'player-join', action: 'command', command: 'give {player} bread' }, owner);
  await join(id, 'Steve');
  assert.equal(sent.length, 1);

  permissions.setGrant(owner.id, id, ['view'], { actor: 'test' });
  assert.equal(automations.listFor(id, admin)[0].enabled, false, 'the list says so before it would run');
  await join(id, 'Alex');
  assert.equal(sent.length, 1);
  assert.equal(automations.get(id, a.id).enabled, false);
  assert.ok(!history(id, 'automation-off')[0].includes('olga'), 'who may do what is for admins');
  assert.match(
    history(id, 'automation-off')[0],
    /because the person who set it up may no longer do that on this server/
  );

  automations.setEnabled(id, a.id, true, admin);
  await join(id, 'Kai');
  assert.equal(sent.length, 2, 'whoever turns it on takes it over');
});

test('it stops when the account behind it is deleted', async () => {
  const id = server();
  const owner = await auth.createUser(
    { username: 'gone', password: 'gonepassword1', role: 'operator' },
    { actor: 'test' }
  );
  const a = add(id, { event: 'player-join', action: 'command', command: 'give {player} bread' }, owner);
  db.run('DELETE FROM users WHERE id = ?', owner.id);
  await join(id, 'Steve');
  assert.deepEqual(sent, []);
  assert.match(automations.get(id, a.id).offReason, /account of the person who set it up is gone/);
});

test('making one that restarts takes the power permission too', async () => {
  const id = server();
  const u = await auth.createUser({ username: 'conny', password: 'connypassword1', role: 'viewer' }, { actor: 'test' });
  permissions.setGrant(u.id, id, ['view', 'console'], { actor: 'test' });
  assert.throws(() => add(id, { event: 'server-empty', minutes: 5, action: 'restart' }, u), { status: 403 });
  const a = add(id, { event: 'server-empty', minutes: 5, action: 'restart' });
  for (const change of [
    () => automations.update(id, a.id, { event: 'player-join', action: 'say', text: 'x' }, u),
    () => automations.setEnabled(id, a.id, false, u),
    () => automations.remove(id, a.id, u),
  ]) {
    assert.throws(change, { status: 403 });
  }
  await assert.rejects(engine.test(id, a.id, {}, u), { status: 403 });
  assert.deepEqual(restarts, []);
});

// ------------------------------------------------- stopped, busy, going wrong

test('a stopped server, a refused command and a silent console are told apart', async () => {
  const id = server();
  add(id, { event: 'player-join', action: 'command', command: 'give {player} bread' });
  const last = () => automations.list(id)[0];
  containerStatus = 'stopped';
  await join(id, 'A1');
  assert.deepEqual([last().lastStatus, last().lastNote], ['skipped', 'The server was not running.']);
  containerStatus = 'running';
  answer = () => 'Unknown or incomplete command, see below for error\ngive<--[HERE]';
  await join(id, 'A2');
  assert.deepEqual([last().lastStatus, last().lastNote], ['failed', 'The server did not accept the command.']);
  answer = () => 'Failed to connect';
  exitCode = 1;
  await join(id, 'A3');
  assert.equal(last().lastNote, "The server's console did not answer.");
  assert.equal(history(id, 'automation-failed').length, 2);
  assert.ok(!history(id, 'automation-failed').some((s) => /bread/.test(s)), 'the command stays out of the history');
});

test('a player who left again before the whisper is a skip, not a failure', async () => {
  const id = server();
  add(id, { event: 'player-join', action: 'whisper', text: 'hi' });
  answer = () => 'No player was found';
  await join(id, 'Steve');
  assert.equal(automations.list(id)[0].lastStatus, 'skipped');
  assert.deepEqual(history(id, 'automation-failed'), []);
});

test('what the server answered is told apart: nobody there, refused, and its own words for the rest', async () => {
  const id = server();
  add(id, { event: 'player-leave', action: 'command', command: 'give {player} bread' });
  let k = 0;
  const after = async (words) => {
    answer = () => words;
    await engine.playerMoved(id, 'leave', `Q${(k += 1)}`, new Date().toISOString());
    const [a] = automations.list(id);
    return [a.lastStatus, a.lastAnswer];
  };
  for (const words of [
    'No player was found',
    'That player does not exist',
    'That player cannot be found',
    "Entity 'Steve' cannot be found",
    'No entity was found',
    'Error: Player not found.',
  ]) {
    assert.deepEqual(await after(words), ['skipped', null], words);
  }
  for (const words of ["Unknown item 'minecraft:bred'", 'Invalid name', 'An unexpected error occurred trying to run']) {
    assert.deepEqual(await after(words), ['failed', words], words);
  }
  assert.deepEqual(await after('Something else entirely'), ['answered', 'Something else entirely']);
  assert.deepEqual(await after(''), ['ok', null]);
  assert.ok(!db.all('SELECT summary FROM events WHERE server_id = ?', id).some((e) => /entirely|bred/.test(e.summary)));
});

test('a slow login: it waits until the server knows the player, and tries again', async () => {
  const id = server();
  add(id, { event: 'player-first-join', action: 'command', command: 'give {player} minecraft:bread 16' });
  let lists = 0;
  let gives = 0;
  answer = ([name]) => {
    if (name === 'list') {
      lists += 1;
      return lists < 2
        ? 'There are 0 of a max of 20 players online:'
        : 'There are 1 of a max of 20 players online: Steve';
    }
    gives += 1;
    return gives < 2 ? 'No player was found' : 'Gave 16 [Bread] to Steve';
  };
  await join(id, 'Steve');
  assert.deepEqual([lists, gives], [3, 2]);
  const [a] = automations.list(id);
  assert.deepEqual([a.lastStatus, a.lastAnswer, a.runs], ['answered', 'Gave 16 [Bread] to Steve', 1]);
  assert.equal(history(id, 'automation-ran').length, 1);
});

test('someone who is really gone is not waited for forever', async () => {
  const id = server();
  add(id, { event: 'player-first-join', action: 'say', text: 'Welcome {player}' });
  answer = () => 'There are 1 of a max of 20 players online: Alex';
  await join(id, 'Steve');
  assert.deepEqual(sent, [], 'no welcome for someone who already left');
  assert.equal(automations.list(id)[0].lastStatus, 'skipped');
});

test('a deleted server and a deleted or switched-off automation do nothing', async () => {
  const id = server();
  const a = add(id, { event: 'player-join', action: 'command', command: 'give {player} bread' });
  automations.setEnabled(id, a.id, false, admin);
  await join(id, 'Steve');
  automations.setEnabled(id, a.id, true, admin);
  db.run("UPDATE servers SET deleted_at = datetime('now') WHERE id = ?", id);
  await join(id, 'Alex');
  assert.deepEqual(sent, []);
});

// ---------------------------------------------------------------- the looks

/** Somebody was there, left, and `minutes` went by. */
async function emptyFor(minutes) {
  engine.reset();
  const t = Date.now() + MINUTE;
  await engine.tick(t);
  players = { online: 1, names: [], at: t };
  await engine.tick(t);
  players = { online: 0, names: [], at: t };
  await engine.tick(t);
  await engine.tick(t + minutes * MINUTE);
}

/** Look at `minutes` after `t0`. */
const lookAt = (t0, minutes) => engine.tick(t0 + minutes * MINUTE);

test('ready: once, when it answers after having been down, not when the panel starts', async () => {
  const id = server();
  add(id, { event: 'server-ready', action: 'command', command: 'say up' });
  await engine.tick();
  assert.deepEqual(sent, [], 'already running when the panel started');
  setStatus(id, 'starting');
  await engine.tick();
  assert.deepEqual(sent, []);
  setStatus(id, 'running');
  await engine.tick();
  await engine.tick();
  setStatus(id, 'unhealthy');
  await engine.tick();
  setStatus(id, 'running');
  await engine.tick();
  assert.equal(sent.length, 1);
});

test('stop: a Force Stop counts, although it reads as crashed a moment later', async () => {
  const id = server();
  add(id, { event: 'server-stop', action: 'notify', text: 'down' });
  const t0 = Date.now();
  await engine.tick(t0);
  recordEvent({ serverId: id, type: 'killed', summary: 'Killed.' });
  setStatus(id, 'stopped');
  await engine.tick(t0 + 1000);
  setStatus(id, 'crashed');
  await engine.tick(t0 + 6000);
  await engine.tick(t0 + 30_000);
  await engine.tick(t0 + 60_000);
  assert.equal(posts.length, 1);
});

test('stop: only when it stays stopped, and not as part of a restart', async () => {
  const id = server();
  add(id, { event: 'server-stop', action: 'notify', text: 'down' });
  const t0 = Date.now();
  await engine.tick(t0);
  const event = (type) => recordEvent({ serverId: id, type, summary: 'x.' });

  event('restart-requested');
  event('stopped');
  setStatus(id, 'stopped');
  await lookAt(t0, 1);
  await lookAt(t0, 2);
  assert.equal(posts.length, 0, 'a slow restart');
  event('started');
  setStatus(id, 'running');
  await lookAt(t0, 3);

  event('stopped');
  setStatus(id, 'stopped');
  await lookAt(t0, 4);
  assert.equal(posts.length, 0, 'waits a moment');
  await lookAt(t0, 5);
  await lookAt(t0, 6);
  assert.equal(posts.length, 1);
});

test('sleep: falling asleep is a stop, waking up ends in ready, and a restart does not wake it', async () => {
  const id = server();
  add(id, { event: 'server-stop', action: 'backup' });
  add(id, { event: 'server-ready', action: 'command', command: 'say up' });
  const restart = add(id, { event: 'server-empty', minutes: 5, action: 'restart' });
  const t0 = Date.now() + MINUTE;
  players = { online: 1, names: [], at: t0 };
  await lookAt(t0, 0);
  players = null;
  containerStatus = 'stopped';
  recordEvent({ serverId: id, type: 'asleep', summary: 'Nobody was playing.' });
  setStatus(id, 'sleeping');
  await lookAt(t0, 1);
  await lookAt(t0, 2);
  await lookAt(t0, 3);
  assert.equal(made.length, 1);
  await lookAt(t0, 7);
  assert.equal(restarts.length, 0);
  assert.equal(automations.get(id, restart.id).lastNote, 'The server was not running.');

  containerStatus = 'running';
  setStatus(id, 'running'); // no look while it was starting
  await lookAt(t0, 8);
  assert.deepEqual(sent, [['say', 'up']]);
});

test('crash: tells Discord', async () => {
  const id = server();
  add(id, { event: 'server-crash', action: 'notify', text: '{server} crashed' });
  recordEvent({ serverId: id, type: 'crashed', summary: 'Old.' });
  await engine.tick();
  assert.equal(posts.length, 0, 'what happened before the panel started is not replayed');
  recordEvent({ serverId: id, type: 'crashed', summary: 'New.' });
  await engine.tick();
  await engine.tick();
  assert.equal(posts.length, 1);
  assert.equal(posts[0][1], 'crash');
});

test('empty: after the time, once, and only when somebody had been there', async () => {
  const id = server();
  const t0 = Date.now() + MINUTE;
  answer = () => 'There are 0 of a max of 20 players online:';
  add(id, { event: 'server-empty', minutes: 5, action: 'restart' });
  const online = async (count, minutes) => {
    players = { online: count, names: [], at: t0 + minutes * MINUTE };
    await lookAt(t0, minutes);
  };
  await online(0, 0);
  await online(0, 10);
  assert.equal(restarts.length, 0, 'nobody has joined since it started');
  await online(1, 11);
  await online(0, 12);
  await online(0, 16);
  assert.equal(restarts.length, 0, 'four minutes');
  await online(0, 17);
  await online(0, 30);
  assert.deepEqual(restarts, [[id, 'automation']]);

  // The restart: a fresh start with nobody on it must not lead to the next one.
  setStatus(id, 'starting');
  await online(0, 31);
  setStatus(id, 'running');
  await online(0, 32);
  await online(0, 600);
  assert.equal(restarts.length, 1);
});

test('empty: the minutes go on counting when the server falls asleep first', async () => {
  const id = server();
  const t0 = Date.now() + MINUTE;
  add(id, { event: 'server-empty', minutes: 30, action: 'backup' });
  players = { online: 1, names: [], at: t0 };
  await lookAt(t0, 0);
  players = { online: 0, names: [], at: t0 + MINUTE };
  await lookAt(t0, 1);
  players = null;
  setStatus(id, 'stopped'); // for as long as its log is read
  await lookAt(t0, 11);
  setStatus(id, 'sleeping');
  await lookAt(t0, 12);
  assert.equal(made.length, 0);
  await lookAt(t0, 31);
  await lookAt(t0, 40);
  assert.equal(made.length, 1);
});

test('empty: one saved while the server was already empty waits for the next time', async () => {
  const id = server();
  const t0 = Date.now() - 10 * MINUTE;
  await engine.tick(t0);
  players = { online: 1, names: [], at: t0 + 1000 };
  await engine.tick(t0 + 1000);
  players = { online: 0, names: [], at: t0 + 2000 };
  await engine.tick(t0 + 2000);
  add(id, { event: 'server-empty', minutes: 5, action: 'backup' });
  await engine.tick();
  assert.deepEqual(made, []);
});

test('restart: never with someone online, never twice in six hours, never when nobody can tell', async () => {
  const id = server();
  const a = add(id, { event: 'server-empty', minutes: 1, action: 'restart' });
  const empty = () => emptyFor(1);
  answer = () => 'There are 1 of a max of 20 players online: Steve';
  await empty();
  assert.equal(automations.get(id, a.id).lastNote, 'Someone had joined again.');
  answer = () => 'what?';
  await empty();
  assert.deepEqual(restarts, []);
  answer = () => 'There are 0 of a max of 20 players online:';
  await empty();
  assert.equal(restarts.length, 1, 'the skips before did not use up the six hours');
  await empty();
  assert.equal(restarts.length, 1);
  assert.equal(automations.get(id, a.id).lastNote, 'It had already run in the last 6 hours.');
});

test('a backup and a restart for the same empty time both happen', async () => {
  const id = server();
  const { guardOp } = require('../src/services/opLock');
  const order = [];
  const realRestart = servers.restartServer;
  const realBackup = backups.createBackup;
  let finish;
  const held = new Promise((resolve) => (finish = resolve));
  backups.createBackup = guardOp('backup', async () => {
    order.push('backup');
    await held;
  });
  servers.restartServer = guardOp('restart', async () => order.push('restart'));
  let asked = 0;
  answer = () => {
    asked += 1;
    if (asked === 3) finish(); // it asks again before each try
    return 'There are 0 of a max of 20 players online:';
  };
  try {
    add(id, { event: 'server-empty', minutes: 5, action: 'backup' });
    const restart = add(id, { event: 'server-empty', minutes: 5, action: 'restart' });
    await emptyFor(5);
    assert.deepEqual(order, ['backup', 'restart']);
    assert.ok(asked >= 3);
    assert.equal(automations.get(id, restart.id).lastStatus, 'ok');
  } finally {
    servers.restartServer = realRestart;
    backups.createBackup = realBackup;
  }
});

test('a restart that waits is dropped when someone joins, and never getting a turn is not a try', async () => {
  const id = server();
  const a = add(id, { event: 'server-empty', minutes: 1, action: 'restart' });
  let online = 0;
  answer = () => `There are ${online} of a max of 20 players online:${online ? ' Steve' : ''}`;
  restartImpl = async () => {
    online = 1;
    throw Object.assign(new Error('Busy.'), { status: 409, code: 'BUSY' });
  };
  await emptyFor(1);
  assert.equal(restarts.length, 1);
  assert.equal(automations.get(id, a.id).lastNote, 'Someone had joined again.');

  online = 0;
  engine.configure({ busyMaxWaitMs: 0 });
  restartImpl = async () => {
    throw Object.assign(new Error('Busy.'), { status: 409, code: 'BUSY' });
  };
  await emptyFor(1);
  engine.configure({ busyMaxWaitMs: 30 * MINUTE });
  assert.deepEqual(
    [automations.get(id, a.id).lastNote, automations.get(id, a.id).lastTryAt],
    ['The server stayed busy with something else.', null]
  );
  assert.deepEqual(history(id, 'automation-failed'), []);
  restartImpl = async () => {};
  await emptyFor(1);
  assert.equal(automations.get(id, a.id).lastStatus, 'ok');
});

test('backup: counts as a scheduled one, waits for a busy server, skips when nothing changed', async () => {
  const id = server();
  const a = add(id, { event: 'server-stop', action: 'backup' });
  const stop = async () => {
    engine.reset();
    const t = Date.now();
    setStatus(id, 'stopped');
    await engine.tick(t);
    recordEvent({ serverId: id, type: 'stopped', summary: 'Stopped.' });
    await engine.tick(t);
    await engine.tick(t + MINUTE);
  };
  redundant = true;
  await stop();
  assert.equal(made.length, 0);
  assert.equal(automations.get(id, a.id).lastStatus, 'skipped');

  redundant = false;
  let tries = 0;
  backupImpl = async () => {
    tries += 1;
    if (tries < 3) throw Object.assign(new Error('Busy.'), { status: 409, code: 'BUSY' });
  };
  await stop();
  assert.equal(tries, 3);
  assert.deepEqual(made.at(-1), [id, 'scheduled', 'automation']);
  assert.equal(automations.get(id, a.id).lastStatus, 'ok');
  assert.equal(history(id, 'automation-ran').length, 1);
});

test('a backup waiting for a busy server gives up when it is switched off meanwhile', async () => {
  const id = server();
  const a = add(id, { event: 'server-ready', action: 'backup' });
  setStatus(id, 'starting');
  await engine.tick();
  setStatus(id, 'running');
  backupImpl = async () => {
    automations.setEnabled(id, a.id, false, admin);
    throw Object.assign(new Error('Busy.'), { status: 409, code: 'BUSY' });
  };
  await engine.tick();
  assert.equal(made.length, 1);
});

test('low disk: once, until the space came back', async () => {
  const id = server();
  add(id, { event: 'disk-low', gb: 10, action: 'notify', text: '{free} left' });
  const t0 = Date.now();
  await lookAt(t0, 0);
  freeGb = 8.5;
  await lookAt(t0, 6);
  await lookAt(t0, 12);
  assert.equal(posts.length, 1);
  assert.equal(posts[0][2].description, '8.5 GB left');
  freeGb = 10.5; // hovering around the limit is not "back"
  await lookAt(t0, 18);
  freeGb = 8;
  await lookAt(t0, 24);
  assert.equal(posts.length, 1);
  freeGb = 50;
  await lookAt(t0, 30);
  freeGb = 8;
  await lookAt(t0, 36);
  assert.equal(posts.length, 2);
});

test('low disk: an alert that did not get through is tried again, and its trouble is said once', async () => {
  const id = server();
  add(id, { event: 'disk-low', gb: 10, action: 'notify', text: '{free} left' });
  freeGb = 5;
  discordTakes = false;
  const t0 = Date.now();
  await lookAt(t0, 0);
  await lookAt(t0, 6);
  await lookAt(t0, 12);
  assert.equal(posts.length, 3);
  assert.equal(history(id, 'automation-failed').length, 1);
  discordTakes = true;
  await lookAt(t0, 18);
  await lookAt(t0, 24);
  assert.equal(posts.length, 4);
  assert.equal(automations.list(id)[0].tripped, true);
});

test('low disk: what running operations have reserved is not used space', async () => {
  const real = require('node:fs/promises').statfs;
  const fsp = require('node:fs/promises');
  fsp.statfs = async () => ({ bavail: 100, bsize: 1024 ** 3, blocks: 200 });
  const release = indexer.reserveDiskSpace(95 * 1024 ** 3);
  try {
    const disk = await realDiskFree();
    assert.deepEqual([disk.free / 1024 ** 3, disk.unreserved / 1024 ** 3], [5, 100]);
  } finally {
    release();
    fsp.statfs = real;
  }
});

test('a failed backup reaches the automations of its own server', async () => {
  const id = server();
  const other = server();
  for (const s of [id, other]) add(s, { event: 'backup-failed', action: 'notify', text: '{server}' });
  await engine.backupFailed(id);
  assert.deepEqual(
    posts.map((p) => p[0]),
    [id]
  );
});

test('Discord: a message that did not get through is tried again before it counts as failed', async () => {
  const id = server();
  const a = add(id, { event: 'server-crash', action: 'notify', text: '{server} crashed' });
  engine.configure({ discordRetryMs: [1, 1] });
  await engine.tick();
  const { notify } = discord;
  let refusals = 2;
  discord.notify = async (...args) => {
    await notify(...args);
    return refusals-- <= 0;
  };
  try {
    recordEvent({ serverId: id, type: 'crashed', summary: 'Crashed.' });
    await engine.tick();
    assert.equal(posts.length, 3, 'the third try got through');
    assert.equal(automations.list(id)[0].lastStatus, 'ok');
    assert.equal(history(id, 'automation-failed').length, 0, 'nothing is said about the first two');

    refusals = Infinity;
    recordEvent({ serverId: id, type: 'crashed', summary: 'Crashed.' });
    await engine.tick();
    assert.equal(posts.length, 6, 'and it gives up after three');
    assert.equal(history(id, 'automation-failed').length, 1);

    // Turned off while it waits: no further try.
    discord.notify = async (...args) => {
      await notify(...args);
      db.run('UPDATE automation_servers SET enabled = 0 WHERE automation_id = ?', a.id);
      return false;
    };
    recordEvent({ serverId: id, type: 'crashed', summary: 'Crashed.' });
    await engine.tick();
    assert.equal(posts.length, 7);
  } finally {
    discord.notify = notify;
  }
});

test('Discord: names are not read as formatting, and a missing setup is a skip with the way out', async () => {
  const id = server();
  add(id, { event: 'player-leave', action: 'notify', text: '{player} left' });
  const leave = (name) => engine.playerMoved(id, 'leave', name, new Date().toISOString());
  await leave('_x_y_');
  assert.equal(posts[0][2].description, '\\_x\\_y\\_ left');
  discordTakes = false;
  await leave('Bob');
  assert.equal(automations.list(id)[0].lastStatus, 'failed');
  discordReady = false;
  await leave('Tom');
  assert.match(automations.list(id)[0].lastNote, /Discord messages are not set up/);
});

// ----------------------------------------------------------------- the test

test('the Test button really does it once, for a named player, outside the limits', async () => {
  const id = server();
  const a = add(id, { event: 'player-join', action: 'command', command: 'give {player} bread' });
  await assert.rejects(engine.test(id, a.id, {}, admin), { status: 400 });
  await assert.rejects(engine.test(id, a.id, { player: '@a' }, admin), { status: 400 });
  answer = () => 'Gave 1 [Bread] to Steve';
  const result = await engine.test(id, a.id, { player: 'Steve' }, admin);
  assert.equal(result.output, 'Gave 1 [Bread] to Steve');
  assert.deepEqual(sent, [['give', 'Steve', 'bread']]);
  assert.equal(automations.get(id, a.id).runs, 0);
  assert.deepEqual(history(id, 'automation-ran'), ['Automation tested: ran a console command.']);
  containerStatus = 'stopped';
  const off = await engine.test(id, a.id, { player: 'Steve' }, admin);
  assert.deepEqual([off.ok, off.error], [false, 'The server was not running.']);
});
