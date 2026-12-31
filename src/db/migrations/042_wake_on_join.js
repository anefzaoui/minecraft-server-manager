'use strict';

// Sleeping servers: whether a join starts a server that stopped because it was
// empty, and since when it has been asleep (NULL = it isn't). `sleeping_since`
// is what the panel wants; `status` says 'sleeping' only while something really
// listens for players.

function up(db) {
  db.exec(`
    ALTER TABLE servers ADD COLUMN wake_on_join INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE servers ADD COLUMN sleeping_since TEXT;
  `);
}

module.exports = { up };
