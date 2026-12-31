'use strict';

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { classify, isPvp, looksLikePlayer } = require('../src/analytics/logClassifier');

const P = '[12:34:56] [Server thread/INFO]: ';

test('classifies chat', () => {
  assert.deepEqual(classify(`${P}<Notch> hello world`), {
    time: '12:34:56',
    type: 'chat',
    player: 'Notch',
    target: '',
    message: 'hello world',
  });
});

test('classifies join and leave', () => {
  assert.equal(classify(`${P}Steve joined the game`).type, 'join');
  assert.equal(classify(`${P}Steve left the game`).type, 'leave');
});

test('secondary join (logged in with entity id) captures IP in target and is deduped', () => {
  const e = classify(`${P}Steve[/203.0.113.5:51900] logged in with entity id 42 at (1.0, 2.0, 3.0)`);
  assert.equal(e.type, 'join');
  assert.equal(e.target, '203.0.113.5');
  assert.equal(e.dedupe, true);
});

test('classifies advancement', () => {
  const e = classify(`${P}Steve has made the advancement [Stone Age]`);
  assert.equal(e.type, 'advancement');
  assert.equal(e.message, 'Stone Age');
});

test('PvP death records the killer as target; environmental death does not', () => {
  const pvp = classify(`${P}Steve was slain by Herobrine`);
  assert.equal(pvp.type, 'death');
  assert.equal(pvp.target, 'Herobrine');
  assert.equal(isPvp(pvp), true);

  const mobKill = classify(`${P}Steve was slain by zombie`);
  assert.equal(mobKill.target, '', 'a mob killer is not a PvP target');
  assert.equal(isPvp(mobKill), false);

  const fell = classify(`${P}Steve fell from a high place`);
  assert.equal(fell.type, 'death');
  assert.equal(fell.target, '');
});

test('strips ANSI, § codes and [Not Secure] prefix', () => {
  const e = classify(`${P}[Not Secure] <Notch> hi`);
  assert.equal(e.player, 'Notch');
  assert.equal(e.message, 'hi');
});

test('returns null for non-player lines', () => {
  assert.equal(classify(`${P}Starting minecraft server version 1.21`), null);
  assert.equal(classify(''), null);
  assert.equal(classify(null), null);
});

test('looksLikePlayer distinguishes names from mobs', () => {
  assert.equal(looksLikePlayer('Notch'), true);
  assert.equal(looksLikePlayer('zombie'), false);
  assert.equal(looksLikePlayer('a'), false); // too short
});

test('classifies join/leave/chat/death for Bedrock (Geyser/Floodgate) names', () => {
  assert.deepEqual(classify(`${P}<.Steve> hi from bedrock`), {
    time: '12:34:56',
    type: 'chat',
    player: '.Steve',
    target: '',
    message: 'hi from bedrock',
  });
  assert.equal(classify(`${P}.Steve joined the game`).player, '.Steve');
  assert.equal(classify(`${P}.Steve left the game`).player, '.Steve');

  const pvp = classify(`${P}.Steve was slain by .Alex`);
  assert.equal(pvp.type, 'death');
  assert.equal(pvp.target, '.Alex');
  assert.equal(isPvp(pvp), true);
  assert.equal(looksLikePlayer('.Steve'), true);
});

// Lines a Paper 1.21.8 server wrote to its console while a player was on it.
test('reads the console format of Paper, Purpur and Spigot', () => {
  const read = (line) => {
    const e = classify(line);
    return e && [e.time, e.type, e.player, e.message];
  };
  assert.deepEqual(read('[00:34:25 INFO]: Steve_Test joined the game'), ['00:34:25', 'join', 'Steve_Test', '']);
  assert.deepEqual(read('[00:34:30 INFO]: [Not Secure] <Steve_Test> hello from a player'), [
    '00:34:30',
    'chat',
    'Steve_Test',
    'hello from a player',
  ]);
  assert.deepEqual(read('[00:34:38 INFO]: Steve_Test lost connection: Disconnected'), [
    '00:34:38',
    'leave',
    'Steve_Test',
    'Disconnected',
  ]);
  assert.deepEqual(read('[00:34:42 INFO]: Steve_Test left the game'), ['00:34:42', 'leave', 'Steve_Test', '']);
  const login = classify(
    '[00:34:27 INFO]: Steve_Test[/172.17.0.1:50202] logged in with entity id 39 at ([world]-0.5, -60.0, -7.5)'
  );
  assert.equal(login.type, 'join');
  assert.equal(login.target, '172.17.0.1');
  assert.deepEqual(classify('[00:33:55 INFO]: UUID of player Steve_Test is 6f5715ad-41c3-3bee-adc8-653d30970306'), {
    time: '00:33:55',
    type: 'uuid',
    player: 'Steve_Test',
    target: '6f5715ad-41c3-3bee-adc8-653d30970306',
    message: '',
  });
  for (const other of [
    '[00:33:46 INFO]: Done (607.030s)! For help, type "help"',
    '[23:48:59 INFO]: [voicechat] Loading server plugin voicechat v2.6.28',
    '[00:34:30 INFO]: [SomePlugin] Steve_Test joined the game',
  ])
    assert.equal(classify(other), null, other);
});

test('classifies the UUID-of-player line with a lowercase dashed target', () => {
  const e = classify(`${P}UUID of player Steve is 069A79F4-44E9-4726-A5BE-FCA90E38AAF5`);
  assert.deepEqual(e, {
    time: '12:34:56',
    type: 'uuid',
    player: 'Steve',
    target: '069a79f4-44e9-4726-a5be-fca90e38aaf5',
    message: '',
  });
});
