'use strict';

// Automations made before they could be for several servers: each keeps its id, its
// switch, its owner, its limits and how it last went.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

test('old automations become ones with a single server, and lose nothing', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE servers (id TEXT PRIMARY KEY);
    CREATE TABLE users (id TEXT PRIMARY KEY);
    INSERT INTO servers VALUES ('s1'), ('s2');
    INSERT INTO users VALUES ('u1');`);
  require('../src/db/migrations/043_automations').up(db);
  db.exec(`INSERT INTO automations VALUES
    ('auto_b', 's2', 'disk-low', '{"gb":10}', 'say', '{"text":"x"}', 1, 'u1', NULL, 11, 1, 7, 21, 31, 'ok', 'It said "x".', NULL, '2026-12-01 10:00:00'),
    ('auto_a', 's1', 'player-join', '{}', 'command', '{"command":"list"}', 0, NULL, 'Off, because.', 12, 0, 3, 22, 32, 'answered', 'It ran.', 'an answer', '2026-12-01 10:00:00')`);
  const before = db.prepare('SELECT * FROM automations ORDER BY rowid').all();
  db.exec('BEGIN');
  require('../src/db/migrations/045_shared_automations').up(db);
  db.exec('COMMIT');
  const after = db
    .prepare(
      `SELECT a.id, server_id, event, event_json, action, action_json, p.enabled, p.owner_id, off_reason, armed_at, tripped,
              runs, last_run_at, last_try_at, last_status, last_note, last_answer, created_at
         FROM automations a JOIN automation_servers p ON p.automation_id = a.id ORDER BY a.rowid`
    )
    .all();
  assert.deepEqual(after, before);
  assert.deepEqual(
    db
      .prepare('SELECT enabled FROM automations')
      .all()
      .map((a) => a.enabled),
    [1, 1],
    'a server added to one that was off starts off because of its part'
  );
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(
    { ...db.prepare('SELECT DISTINCT scope, owner_id FROM automations ORDER BY rowid').get() },
    {
      scope: 'servers',
      owner_id: 'u1',
    }
  );
  db.exec("DELETE FROM servers WHERE id = 's1'");
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM automation_servers').get().n, 1);
});

test('a row whose server or person is gone does not stop the panel from starting', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE servers (id TEXT PRIMARY KEY); CREATE TABLE users (id TEXT PRIMARY KEY);
    INSERT INTO servers VALUES ('s1'); PRAGMA foreign_keys = OFF;`);
  require('../src/db/migrations/043_automations').up(db);
  const add = db.prepare(
    "INSERT INTO automations (id, server_id, event, action, owner_id) VALUES (?, ?, 'player-join', 'say', ?)"
  );
  add.run('auto_a', 's1', 'u_gone');
  add.run('auto_b', 's_gone', null);
  db.exec('PRAGMA foreign_keys = ON; BEGIN');
  require('../src/db/migrations/045_shared_automations').up(db);
  db.exec('COMMIT');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(
    { ...db.prepare('SELECT automation_id, owner_id FROM automation_servers').get() },
    { automation_id: 'auto_a', owner_id: null }
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM automations').get().n, 1);
});
