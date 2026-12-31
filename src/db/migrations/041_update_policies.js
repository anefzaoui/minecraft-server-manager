'use strict';

// Separate update policies (#160).
//
// servers.update_policy stays the one for the modpack and the server software.
// mod_update_policy is the one for mods and plugins added by hand. NULL means
// nobody has chosen one yet: it then follows update_policy the way it always
// did (quiet on 'manual', a badge on 'notify' and 'auto'), so an existing
// server keeps behaving exactly as before. See src/updates/policies.js.
//
// server_content:
//   update_pinned  the owner told automatic updates to leave this mod alone.
//   auto_state     why the panel did not install (or took back) a build by itself,
//   auto_version   which build that was (a newer one makes the note lapse),
//   auto_detail    and what a person needs to know, such as the missing mod.
//
// server_packs:
//   released_files  files a pack update was told to replace with the pack's own
//                   version, kept so that a rollback can protect them again.
//   backup_id       the backup taken before the last version change, which a
//                   rollback restores. '' = none was taken, NULL = a change from
//                   before this column.
//   rolled_back_version  the version a rollback left. Automatic updates don't install
//                   that one again; a newer one, or a person, does.
//
// backups.for_mods: taken before an automatic mod update. Those come often, so they
// are counted apart and can't push out the backup from before a pack update.
//
// running_updates: an update that is under way, written down so that a panel that
// is restarted in the middle can finish it (src/updates/runningUpdates.js).

function up(db) {
  db.exec(`
    ALTER TABLE servers ADD COLUMN mod_update_policy TEXT CHECK (mod_update_policy IN ('manual','notify','auto'));
    ALTER TABLE server_content ADD COLUMN update_pinned INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE server_content ADD COLUMN auto_state TEXT;
    ALTER TABLE server_content ADD COLUMN auto_version TEXT;
    ALTER TABLE server_content ADD COLUMN auto_detail TEXT;
    ALTER TABLE server_packs ADD COLUMN released_files TEXT;
    ALTER TABLE server_packs ADD COLUMN backup_id TEXT;
    ALTER TABLE server_packs ADD COLUMN rolled_back_version TEXT;
    ALTER TABLE backups ADD COLUMN for_mods INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE running_updates (
      server_id  TEXT NOT NULL REFERENCES servers(id),
      kind       TEXT NOT NULL CHECK (kind IN ('mods','pack')),
      step       TEXT NOT NULL,
      backup_id  TEXT,
      event_id   INTEGER NOT NULL DEFAULT 0,
      data_json  TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (server_id, kind)
    );
  `);
}

module.exports = { up };
