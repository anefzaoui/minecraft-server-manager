'use strict';

// Global analytics: a stable player identity on sessions, composite indexes
// for fast range scans across servers, and a single flag on soft-deleted
// servers whose player stats were kept.

function up(db) {
  db.exec(`
    ALTER TABLE player_sessions ADD COLUMN player_uuid TEXT;
    CREATE INDEX idx_sessions_uuid ON player_sessions(player_uuid);
    CREATE INDEX idx_sessions_name_nouuid ON player_sessions(lower(player)) WHERE player_uuid IS NULL;
    CREATE INDEX idx_sessions_server_started ON player_sessions(server_id, started_at);
    CREATE INDEX idx_sessions_server_ended ON player_sessions(server_id, ended_at);

    ALTER TABLE servers ADD COLUMN stats_kept INTEGER NOT NULL DEFAULT 0;
  `);
}

module.exports = { up };
