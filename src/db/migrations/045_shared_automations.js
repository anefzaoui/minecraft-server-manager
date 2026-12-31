'use strict';

// One automation for several servers. What it waits for and does stays in
// `automations`; everything that belongs to one server (its switch, whom it acts
// for there, its limits, how it went) moves to a row of its own per server, so
// one server's trouble never counts for another. scope 'all' also takes in the
// servers added later, as long as owner_id is an admin. `enabled` in `automations`
// is for the servers that join.
// Existing ones keep their id and become automations with one such row.

function up(db) {
  // The old table steps aside first: dropping one that others refer to would empty them.
  db.exec(`
    ALTER TABLE automations RENAME TO automations_old;
    -- A row whose server or person is gone must not stop the panel from starting.
    DELETE FROM automations_old WHERE server_id NOT IN (SELECT id FROM servers);
    UPDATE automations_old SET owner_id = NULL WHERE owner_id NOT IN (SELECT id FROM users);

    CREATE TABLE automations (
      id           TEXT PRIMARY KEY,
      scope        TEXT NOT NULL DEFAULT 'servers',
      enabled      INTEGER NOT NULL DEFAULT 1,
      event        TEXT NOT NULL,
      event_json   TEXT NOT NULL DEFAULT '{}',
      action       TEXT NOT NULL,
      action_json  TEXT NOT NULL DEFAULT '{}',
      owner_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at   TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO automations (id, event, event_json, action, action_json, owner_id, created_at)
      SELECT id, event, event_json, action, action_json, owner_id, created_at FROM automations_old ORDER BY rowid;

    CREATE TABLE automation_servers (
      automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
      server_id     TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
      enabled       INTEGER NOT NULL DEFAULT 1,
      owner_id      TEXT REFERENCES users(id) ON DELETE SET NULL,
      off_reason    TEXT,
      armed_at      INTEGER NOT NULL DEFAULT 0,
      tripped       INTEGER NOT NULL DEFAULT 0,
      runs          INTEGER NOT NULL DEFAULT 0,
      last_run_at   INTEGER,
      last_try_at   INTEGER,
      last_status   TEXT,
      last_note     TEXT,
      last_answer   TEXT,
      PRIMARY KEY (automation_id, server_id)
    );
    INSERT INTO automation_servers
      SELECT id, server_id, enabled, owner_id, off_reason, armed_at, tripped, runs,
             last_run_at, last_try_at, last_status, last_note, last_answer
        FROM automations_old;
    CREATE INDEX idx_automation_servers_server ON automation_servers(server_id);

    DROP TABLE automations_old;
  `);
}

module.exports = { up };
