# Backups

[← Back to docs index](README.md)

The **Backups** page is every snapshot across your fleet, with size, reason, and age, filterable by server and by reason. Admins also find the [panel's own snapshots](#going-back-to-an-older-panel-version) there. Each server's card on the [dashboard](dashboard.md) also shows when it was last backed up, and warns once that is over 7 days ago. A stopped server whose schedule finds nothing new to back up is not warned about.

![Backups](images/backups.png)

## Creating a backup

From a server's **Backups** tab (or via a [schedule](schedules.md)) you can snapshot the whole server directory in one click. The panel quiesces the world first (`save-off` → `save-all`), zips the data, then re-enables saving (`save-on`), so backups are consistent even on a running server. Compression runs in a background worker thread so it doesn't stall the panel.

Every archive is **integrity-checked** the moment it's written: the panel reopens the zip and reads its directory. A torn or unopenable archive is deleted and the backup call fails there and then, rather than the problem surfacing months later when a restore is the only thing between you and data loss. A zero-entry archive (a server that has never started) is allowed but flagged on the event.

Tick **Also Shrink the World Afterwards** (on the Backups tab) or **Shrink the World After Each Backup** (in a backup schedule) to remove rarely-visited chunks once the archive is safely written (see **[Shrinking a world](world-shrink.md)**). The shrink only runs while the server is stopped; on a running server the backup still happens and the shrink is skipped.

![Server backups](images/server-backups.png)

## Backup reasons

Backups are tagged by why they were taken:

- **manual**: you clicked **Back Up Now**. Replacing a server's active world with one from the library also takes a `manual` backup first.
- **scheduled**: created by a [schedule](schedules.md) or an [automation](schedules.md#automations-when-something-happens). Every new server is also seeded a daily scheduled backup automatically (staggered between 02:00 and 05:59), so a server has automatic coverage from day one, not just before updates. Until the first one is made, the server's card and its **Backups** tab say when it comes.
- **pre-update**: taken automatically before a pack update or a Minecraft version change, so an update is always reversible. [Automatic mod updates](updates.md#automatic-updates-for-mods-and-plugins) take one too. Of those the newest 3 stay, whatever the limit below, and they don't count towards it.
- **pre-restore**: taken automatically right before a restore or a world reset, as a safety net in case the restore isn't what you wanted.

## Retention

Retention is capped **per server, per reason**: the newest in each group are kept, older ones are pruned automatically after each successful backup:

| Reason      | Kept by default |
| ----------- | --------------- |
| scheduled   | 10              |
| pre-update  | 10              |
| manual      | 20              |
| pre-restore | 5               |

`pre-restore` (called safety backups in the panel) has its own small bucket precisely so an automatic safety backup can never evict a `manual` backup you deliberately kept.

Two optional ceilings apply on top of the per-reason counts, both off by default: a **maximum age** (backups older than N days are pruned, whatever their reason) and a **maximum total size** per server (the oldest are pruned until the total fits: safety backups first, then scheduled ones, then the rest). The newest backup of a server is never pruned by either ceiling.

### Changing it

Admins set the panel-wide policy in the **Backup Retention** card on the **Settings** page (**Restore Built-Ins** puts the defaults above back into the form, ready to save). A server can differ on any of the six values: open its **Backups** tab and expand **Retention for This Server**. Each field there is blank unless that server sets it, and a blank field follows the panel-wide value (shown inside it). So a server can, for example, keep 3 scheduled backups and use the panel-wide values for everything else; clearing a field puts it back on the panel-wide value.

![The Backup Retention card in Settings](images/settings-retention.png)

![Retention for This Server on a server's Backups tab](images/server-retention.png)

Saving never deletes anything by itself. If the new limits would leave existing backups over the limit, the panel lists, per server, how many backups of each kind would go, how much space that frees and how old the oldest one is. It also says when a server was already over its limits before this change (for example after an earlier **From Next Backup**), since applying now trims everything over the limit, not only what this edit adds. Then it asks how to apply them:

- **Remove Now** deletes exactly the backups it just listed, nothing more: a backup made in the meantime waits for the next trim. From the Settings page, a server in the middle of a restore, backup or similar action is skipped and trims after its next backup; on a server's own Backups tab you are asked to try again once that action finishes. While a server's old backups are being deleted (usually seconds), other actions on that server have to wait: a scheduled backup or start that lands then tries again every minute until it can (for up to 30 minutes), a crashed server is restarted within about 20 seconds of it finishing (for up to 30 minutes), and a scheduled restart or stop that collides with it is skipped until its next time.
- **From Next Backup** keeps them for now; each server trims its backups the next time it makes one, as it always has.

![The dialog listing what new limits would remove](images/retention-preview.png)

A backup that is being restored is never removed while the restore runs: retention leaves it alone (and does not delete other backups to make room for it), and deleting it by hand is refused until the restore finishes.

The same settings are available to scripts as admin API endpoints: `GET`/`POST /api/backups/retention` and `/api/servers/:id/backups/retention`. Panel-wide values cannot be `null`. For a server, a value of `null` (or `""`) removes that one key, so it follows the panel-wide value again, and `{ "reset": true }` removes them all. Under each of those two paths, `POST …/preview` reports what a change would remove without removing it (`backups`, `bytes`, `servers`, `ids` and a per-server `byServer` breakdown), and `POST …/apply` applies the saved policy now and answers `{ deleted, skipped }` panel-wide (`skipped` counts busy servers) or `{ deleted }` for one server. Send the preview's `{ "token": "..." }` (kept for 10 minutes) or its `{ "ids": [...] }` to delete only those; with neither, everything over the limit goes. A per-server apply on a busy server answers 409.

Any backup can be **verified** on demand (the shield button on each row, or `POST /api/backups/:id/verify`): the panel reads every file in the archive and checks its checksum, exactly the bytes a restore would extract, without stopping the server or writing anything. A big backup takes a while, and the check carries on if you close the dialog. **Scheduled backups are verified automatically** right after they are written. A damaged archive is reported as an error (a failed run for a schedule) and logged to the activity history, so you find out before you need it.

A **scheduled backup of a stopped server is skipped** when it would only repeat the last one: the server hasn't run since that backup, nothing about it was changed in the panel, and the archive is still there and undamaged. The server's history says so each time. A backup you start yourself is always made. Files changed outside the panel while the server is stopped don't count, so make a backup by hand after such a change.

Backups can be **renamed** from the backup list (the rename button on each row). The archive on disk and the panel's record move together, so download, restore, and retention keep working with the new name. The same dialog holds a **note** ("before the big update"), shown under the name.

![Rename a backup](images/backup-rename.png)

> Backups don't count toward a server's [disk quota](storage.md#disk-quotas-are-panel-enforced), so a big modpack's archives can fill the disk while the server itself is far below its quota. The [Storage](storage.md) page shows how much space they take; a maximum total size keeps it bounded.

## Restoring

Restoring a backup stops the server (verifying the container really stopped before touching any files), takes a `pre-restore` safety backup, replaces the **whole server directory** with the snapshot, and leaves it stopped for you to start again. The archive is unpacked next to the server's folder first and swapped in only once it has fully extracted, so a restore that fails partway leaves the current files untouched. That needs free space for the unpacked backup on the disk that holds the `servers` folder. The list on the **Mods** tab follows the restored files: a mod you updated since that backup is back on the build from it, one you added since then leaves the list, and one you removed is listed again. The history says which ones. Because pack updates always take a `pre-update` backup first, you can always roll back a bad update.

Backups you kept from a **deleted server** stay on the **Backups** page. **Restore** there asks which server the files go onto; you need the Backups permission on that server, and its own files are saved as a `pre-restore` backup first.

## The panel's own database

Server backups only cover each server's own folder. The panel's own database (`panel.db`, holding users, roles, 2FA secrets, schedules, pack pins, and history) has its own snapshots, described in [the next section](#going-back-to-an-older-panel-version):

![Panel snapshots on the Backups page](images/panel-snapshots.png)

- `VACUUM INTO` writes a consistent, defragmented copy to `backups/_panel/` in the data folder every day, and before an upgrade. Each copy is checked before it counts.
- On boot the panel runs `PRAGMA integrity_check` and logs loudly if it fails, pointing you at `backups/_panel` for the newest good copy.

Back up the whole data folder (it also contains `.secret-key`, the at-rest encryption key) and you've backed up everything.

## Going back to an older panel version

A new panel version can change the panel's database, and an older version can't be trusted with a changed one. So before the first start of a new version changes anything, the panel saves a snapshot of the database as it was. There is nothing to prepare: updating the usual way is enough.

Admins see every snapshot under **Panel Snapshots** on the **Backups** page, and **Create Snapshot** makes one by hand. They are single files in `backups/_panel` in the data folder:

| Kind           | File name                                  | Made                                              | Kept |
| -------------- | ------------------------------------------ | ------------------------------------------------- | ---- |
| before upgrade | `pre-upgrade-<time>-v0.15.0-to-v0.16.0.db` | Before a new version changes the database         | 5    |
| nightly        | `panel-<time>-v0.15.0.db`                  | About a minute after the panel starts, then daily | 14   |
| manual         | `manual-<time>-v0.15.0.db`                 | With **Create Snapshot**                          | 10   |

The time is in UTC. The version in the name is the one that was running, so it's the one to go back to. The first upgrade to a version that makes snapshots can't know what ran before it: that file is called `pre-upgrade-<time>-to-v<version>.db`.

With the official image on Docker, the panel does all of this for you: pick the older version on the **Settings** page ([how that works](updates.md#going-back-to-an-older-version)).

To go back by hand:

1. Stop the panel. With Docker Compose: `docker compose stop` in the panel's folder. Your Minecraft servers are containers of their own and keep running.
2. In the data folder, move `panel.db` aside, for example to `panel-new.db`. Move `panel.db-wal` and `panel.db-shm` aside too if they are there: they belong to the database you are replacing and would damage the older one.
3. Copy the snapshot from `backups/_panel` to the top of the data folder and name the copy `panel.db`. Copy it as the same user the panel runs as (for the Docker image: `sudo cp`), so the panel can write to it.
4. Set the older version. In the compose file that is the end of the `image:` line: `ghcr.io/anefzaoui/minecraft-server-manager:v0.15.0` instead of `:latest`. Leave it there until you want to update again.
5. Start the panel: `docker compose up -d`.

What was changed in the panel after the snapshot is gone: new accounts, edited settings and schedules, history. Worlds and server files aren't touched. A server created after the snapshot isn't in the older database, so the panel doesn't list it, but its files are still in `servers` in the data folder. A backup made after the snapshot is still in `backups`, only not listed. What the panel knows about each server goes back too, and deleted accounts and cancelled API keys work again: [what to do about that](updates.md#going-back-to-an-older-version).

**The key isn't in the snapshots.** API keys, 2FA secrets and other credentials in the database are encrypted with `.secret-key` from the data folder. An upgrade never changes that file, so going back as described works. To use a snapshot on another machine, or after losing the data folder, you also need `.secret-key`: keep a copy of it somewhere safe, apart from the snapshots. It isn't put next to them, so a copied or synced `backups` folder never contains it. Without it, accounts and settings still work, but stored API keys have to be entered again, and accounts with two-factor sign-in get in only with a backup code until it is set up again.

**Nobody can open the snapshots in the panel**, admins included: the file manager hides `backups/_panel`, and nothing in it can be downloaded, changed or deleted there. Only the panel itself removes the oldest ones, as in the table above. They contain password hashes. The same goes for a `panel-new.db` you set aside as in step 2; delete it once you don't need it anymore. On Linux and macOS only the user the panel runs as can read the folder.

**When no snapshot can be saved**, usually because the disk is full, the new version doesn't start and changes nothing. The panel's log says why. Free some space and start it again, or set the older version as in step 4: the database is still the old one, so there is nothing to copy. To upgrade without a snapshot anyway, start the panel once with the environment variable `MSM_SKIP_UPGRADE_SNAPSHOT=1`, and remove it afterwards.

## Restoring a backup from another Minecraft version

A backup brings the world back, but not the server's version setting. A world restored from before an update would be converted again at the next start. So the restore dialog compares the two, says when they differ, and offers to set the server to the version of the backup. That is ticked by default. It needs the **Settings** permission as well; without it, the dialog tells you which version to ask for.

A modpack server's version comes from its pack, so there the dialog only warns: change the modpack version before you start the server.
