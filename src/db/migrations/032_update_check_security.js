'use strict';

// An image update that carries a known Java security fix is offered whatever the
// server's update policy is (#144). Set by the update check, image rows only.

function up(db) {
  db.exec(`ALTER TABLE update_checks ADD COLUMN security INTEGER NOT NULL DEFAULT 0`);
}

module.exports = { up };
