'use strict';

// Automations: "when this happens on a server, do that" (src/automations).
// owner_id is whoever last saved or turned one on. It acts on their say-so, so
// it goes with neither the account nor its permissions: both are read again
// every time it runs. A deleted account leaves NULL, which turns it off.

function up(db) {
  db.exec(`
    CREATE TABLE automations (
      id           TEXT PRIMARY KEY,
      server_id    TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
      event        TEXT NOT NULL,
      event_json   TEXT NOT NULL DEFAULT '{}',
      action       TEXT NOT NULL,
      action_json  TEXT NOT NULL DEFAULT '{}',
      enabled      INTEGER NOT NULL DEFAULT 1,
      owner_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
      off_reason   TEXT,
      armed_at     INTEGER NOT NULL DEFAULT 0,
      tripped      INTEGER NOT NULL DEFAULT 0,
      runs         INTEGER NOT NULL DEFAULT 0,
      last_run_at  INTEGER,
      last_try_at  INTEGER,
      last_status  TEXT,
      last_note    TEXT,
      last_answer  TEXT,
      created_at   TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_automations_server ON automations(server_id, event);
  `);
}

module.exports = { up };
