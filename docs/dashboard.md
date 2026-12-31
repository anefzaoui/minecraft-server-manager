# The dashboard

[← Back to docs index](README.md)

The dashboard is your home base: every server, its live status, and a running feed of what's been happening.

![Dashboard](images/dashboard.png)

## The summary tiles

Across the top:

- **Servers online**: how many of your servers are currently running, out of the total, and how many of the others need a look.
- **Players connected**: the total player count across all running servers.
- **Updates available**: how many servers, packs, or mods have a newer version, split into mods and whole servers ([see Updates](updates.md)).
- **Docker**: whether the panel can reach the Docker daemon, and its version.

A second row adds **Memory in use** (and how much all servers may use together), **CPU in use** in cores, **Storage used** across all server data folders, and **Health · 24h** (crashes, out-of-memory stops, and auto-restarts in the last day), which opens the [Health page](#the-health-page). Your servers come right after the tiles. On a phone they come before the second row.

## Server cards

Each server shows as a card with its status (Running, Starting, Stopped, Crashed, and in-between states such as Unhealthy or Stalled), the type and Minecraft version, its game port, and its tags. Every card shows **players** and **disk** use against the quota; running servers also show live **CPU** and **memory**, updated continuously.

Every card also shows a **Last Backup** line ("3 days ago"). It switches to the warning color when the newest backup is more than 7 days old, or when a server more than a day old has never been backed up, so a server that is silently missing its backups stands out. A brand-new server gets a day of grace before it counts as never backed up.

Click a card to open that server. The empty **Create a Server** card and the top-bar **Create a Server** button both start the [creation wizard](servers.md).

You can search your servers (by name, type, version, or tag), sort them by status, name, size, last started, or created, and switch between grid and list layouts with the toggle on the right. Sorted by status, what needs a look comes first: crashed, stalled, unhealthy, and over its disk quota, then the running servers, then the rest.

The list has one short row per server, made for many of them: name, status, players, version, address, and last backup. A small screen leaves out the last ones. **Start**, **Stop**, and **Restart** are at the end of the row for everyone with the Power [permission](users-and-roles.md) on that server, and the page stays where it is.

## Recent activity

The feed at the bottom shows the most recent entries from the panel's human-readable audit trail: logins, backups, blueprint exports, update checks, chat-command changes, server starts and stops, and more. Every entry is tagged with the server it belongs to (or the panel itself) and how long ago it happened. **View All** opens the full history on the [Activity](activity.md) page.

## Background tasks

Anything slow shows up in the **Background Tasks** menu in the top bar (the checklist icon), from any page: starting, stopping, restarting, and rebuilding servers, backups, restores, world imports and installs, mod and pack installs, blueprint exports and imports, update checks, and scheduled backups and update checks. The icon gets a spinning ring while something is running. Its number counts the tasks that run and the ones that failed since you last opened the menu. Each row shows the current step and progress, and a toast tells you when a task you were watching finishes or fails. Finished tasks stay in the menu for a few seconds. Quick housekeeping jobs (temporary file cleanup, ban expiry sweeps) are left out so the menu stays quiet.

## The Health page

**Health** in the sidebar lists what went wrong in the last 24 hours on the servers you can see: crashes, stops for running out of memory, and automatic restarts. A crash shows its reason, the suspected mods, a link to its [crash report](servers.md#crash-reports--mclogs-analysis), and whether the panel will start the server again. The number next to **Health** in the sidebar is how many alerts you haven't dismissed.

![The Health page](images/health.png)

**Dismiss** and **Dismiss All** hide alerts for you only. Everything stays in each server's history.

## Finding your way in long lists

Longer lists, such as a server's **Players**, **History** and **Crashes**, are tables you can arrange:

- **Search** looks through every row, not only the ones on screen.
- **Filters** shows only some of the rows, for example the players who are online. Common choices are buttons above the table.
- **Sort** by clicking a heading, and again for the other direction. Hold Shift and click a second heading to sort by both.
- **Columns** hides the ones you don't need. Drag a heading to move a column, or its edge to make it wider. **Reset the Table** in the same menu undoes all of it.
- **Ticking rows**, in lists that have boxes for it: the box at the top takes the rows on this page. When more rows match on other pages, **Select All** with their number takes every one of them.
- **The download button** (**Export** in the history) saves the listed rows as a CSV file.

On a phone each row is a card, and **Sort and Filter** holds all of this. The panel remembers the arrangement of each table in your browser, so it doesn't change what other people see.

## Saving and leaving a form

When something in a form isn't right, the panel says so beside that field and takes you to the first one. Nothing is saved until it fits.

If you leave a settings page with changes you haven't saved, your browser asks first. A value you changed and put back doesn't count as a change. On a server's **Settings → Configuration** tab, the number of unsaved changes stands next to the buttons: **Save Changes** saves all of them, and **Discard** drops them after asking.
