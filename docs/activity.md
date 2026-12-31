# Activity log

[← Back to docs index](README.md)

The **Activity** page is the full audit trail: a searchable, chronological record of everything that happened in the panel. Search it, filter it by server, type, person, or days, sort it by any column, and pick the columns you want to see. The address holds all of that, so you can bookmark a view or send it to somebody. **Export** saves what you filtered as CSV or JSON (admins and operators). Entries that captured a log (a crash, for example) open it in place.

![Activity](images/activity.png)

## What's recorded

- **Auth**: sign-ins (including whether 2FA or a backup code was used), account lockouts, password changes, and 2FA being enabled, disabled, or reset.
- **Server lifecycle**: creates, starts, stops, restarts, crashes, automatic restarts, and out-of-memory events.
- **Alerts**: stalled boots, stop failures, failed schedules, quota stops, unhealthy containers, offline-after-restart.
- **Data**: backups created and restored, blueprints exported, pack installs and updates, mod and world changes, and file edits.
- **Automations**: every run, and when one fails, rests because it ran too often, or turns itself off.
- **Players**: kicks, bans, whitelist and op changes, and player notes.
- **Configuration**: chat-command changes, user and role changes, per-server permission changes, game port changes, and settings edits.

Each entry records who did it (a username, "The panel", "A schedule", or "An automation" for what happens on its own, or the API key or Discord member that asked for a start, stop, or restart), which server it relates to, and when. The [dashboard](dashboard.md) shows the most recent entries; this page is the complete history. Operators and viewers only see entries for the servers they can view (plus panel-wide ones), and changes to who may do what (per-server permissions, what an API key may do, who may use the Discord bot) are shown to admins only. Lifecycle and alert events can also be forwarded to Discord (see [Integrations](integrations.md)).

Because it captures security-relevant events (logins, 2FA changes, role and permission changes), the activity log is also your first stop if something looks off with an account.
