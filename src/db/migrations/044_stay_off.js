'use strict';

// Whether somebody turned the server off, kept with the server itself. The exit
// code can't say it (a Force Stop looks like a kill from outside), and the
// history lines that do are cleaned up after a while. Servers that were turned
// off before this get it from their history, and lose a "crashed" that isn't one.

function up(db) {
  db.exec(`
    ALTER TABLE servers ADD COLUMN stay_off INTEGER NOT NULL DEFAULT 0;
    UPDATE servers
       SET stay_off = 1, status = CASE status WHEN 'crashed' THEN 'stopped' ELSE status END
     WHERE (SELECT type FROM events
             WHERE server_id = servers.id AND type IN ('started', 'auto-restarted', 'crashed', 'stopped', 'killed')
             ORDER BY id DESC LIMIT 1) IN ('stopped', 'killed');
  `);
}

module.exports = { up };
