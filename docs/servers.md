# Creating & managing servers

<!-- description: Create, start, stop, rebuild and configure Minecraft servers in the panel: the creation wizard, settings, memory, and the game port. -->

[← Back to docs index](README.md)

## Creating a server

Click **Create a Server** (top bar) or the **Create a Server** card to open the wizard.

![Create a server](images/create-wizard.png)

The wizard pre-fills the memory for Minecraft and the disk quota from **Defaults for New Servers** on the Settings page, which an admin can change at any time. A new server takes its CPU limit from there too. Every other setting of the wizard can [have a default as well](#defaults-for-every-setting).

![Defaults for new servers](images/settings-defaults.png)

You choose:

- A **name** (and an optional description, icon, and accent color). Tags to organize your fleet are added later, on the server's settings.
- A **server type**: Vanilla, or Paper or Purpur for plugins, on the **Vanilla or Plugins** tab. A line under each one says what it is for. For a modded server, the **From Mods** tab picks the loader (Fabric, Forge, NeoForge, Quilt, or [Cleanroom](#cleanroom-servers)), the Minecraft version, and a loader build (the latest, or a specific one), then lets you search for mods.
- A **Minecraft version**: `LATEST`, a snapshot, or a specific version (betas and alphas included).
- A **game port**: a free one is suggested. If you leave it as suggested and something takes that port before the server first starts, the server moves to the next free one and its history says so. A port you type yourself never changes on its own. The remote console (RCON) uses the port 1000 higher (by default). You can change it later (see [Changing the game port](#changing-the-game-port)).
- **Resources**: the memory for Minecraft, which is the Java heap (the container memory limit is set 50% above it, and at least 1 GB above it) and a disk quota.

**Advanced Options** opens every other setting the server image supports, plus extra environment variables and (for admins) the advanced Docker settings.

Prefer a modpack? The **From Modpack** tab installs a CurseForge, Modrinth, or GT New Horizons pack instead (see [Modpacks](modpacks.md)), or takes a **custom zip you upload**: a Modrinth `.mrpack`, a CurseForge modpack export (`manifest.json`), or any zip of mod jars. The manifest (or a majority vote across the identified jars) fills in the loader and Minecraft version, and every mod installs in one task. You can also start from a saved [Blueprint](blueprints.md) on the **From Blueprint** tab.

The panel picks a sensible Java runtime for your version automatically, pulls the image, creates the container, and starts it, all from the one form.

## The servers list

The **Servers** page lists your whole fleet with status and quick stats.

![Servers list](images/servers-list.png)

The two buttons at the top right switch between cards and a list with one row for each server.

![The same servers as a list](images/servers-rows.png)

## A single server

![Players](images/players.png)

Opening a server gives you a tabbed workspace:

- **Overview**: the address to share with players, the description, live usage, and who's online.
- **Console**: the live log stream and command input, in-game chat, [chat commands](console-and-chat.md), and [automations](schedules.md#automations-when-something-happens).
- **Players**: the roster, plus inventory and statistics. **Op** asks for the level (1 to 4) first. Taking it away is one click, and **Undo** in the message gives the same level back.
- **Mods** (**Plugins** on a server that runs plugins, such as Paper): the installed mod list, the [mod browser](modpacks.md), and content updates. On a modded server, its **Versions** sub-tab checks which future Minecraft versions your mods have builds for ([updates](updates.md#minecraft-version-compatibility)).
- **World**: [worlds, the live map, and the file manager](worlds-and-files.md).
- **Backups**: [snapshots and restore](backups.md) for this server.
- **Monitoring**: the server's history, its [crash reports](#crash-reports--mclogs-analysis), and live metrics.
- **Settings**: **Configuration** (everything about how the server runs), plus the [integrations](integrations.md) (Discord, Status Page, Invites, and, for admins, Chatbot).

The start, stop, and restart controls sit in the header above every tab. When somebody is playing, stopping, restarting, or rebuilding the server from there asks first and says how many people will be disconnected. On an empty server it happens at once, and schedules and the [public API](public-api.md) never ask. What you can do on each tab depends on your [permissions on that server](users-and-roles.md#per-server-permissions): for example, the **Files** sub-tab needs the Files permission, and sending console commands needs Console.

The **Configs** tab groups discovered text configuration files by their detected mod when the match is unambiguous. On a server that runs plugins, such as Paper, it shows the files right in each plugin's folder; deeper ones, mostly what a plugin stores about players, are on the **Files** tab. Files in JSON, JSONC, JSON5, TOML, `.properties`, `.cfg`, `.conf`, and `.ini` open as a form, with the comments of the file as descriptions (Lithium's come from its bundled documentation). Saving the form replaces only the values you changed: comments, order, number formats, and everything else in the file stay as they are, and a save without a change writes nothing. A value the form can't change safely, such as a list over several lines, is shown for reading, and **Raw** changes it. A value that would break the file is refused beside its field. Other formats open in **Raw**. Files up to 2 MB can be opened and saved here. If the server or somebody else changed the file while you had it open, the panel asks before it saves over that.

![Server overview](images/server-overview.png)

The **World Controls** rail rides along on every tab: the in-game clock, weather, the common gamerules as toggle chips, and "Show All World Rules" for the rest. It speaks the names the server's Minecraft version uses: older versions write `keepInventory`, newer ones `keep_inventory`, and from 1.21.9 on PvP is a game rule that changes at once instead of on the next restart.

![World controls](images/world-controls.png)

**Monitoring → Live** shows TPS and milliseconds per tick, a health and stability card with crashes (last 24 h and 7 d), out-of-memory kills, and auto-restarts, and per-world sizes.

![Live monitoring](images/monitoring-live.png)

## Server settings

**Settings → Configuration** is the full configuration surface: name, description, the message in the server list (the MOTD), icon, color and tags, resources, the game port, the [Bedrock port](bedrock-players.md), update policy, start on panel boot and auto-restart on crash, every environment variable the server image supports, the advanced Docker settings, and blueprint export, clone, rebuild, and delete. When a change needs the server rebuilt, **Save Changes** first lists what will be different. It is then saved right away and waits: an **Apply Changes** button appears in the server's header, and it is also applied the next time the server starts.

**Auto-restart on crash** starts a crashed server again, waiting longer between each try (5, 10, then 20 seconds) and stopping after 3 tries within 10 minutes. It skips crashes the panel recognizes as a setup problem (the EULA, the wrong Java, a world from a newer version, a port in use, out of memory, a missing CurseForge key, a mod that keeps the server from starting), because those need a fix first. If another action is busy with the server (a backup, a restore, a port change), it waits for up to 30 minutes, and it gives up as soon as someone stops or starts the server themselves. A server that crashed while the panel wasn't running is started again when the panel is back. One that you stopped yourself, Force Stop included, stays off, unless **Start on Panel Boot** is on.

Direct setting changes always stick across restarts. A PvP or difficulty change made with the **World Controls** rail, a whitelist toggle on the **Players** tab, or a `server.properties` edit in the **Files** editor removes the matching environment variable (if one was set) and marks the server to be rebuilt, so the on-disk value wins instead of being re-asserted by the container image on the next start.

![Server settings](images/server-settings.png)

**About the memory meter.** "Memory for Minecraft" (the Java heap) is handed to Java as both its starting and its maximum heap, and Java fills a heap it was given up front within the first minute, with or without the Aikar / MeowIce flag presets. So the memory meter settles at about the heap size and stays there even when nobody is playing; the tick on the meter marks where the heap sits under the container limit, and the tooltip says so. If you would rather see memory follow real use, give the server a smaller starting heap with **Memory at the Start** in the Resources card on **Settings → Configuration** (or under **Advanced Options** in the wizard), for example 512 MB: on a 2 GB heap that brought idle use from 2.6 GB to about 1.3 GB in our measurements. Java also needs memory outside the heap (about 0.5 GB on vanilla, 0.8 GB on Fabric packs with 80 to 110 mods, 1.5 to 2 GB on a large modpack), which is what the container limit's headroom is for. See the README's "Two memory limits" for the numbers.

> The **Advanced Docker Settings** (container name, Docker network, extra port mappings, and extra volume binds) are **admin-only**, because a bind mount plus the panel's Docker access is effectively root on the host. See [Users & roles](users-and-roles.md).

### Changing the game port

The **Game Port** card on **Settings → Configuration** moves a server to another port at any time, with its own **Save Port** button. **Use Next Free Port** picks the lowest free one, and the card checks any port you enter before you save it. RCON always follows at 1000 above the game port (the default offset). Admins can pick any port from 1024 up; everyone else picks from the first game port (25565 by default) up. Saving applies the change right away: a stopped server just moves, and a running one asks first, then restarts on the new port (the world is saved first, and players reconnect on the new port). If the server can't start on the new port, it goes back to the old one. The change is refused while other changes wait for **Apply Changes**, so apply those first. Changing the port needs the Settings permission on that server.

![The Game Port card](images/server-port.png)

![The prompt before a running server restarts on its new port](images/port-restart.png)

## Crash reports & mclo.gs analysis

Crash reports (`crash-reports/*.txt` and JVM `hs_err_pid*.log` files) are picked up automatically, parsed into a one-line summary with the exception and suspected mods, and listed under **Monitoring → Crashes**. The newest report is opened up at the top, and the older ones are short rows below it. While a server has unread reports, their number shows on its card, in its header, and on the **Monitoring** tab, which then opens on **Crashes**:

![Crash report card](images/crash-mclogs-card.png)

The opened report offers a built-in viewer (with collapsible sections and highlighted exceptions), copy-stack-trace, and download, plus two [mclo.gs](https://mclo.gs) actions (these need the Files permission):

- **Share to mclo.gs** publishes the report as a public paste and copies the link: the exact thing mod authors and support Discords ask for. The link is remembered on the report, so nothing is ever uploaded twice.
- **Analyze** runs mclo.gs's automated insights over the paste: known problems with suggested fixes (missing dependencies, version mismatches, common mod conflicts), rendered right in the panel.

![mclo.gs insights](images/crash-insights.png)

Both actions sit behind an explicit confirmation, because a paste is public: crash reports can include player names and your full mod list. The panel never uploads anything on its own.

## Deleting a server

**Delete Server** (Settings → Configuration, or the menu on a server card) takes the server out of the panel. Three checkboxes decide what stays or goes with it:

- **Keep Player Stats** (ticked by default): keeps the server's play sessions and player stat snapshots so its playtime stays visible on the **Analytics** page under **Include Deleted Servers**. Chat, deaths, advancements, and commands are still removed with the server. Admins can remove kept stats later from the server's detail view on the Analytics page.
- **Also delete its files (world, mods, and configs) for good.**
- **Also delete its backups for good.**

Leave the files and backups checkboxes off and both stay on disk; backups you keep can be restored [onto another server](backups.md#restoring).

## Analytics across servers

![The Analytics page](images/analytics.png)

The **Analytics** page in the sidebar (also linked from a server's **Players → Stats** tab via **See Across All Servers**) rolls up play sessions across every server your account can see:

- **Overview:** panel-wide play time, unique players, peak online, sessions, busiest server, a **Players Online** chart (combined or split by server), a **When Players Are Online** weekday × hour heatmap in the panel's time zone, **Play Time by Server**, and **Top Players**.
- **Servers:** sortable breakdown per server. Selecting a server shows its players, daily play time in the panel's time zone, and its activity heatmap.
- **Players:** sortable, searchable list across servers (grouping renamed online-mode players by UUID) with per-server breakdowns, stacked daily play time, and recent sessions.

![How long analytics are kept](images/settings-analytics.png)

Under **Settings → Analytics**, admins set how long server events (chat, deaths, advancements, commands) and closed play sessions are kept (default **90 Days**, up to **Forever**). After you pick a shorter time, everything older is removed for good within a day. Kept stats from deleted servers stay until an admin removes them.

A long history is counted in the background, so the rest of the panel stays quick: with hundreds of thousands of sessions the page can take a few seconds to fill in.

## Keeping crash reports tidy

Everything here is on **Monitoring → Crashes**. Marking and deleting need the [Files permission](users-and-roles.md#per-server-permissions) on that server; anyone who can see the server can read, download, and export its reports.

- **Read and unread.** Opening, copying, or downloading a report marks it as read, and so do **Mark as Read** and **Mark All Read**. The read state is shared by everyone who uses the panel. It also dismisses the [Health](dashboard.md) alert of that crash, but only for you.
- **Deleting.** Delete one report, tick several and use **Delete Selected**, or use **Delete Reports** for everything older than 7, 30, or 90 days, or all of them. The panel asks first, then removes the files from the server folder for good. It refuses while a backup, a restore, or another action is busy with the server.
- **Export All** downloads every report of the server as one zip.
- **File Gone** means the report's file was removed outside the panel, for example by a restore. What the panel noted about the crash stays on the list until you clear it.
- A crash that comes in while the page is open is never marked or deleted by **Mark All Read** or **All Reports**: they stop at the newest report you were shown.

## Extra ports

Some mods and plugins talk to players on a port of their own, next to the game port. Voice chat is the usual one. Admins add such a port under **Settings → Configuration → Advanced Docker Settings → Extra port mappings**, or in the wizard. Each row has two numbers and a protocol:

- **The first number** is the port on this machine, the one players use.
- **The second number** is the port the mod or plugin listens on, from its own config file.
- **TCP or UDP** is up to the mod, and its documentation says which. Voice is UDP, web pages and maps are TCP. Pick both only when the mod asks for both.

Use the same number twice unless you have a reason not to. Many mods tell players their own number, so a different first number leads players to a closed port. The panel points out rows whose numbers differ, in case two digits were swapped. That's a hint and never stops you from saving.

| For                                 | Port              | Protocol    |
| ----------------------------------- | ----------------- | ----------- |
| Simple Voice Chat                   | 24454             | UDP         |
| Bedrock players, through Geyser     | Not an extra port | TCP and UDP |
| The panel's [live map](live-map.md) | Not an extra port | TCP         |

- **Simple Voice Chat:** when it's on the server, on its own or as part of a modpack, the panel offers its port with one button. It reads the port from the mod's own config, and offers nothing when the mod shares the game port (`port=-1`) or a row already leads to it.
- **Bedrock players** have [their own card and page](bedrock-players.md).
- **The live map** sets up its port itself.

Click **Save Changes**, then **Apply Changes**: ports only open once the server is rebuilt.

**Players outside your home** also need the port forwarded on your router, to this machine, with the same protocol as the row. A UDP port forwarded as TCP doesn't work. If a firewall runs on this machine, allow the port there too.

## Changing the Minecraft version

The **Overview** shows the Minecraft version a server is set to and, for a server that follows the newest one, what is really installed: "LATEST (26.3 installed, 26.4.1 available as beta)". **Change Version** next to it moves the server to another version. It needs the **Settings** permission.

![What a change of the Minecraft version means, before it happens](images/change-version.png)

1. Pick a version. The list says which versions only have beta or alpha builds for your server type, and which have no build yet.
2. The panel checks the move and tells you what it means before anything changes: that the world will be converted, that the build is an early one, and which mods or plugins have no build for that version.
3. After you confirm, it takes a backup, stops the server, looks at the world once more, then rebuilds the server with the new version. If the world moved on meanwhile, nothing is changed and the server starts again as it was. A running server starts again by itself, a stopped one installs the version at its next start.

- **An older version can't be picked.** Minecraft can't open a world on a version from before the one it was saved with. To go back, restore a backup from before the change, then pick the old version.
- **LATEST can be picked again later.** The server then follows the newest finished version of its type. While that is still older than your world, for example because the world is on a beta, LATEST stays greyed out and says why.
- **Early builds and LATEST don't go together.** Changing to LATEST switches Paper's or Folia's early builds off, because with them LATEST can go back to an older version by itself.
- **Every start is checked.** If a start would install a version older than the world, a server on LATEST is set to the version of its world instead, with a line in its history. A server that somebody set to an older version isn't started, and the message says what to change.
- **Other worlds** of the server that are from a newer version are named in the confirmation. You can't switch to one of them until the server is on that version.
- **A server without a world** can go to any version, because there is nothing to lose.
- **A Java version chosen by hand** goes back to automatic when it is too old for the new Minecraft version. A build number pinned for the old version is removed. The confirmation names both.
- **Modpacks, custom jars and Cleanroom** don't have the button. The pack or the jar decides the version there, and Cleanroom only exists for 1.12.2.

A **server image** update on the Updates page doesn't change the version a server is set to. It brings a newer Java and newer start scripts.

## Cleanroom servers

[Cleanroom](https://github.com/CleanroomMC/Cleanroom) runs Forge mods for Minecraft 1.12.2 on current Java. Pick **From Mods** in the wizard, then the **Cleanroom** tile. The Minecraft version is always 1.12.2, and the mod search shows Forge mods for it.

- **Fugue and Scalar** are installed with it. Cleanroom needs these two for many older mods, and they appear on the **Mods** tab like any other mod. If one can't be downloaded, the server is still created, and its history says which one is missing.
- **The first start doesn't wait for an answer.** Without those mods Cleanroom would stop and ask for `/fml confirm` in the console. The panel turns that question off in `config/forge_early.cfg`. Set `DISABLE_PATCH_MOD_CHECK` to `false` there if you want it back.
- **Forge's question about missing blocks stays.** After you remove a mod, the server can still stop and ask before it opens a world that used its blocks. Answer in the console, and take a backup first.
- **The first start downloads about 130 MB.** If the console stays at "Running installer" for more than ten minutes, one of the downloads is stuck. Restart the server, and it goes on with the files it already has.
- **Java 25 or newer** is used automatically, and an older one is refused.
- **Its builds** are on the **Versions** tab, where you can switch to another one. No other Minecraft version is ever offered.
- **Your friends** need Cleanroom for 1.12.2 in their launcher. A client modpack file can't name it, so use the invite text, which lists the mods.

## Defaults for every setting

An admin can decide what the create wizard starts with: PvP, flight, Aikar's flags, command blocks, the auto-pause times, the time zone, and every other setting it shows. Open **Settings → Defaults for New Servers → More Defaults**.

![Defaults for new servers](images/new-server-defaults.png)

- **Search** finds a setting by its name, its variable, or its description. **Only Changed** shows what differs from the built-in defaults.
- **Use Built-in** takes one setting back to its built-in default, and **Restore All Built-ins** does that for all of them.
- Nothing applies until you click **Save Defaults**.

The defaults only fill in the wizard:

- Servers you already have never change.
- Whoever creates a server can still change every value. Settings that are only under **Advanced Options** apply with that switch off too, and the wizard names them above the **Create & Start** button.
- A server made from a blueprint keeps the blueprint's own values.
- A server made through the API gets what the request names. Only the memory, CPU, and disk defaults on the Settings page also fill in what a request leaves out.

Some settings only fit some server types, for example Hangar plugins or the options for CurseForge packs. They say so, and the wizard leaves such a default out for the other types. A default Minecraft version has to exist, and the default server type needs a build for it.

The default memory at the start can't be larger than the default memory for Minecraft. If somebody picks less memory for one server, the wizard leaves the default memory at the start out.

Everybody who can create a server sees these values, so the panel refuses anything that looks like a password or a key. That includes webhook addresses and signed download links.

## Bringing in a server that already runs in Docker

Do you already have a Minecraft server that runs the `itzg/minecraft-server` image, started by hand or with Docker Compose? An admin can copy it into the panel: **Create a Server → Bring it in**. The page lists the containers on this machine that run that image and that the panel did not make.

Pick one to see, before anything happens, what comes along (type, version, memory, CPU limit, ports, settings), what is different in the copy, and what stays behind.

![What comes along when you bring in a server](images/bring-in-a-server.png)

**It's a copy, never a move.** The original container and its files stay exactly as they are. Files are copied from a named volume and from a folder on the machine alike, also when the panel itself runs in a container.

- **The original stops while its files are copied,** because files that change while they are read make a broken world. The panel asks first. Afterwards the original stays stopped or starts again, as you chose.
- **It gets the time it needs to stop:** at least three minutes, and longer when the container asks for more. If it is killed or crashes while it stops, its world may be incomplete, so the panel copies nothing and starts it again.
- **Two servers can't share a port.** When the original stays stopped, the copy takes over its ports, and players keep their address. When it starts again, the copy gets other free ports. A port published for both TCP and UDP keeps one number.
- **Space comes first.** The panel measures the files and checks the free disk space and the disk quota before it stops anything. It copies up to 50 GB.
- **Cancel Copy** and every failure delete the half-made copy and start the original again if it was running.
- The new server is stopped when it's ready, so you can look at its settings before the first start.

What stays behind:

- Links and special files.
- Names with a colon, on every system: the panel's file protection doesn't allow them. On Windows also names with a backslash, `*`, or `"`.
- On a disk that ignores capital letters (Windows, usually macOS), the second of two names that differ only in capitals.
- Folders mounted outside `/data`, and variables that point into them or to Docker secrets.
- Labels (Traefik and similar tools go by them), extra rights and devices, a start command of its own, and all but one Docker network. The network that Compose made for its project stays behind too.
- RCON port and password: the panel uses its own.

The panel lists every name it left out, with the reason, when the copy is done.

A modpack that follows its newest version is locked to the version that is installed. Variables the panel has no setting for come along as extra environment variables. Passwords, keys, webhook addresses, and signed links are hidden on the page, but they are copied too. The panel doesn't encrypt them, so everybody who can open the new server's settings can read them there.

Some containers can't be brought in, because stopping them does more than stop them:

- **Started with `--rm`:** Docker deletes such a container when it stops. If its world is in a volume without a name, the world goes with it. The page says how to save the world first.
- **Run by Docker Swarm or Kubernetes:** the cluster replaces the container right away.
- **Set up with the stop signal KILL:** the world would not be saved.
- **Still starting:** Minecraft does not listen while it loads, so it would be killed instead of stopped. Wait until players can join.

The page also warns you when the world is in a volume without a name (deleting the container can delete the world), when the container has a start command of its own, when it did not stop cleanly the last time, and when a program like Watchtower could replace it during the copy.

**If the original can't be started again** after a copy, a red notice tells admins on every page. The panel keeps trying, also after a restart and while Docker is away. **Bring In a Server** has two buttons for it: **Start It Now** and **Leave It Stopped**. You can copy the next server once that is settled.

If the original has the restart rule `always`, Docker starts it again after a reboot: change that rule or remove the container once you're happy with the copy.

## When a server doesn't start

A server that gives up while starting is shown as **Crashed**, also when its software quit quietly, as Fabric and Quilt do. Where the panel recognizes the reason, the entry under **Monitoring → History** says it in plain words with what to do, for example that a mod only works in the player's game and has to be removed or disabled. It names the mod where the log does: a mod that needs another one, mods that don't fit together, or a mod that fails by itself.

If the reason isn't recognized, **View Captured Log** on that entry shows the end of the log, where it usually is. [Your server will not start](guide-server-wont-start.md) goes through the common ones.

## Docker networks

By default Docker puts every server in its standard network, and you don't have to do anything. If a server should share a network with another container, such as a reverse proxy or a database, admins set it under **Settings → Configuration → Advanced Docker Settings → Docker network** (or in the wizard). Pick an existing network from the list, or type a new name and the panel creates it. It applies once the server is rebuilt.

## Sleeping servers

A server that nobody plays on still uses memory. With **Sleep When Empty** on, the panel lets it stop after a while and starts it again when somebody joins. Turn it on in **Settings**, under **Start on Panel Boot**, then click **Save Changes** and **Apply Changes**. How long the server waits is under **Auto-Pause / Auto-Stop**, further down the same page.

![A sleeping server](images/sleeping-server.png)

While it sleeps:

- **In the panel** it reads **Sleeping**, not stopped or crashed.
- **In the game's server list** it shows its name with "Sleeping. Join to wake it up."
- **The first player who joins** is told that the server is starting and to try again in a minute. Just looking at the server list never wakes it.

**Start** wakes it from the panel, and **Stop** switches it off: joining no longer starts it until it has run again and fallen asleep by itself.

### Who can wake it

- **Without a whitelist,** anybody who can reach the server's port. The switch then shows a warning. If only your friends play, turn the whitelist on.
- **With the whitelist on,** only names on it, and operators. Banned names never wake it.
- **The name isn't proven.** Only the running server can check with Mojang who somebody is. So a person who knows a name on your whitelist, or an operator's, can wake the server with it. They still can't get in, as long as **online mode** is on. With online mode off, nobody checks names at all, and such a person can also play.
- **Bedrock players can't wake it when Geyser runs on the server,** because Geyser sleeps along with it. Somebody on Java Edition has to join, or you start it in the panel. A Geyser that runs on its own, outside the server, stays awake, and its players wake the server like everybody else. With the whitelist on, their names have to be on it the way the server sees them, usually with a `.` in front.
- **Players on versions older than Minecraft 1.7** can't wake it.

Programs on the internet that try every address can wake a server that has no whitelist. If joins try three times within six hours and nobody gets to play, because nobody stayed or because the server didn't start, joining stops waking it for a while. After a start that failed, the panel also waits before the next join may try again: a minute, then ten. The panel says so on the server's page, and **Start** always works.

### What else happens while it sleeps

- **Backups** run as usual. While the panel works on the server's files (a backup, a restore, a world or mods being installed), joining doesn't start it. The server's page and the game's server list say so, and the player is asked to try again in a few minutes.
- **Modpack updates** switch the sleep off first, so that nobody can start the server halfway. If the update fails before it changed anything, the server goes back to sleep. If it fails later, the server stays **Stopped** until you start it.
- **Scheduled restarts and commands** are skipped and noted in the history. A scheduled start starts it, a scheduled stop switches it off.
- **Restarting the panel** changes nothing: it stays asleep, also with **Start on Panel Boot** on.

### When it doesn't wake

While the server sleeps, the panel itself answers on the game port. When it can't, the server reads **Stopped**, its page says why, and the panel tries again every minute.

- **The panel runs in Docker.** It then starts a small helper container for each sleeping server, called `msm-wake-` and the server's id. It holds the game port and nothing else: no access to Docker, to your files or to any password. It goes away when the server starts.
- **Docker is on another machine than the panel.** Then this can't work, because the port is on the other machine. A panel in a container that reaches Docker through a socket proxy or `host.docker.internal` is fine, as long as both are on the same machine.
- **The panel runs straight on Windows.** Windows may ask once whether Node.js may accept connections. Allow it, or only this machine can wake the server.
- **You start the container with another tool.** That fails while the port is held. Use **Start** in the panel.
- **Players come through a proxy** like Velocity that finds the server by its container name. Joins then don't reach the panel. Let the proxy use this machine's address and the game port.
