'use strict';

// Play sessions whose end nobody saw: the panel or the whole computer was off.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/db/migrate').migrate();
const db = require('../src/db');
const containers = require('../src/docker/containers');
const gaps = require('../src/analytics/sessionGaps');

const S = 'srv_gaps';
const at = (hms) => `2026-05-01T${hms}.000Z`;
let info;
let list;
containers.inspectStatus = async () => {
  if (info instanceof Error) throw info;
  return info;
};
containers.execCaptureChecked = async () => list;

const open = (player, from) =>
  db.run('INSERT INTO player_sessions (server_id, player, started_at) VALUES (?, ?, ?)', S, player, from);
const join = (player, ts) =>
  db.run(
    "INSERT INTO player_events (server_id, player, type, ts, raw) VALUES (?, ?, 'join', ?, ?)",
    S,
    player,
    ts,
    `${player} ${ts}`
  );
const history = (type, time) =>
  db.run("INSERT INTO events (server_id, actor, type, summary, created_at) VALUES (?, 'x', ?, 'x', ?)", S, type, time);
const ended = () =>
  Object.fromEntries(db.all('SELECT player, ended_at FROM player_sessions').map((r) => [r.player, r.ended_at]));
const online = (names, count = names.length) => ({
  exitCode: 0,
  stdout: `There are ${count} of a max of 20 players online: ${names.join(', ')}`,
});

test.beforeEach(() => {
  for (const table of ['player_sessions', 'player_events', 'events']) db.run(`DELETE FROM ${table}`);
});

test('a session ends when its server stopped, also when that was found out later', async () => {
  open('Steve', at('10:00:00'));
  info = { exists: true, status: 'crashed', startedAt: null, finishedAt: '2026-05-01T11:30:00.123456789Z' };
  assert.equal(await gaps.closeEndedRuns(S), 1);
  assert.deepEqual(ended(), { Steve: '2026-05-01T11:30:00.123Z' });
});

test('of several stops since, the first one counts', async () => {
  open('Steve', at('10:00:00'));
  history('stopped', '2026-05-01 09:00:00'); // before they joined
  history('crashed', '2026-05-01 10:45:00');
  history('stopped', '2026-05-20 10:00:00');
  info = { exists: true, startedAt: '2026-06-01T10:00:00Z', finishedAt: '2026-05-20T10:00:00Z' };
  await gaps.closeEndedRuns(S);
  assert.deepEqual(ended(), { Steve: at('10:45:00') });
});

test('falling asleep ends a run too', async () => {
  open('Steve', at('10:00:00'));
  history('asleep', '2026-05-01 10:45:00');
  history('stopped', '2026-05-20 10:00:00');
  info = { exists: true, startedAt: '2026-06-01T10:00:00Z', finishedAt: '2026-05-20T10:00:00Z' };
  await gaps.closeEndedRuns(S);
  assert.deepEqual(ended(), { Steve: at('10:45:00') });
});

test('sessions of the run that is up now stay open', async () => {
  open('Old', at('08:00:00'));
  open('Now', at('10:00:00'));
  info = { exists: true, startedAt: at('09:00:00'), finishedAt: '0001-01-01T00:00:00Z' };
  assert.equal(await gaps.closeEndedRuns(S), 1);
  assert.deepEqual(ended(), { Old: at('09:00:00'), Now: null });
});

test("with no trace of a stop, the player's last sign of life ends it", async () => {
  open('Steve', at('10:00:00'));
  open('Quiet', at('10:00:00'));
  join('Steve', at('10:20:00'));
  info = { exists: false, status: 'stopped' };
  await gaps.closeEndedRuns(S);
  assert.deepEqual(ended(), { Steve: at('10:20:00'), Quiet: at('10:00:00') });
});

test('nothing is guessed while Docker is away', async () => {
  open('Steve', at('10:00:00'));
  info = new Error('connect ECONNREFUSED');
  await assert.rejects(() => gaps.closeEndedRuns(S));
  assert.deepEqual(ended(), { Steve: null });
});

test('after the panel was off, who left is ended and who came is opened', async () => {
  for (const name of ['Steve', 'Alex', '.Bed']) join(name, at('10:00:00'));
  open('Steve', at('10:00:00'));
  open('.Bed', at('10:00:00'));
  open('Quick', at('12:00:01')); // joined while the server was being asked
  list = online(['.Bed', 'Alex']);
  assert.equal(await gaps.matchOnlinePlayers(S, Date.parse(at('12:00:00'))), true);
  assert.deepEqual(ended(), { Steve: at('12:00:00'), '.Bed': null, Quick: null, Alex: null });
});

test('a list that cannot be trusted changes nothing', async () => {
  join('Steve', at('10:00:00'));
  open('Steve', at('10:00:00'));
  for (const odd of [online(['TheBoss']), online(['Alex'], 2), { exitCode: 0, stdout: 'Unknown command' }]) {
    list = odd;
    assert.equal(await gaps.matchOnlinePlayers(S), true);
  }
  list = { exitCode: 1, stdout: 'Failed to connect' };
  assert.equal(await gaps.matchOnlinePlayers(S), false, 'asked again later');
  assert.deepEqual(ended(), { Steve: null });
});
