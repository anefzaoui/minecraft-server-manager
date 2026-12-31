# Schedules

[← Back to docs index](README.md)

The **Schedules** page has two parts: **Schedules** and **Automations**. A schedule is a recurring task: every hour, day, week, or month, or on a cron expression of your own. No external cron, no scripts. To react to something instead, such as a player joining or a crash, use an [automation](#automations-when-something-happens).

![Schedules](images/schedules.png)

## What you can schedule

- **Restarts**: a nightly restart to keep a long-running server healthy.
- **Stops and starts**: take a server down overnight and bring it back in the morning.
- **Backups**: regular snapshots (tagged `scheduled` on the [Backups](backups.md) page). A backup schedule can also shrink the world after each backup ([shrinking a world](world-shrink.md)). Every new server gets a daily backup schedule automatically.
- **Commands**: run any server command on a schedule.
- **Update checks**: periodically refresh what's out of date. The scheduled check is also what applies updates for servers set to Auto-Update, for the [modpack](modpacks.md#update-policy) or for [mods and plugins](updates.md#automatic-updates-for-mods-and-plugins).
- **Back Up All Servers**: one schedule that backs up every server in turn, skipping stopped servers that are already backed up.
- **Restart All Running Servers**: one schedule that restarts every running server in turn. Servers that are still starting up or stopped are left alone.

Each schedule targets a specific server (or the panel globally), has its own **How Often** (every hour, every few hours, every day, every week, or every month, or **Custom** to write a cron expression), and can be enabled or disabled without deleting it. The editor previews the next run times, all times follow the panel's time zone (set in **Settings**), and the table shows each schedule's next and last run. Search it, sort it, and filter it by server or task. Every firing is recorded as a history event, and so is a failed run.

The panel also has tasks of its own: a daily update check, a storage re-scan every six hours, a daily clear of old temporary files, a ban expiry sweep every 15 minutes (lifting temporary bans that have run out), and a nightly content metadata backfill (filling in missing mod names and icons). They are out of the way until you turn on **Show the Panel's Own Tasks** under the list. You can retime them or turn them off.

The two "all servers" tasks are admin-only, because a per-server permission cannot cover every server. Each server is handled on its own, so one failure does not stop the rest. If any server fails, the run is recorded as failed in the activity log with how many, and each server that failed has the reason in its own history.

## When the server is busy

A scheduled backup or start that finds its server in the middle of another action (a restore, a backup cleanup, a port change) waits and tries again every minute until that action finishes, for up to 30 minutes. A waiting start is dropped if someone starts or stops the server in the meantime. A scheduled restart or stop is not retried: it is skipped and runs again at its next time. In the two "all servers" tasks, a server that is busy is not waited for: it counts as a failure for that run, and the other servers still go ahead.

## Automations: when something happens

A schedule works by the clock. An **automation** waits for something to happen on a server and then does something for you. For one server, open it, go to **Console**, then **Automations**. For several at once, open **Schedules**, then **Automations**: it lists the automations of all your servers. Pick a ready-made one, change what you like, and save it. It is on right away.

![Automations of every server on the Schedules page](images/automations-page.png)

**Several servers at once.** Choose the servers one by one. An admin can also choose every server, including ones added later. What it waits for and does is the same everywhere. The rest is separate for each server: its switch, its limits, its last run, and the reason when it was turned off. So you can turn it off on one server, and trouble on one server doesn't stop it on another. The button in the **On** column opens the switches. **Turn All Off** and **Turn All On** there also decide how it begins on a server that is added later. With every switch off, it begins turned off. After **Turn All Off**, switching the servers on one by one counts for later ones too, once all of them are on and somebody who may change the automation did the last one. The history of the new server says that it was added, and for whom it acts. When you change which servers it is for, the form says which ones are added or taken off before you save. A server's own **Automations** tab shows these too, marked **Shared**, with the switch for that server. A nearly full disk is told once for each server it is for, so one server is enough for that.

![Automations of a server](images/automations.png)

| When                                        | It can                                                                                        |
| ------------------------------------------- | --------------------------------------------------------------------------------------------- |
| A player joins for the first time, or joins | Say something in chat or to that player only, run a console command, send a Discord message   |
| A player leaves                             | Say something in chat, run a console command, send a Discord message                          |
| Everyone has left (for 1 to 60 minutes)     | Make a backup, restart the server, run a console command, send a Discord message              |
| The server is ready to play                 | Send a Discord message, run a console command, make a backup                                  |
| The server stops                            | Make a backup, send a Discord message                                                         |
| The server crashes                          | Send a Discord message. To start it again, turn on **Auto-restart on Crash** in its settings. |
| A backup fails, or the disk is nearly full  | Send a Discord message, say something in chat, run a console command                          |

**Filling in texts.** Messages can hold `{player}`, `{server}` (this server's name), `{online}` (how many are playing), and `{free}` (free disk space), where they make sense. Commands can hold only `{player}`, and never as the command's own name. There is nothing else to fill in, so a message can't give away anything the panel keeps to itself.

**The Test button** asks on which server when there are several, asks again to be sure, then really does it once and shows the server's answer, also when the server refused.

**How it went.** The list shows the last run of each automation. For a command it shows the server's own answer, to people with the Console permission, because only that says whether the command did what you wanted. When someone's login is slow, a join automation waits for them for about 20 seconds.

**Discord messages** go to the channel set up under the server's **Settings → Discord** ([how](integrations.md#discord-notifications)). Without it, that step is skipped, and the list says so.

**Limits.**

- A message or a command runs at most 30 times in 10 minutes. After that the automation rests for 10 minutes, and both the list and the history say so. The same player sets it off once a minute at most.
- A backup is made at most every 30 minutes, and only when something changed since the last one. These backups count as scheduled ones, so the same cleanup rules apply. When many servers need one in the same moment, two run at a time and the others wait. Those that still wait when the panel restarts are not made up for.
- A restart happens at most every 6 hours, and only after asking the server that nobody is online. A server nobody has joined since it started does not count as one everyone left, so a restart does not lead to the next. If a backup is running at that moment, the restart waits for it and asks again before it goes ahead.
- A server can have up to 30 automations picked for it. Those for every server don't count there: the panel can have 30 of them.
- A Discord message that does not get through is tried twice more, after 5 and 30 seconds.
- A nearly full disk is told once. If the message does not get through, the panel tries again every 5 minutes until it does.
- Nothing that needs a running server happens while it is stopped. The list says it was skipped.
- Commands can't stop or restart the server. One that a player sets off also can't hand out or take away rights (`op`, `ban`, `whitelist`, and the like), because anyone can join.

**Who may.** Adding, changing, testing, and deleting an automation takes the **Console** permission on its server. One that makes backups, restarts, or sends Discord messages also takes **Backups**, **Power**, or **Settings**. An automation acts for the person who last saved it or turned it on, and the panel checks their permissions again every time it runs. When they lose one, or their account is deleted, the automation turns itself off and says why. Whoever turns it on again takes it over.

For one that is for several servers you picked, all of this counts for each server by itself:

- Changing or deleting it takes the permissions on every server it is for, also when you set it up yourself. It then acts for whoever saved it.
- With the permissions on only some of them, you can still switch and test it there. That changes nothing on the others.
- When the person it acts for loses a permission on one server, it goes off on that server only.
- A server you can't see is never named or counted. You may learn that there are others, because you can't change the automation then.

One for **every server** is for admins to set up, change, and delete. Others can switch and test it on the servers where they have the permissions. It acts for the admin who saved it last. When that person is no longer an admin, it goes off on every server and says why. An admin who turns it on again takes it over.

**A Player Joins for the First Time** means that neither the panel's records nor the world hold that player yet. **Clones, blueprints, and restored servers** start without automations of their own, but one for every server covers them within a few seconds. Deleting a server takes it out of the automations that are shared, and deletes the ones that were only for it. One for every server stays, also when no server is left.

## When the server is asleep

A [sleeping server](servers.md#sleeping-servers) is only empty, so schedules leave it alone where they can. A scheduled restart or command is skipped, and the server's history says so. A backup runs and leaves it asleep, a start starts it, and a stop switches it off, so joining no longer wakes it.

Automations don't wake a server either. Falling asleep counts as **The Server Stops**, and **Everyone Has Left** goes on counting its minutes while the server sleeps, so a backup or a Discord message still comes. A restart or a console command is skipped, and the list says so. When a join has started the server, **The Server Is Ready to Play** comes as after any start.
