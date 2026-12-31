# Roadmap

What's done in Minecraft Server Manager, what's being worked on, and what's been asked for. Each item links to its
issue or pull request, where the details and the discussion are. Released changes are described in
[CHANGELOG.md](CHANGELOG.md), and the known rough edges of features that already ship are in the README's
[Status & areas that need work](README.md#status--areas-that-need-work). Bug reports and ideas are welcome in
[Issues](https://github.com/anefzaoui/minecraft-server-manager/issues), questions in
[Discussions](https://github.com/anefzaoui/minecraft-server-manager/discussions).

This page reports status only. An item under "Asked for" is an open request, not a promise: it ships when a pull
request for it is reviewed, verified on a real panel and merged.

✅ done · 🔄 being worked on · 📋 asked for · 🔍 looking into it

## Done since 0.15.0 (not released yet)

- ✅ An extra port can be opened on TCP and UDP at once
  ([#123](https://github.com/anefzaoui/minecraft-server-manager/issues/123))
- ✅ Tests no longer write into the real migrations folder, which broke other test files running at the same time
  ([#63](https://github.com/anefzaoui/minecraft-server-manager/issues/63))
- ✅ Tests on Windows clean up their temporary folders
  ([#103](https://github.com/anefzaoui/minecraft-server-manager/issues/103))
- ✅ No test can reach the Docker daemon of the machine it runs on
  ([#109](https://github.com/anefzaoui/minecraft-server-manager/issues/109))
- ✅ A restore cut off partway no longer costs a server its old world: the next start puts it back, or keeps both copies
  when it can't tell ([#100](https://github.com/anefzaoui/minecraft-server-manager/issues/100))
- ✅ A pinned Forge, NeoForge, Paper or Purpur build is cleared whenever the server's Minecraft version changes, not
  only from the Updates page ([#61](https://github.com/anefzaoui/minecraft-server-manager/issues/61))
- ✅ The Minecraft version and loader build upgrade is a service with its own tests
  ([#62](https://github.com/anefzaoui/minecraft-server-manager/issues/62))
- ✅ In step with the server image 2026.12.2: three new Minecraft 26.4 server settings, plugins from Hangar by name, and a new
  server first refreshes a copy of the image that is more than a week old
- ✅ A server whose image still has a Java from before a critical security fix says so, with a button that updates it
  ([#144](https://github.com/anefzaoui/minecraft-server-manager/issues/144))
- ✅ Rootless Podman support ([#97](https://github.com/anefzaoui/minecraft-server-manager/pull/97))
- ✅ A config edited in the Configs tab survives a Modrinth pack update ([#118](https://github.com/anefzaoui/minecraft-server-manager/issues/118)), and the tab lists a server's own
  configs first and says when its list is cut short ([#120](https://github.com/anefzaoui/minecraft-server-manager/issues/120))
- ✅ A port taken in the last moment no longer stops a new server from starting ([#117](https://github.com/anefzaoui/minecraft-server-manager/issues/117))
- ✅ A browser tab that can't keep up with the console no longer grows the panel's memory, and catches up in seconds
  ([#122](https://github.com/anefzaoui/minecraft-server-manager/issues/122))
- ✅ An open console tab follows its account's permissions at once, and the file manager keeps the panel's own files
  closed ([#152](https://github.com/anefzaoui/minecraft-server-manager/pull/152))
- ✅ Backups can be checked for damage, on demand and on a schedule; one schedule can cover every server; a scheduled
  backup of a stopped server is skipped while nothing changed; server cards show the age of the last backup
  ([#74](https://github.com/anefzaoui/minecraft-server-manager/pull/74), [#75](https://github.com/anefzaoui/minecraft-server-manager/pull/75), [#81](https://github.com/anefzaoui/minecraft-server-manager/pull/81))
- ✅ A Health page with crashes, out-of-memory stops and auto-restarts, and a tray for running tasks on every page
  ([#76](https://github.com/anefzaoui/minecraft-server-manager/pull/76), [#77](https://github.com/anefzaoui/minecraft-server-manager/pull/77))
- ✅ The wizard and the update offers only show Minecraft versions the server type really has a build for, and saving
  settings that need a rebuild shows what changes first ([#78](https://github.com/anefzaoui/minecraft-server-manager/pull/78))
- ✅ Docker networks can be picked from a list or made in the panel; backups and players in the public API; logs as a zip
  ([#73](https://github.com/anefzaoui/minecraft-server-manager/pull/73), [#80](https://github.com/anefzaoui/minecraft-server-manager/pull/80))
- ✅ The panel connects by itself when Docker starts after it, and a real crash is told apart from a stop right away
  ([#73](https://github.com/anefzaoui/minecraft-server-manager/pull/73), [#89](https://github.com/anefzaoui/minecraft-server-manager/pull/89))
- ✅ One written style for every text in the panel, checked by a test ([#83](https://github.com/anefzaoui/minecraft-server-manager/pull/83))
- ✅ A server can be unlinked from its modpack and keeps everything installed ([#130](https://github.com/anefzaoui/minecraft-server-manager/issues/130)), and the invite of a modpack
  server names the pack to install ([#107](https://github.com/anefzaoui/minecraft-server-manager/issues/107))
- ✅ The panel warns when its data folder isn't kept ([#145](https://github.com/anefzaoui/minecraft-server-manager/issues/145)), and offers IPv6 addresses ([#112](https://github.com/anefzaoui/minecraft-server-manager/issues/112))
- ✅ A world install cut off halfway is finished at the next start ([#146](https://github.com/anefzaoui/minecraft-server-manager/issues/146)), and a taken port is named wherever a server
  starts ([#147](https://github.com/anefzaoui/minecraft-server-manager/issues/147))
- ✅ TPS is read correctly on NeoForge 1.20.5 and newer
- ✅ Large downloads go through [Mister Download Manager](https://github.com/anefzaoui/misterdownloadmanager), built into the panel: several
  connections at once, a dropped one goes on where it stopped, and the panel's own downloader resumes too and has no
  10-minute limit any more
- ✅ A clearer panel: the dashboard shows the servers first, mods a modpack server runs without can be included again, jars
  upload straight from the Mods tab, a deleted server's backups restore onto another server, backups carry notes, and
  World Controls speak every Minecraft version's rule names
- ✅ Tests no longer lose a connection on a busy machine ([#102](https://github.com/anefzaoui/minecraft-server-manager/issues/102))
- ✅ A reverse proxy guide for the panel and for the game's own traffic
  ([#162](https://github.com/anefzaoui/minecraft-server-manager/issues/162))
- ✅ Crash reports have a tab of their own: read and unread, the newest one opened up, old ones in a short table, and
  deleting one, several or everything older than a date
  ([#91](https://github.com/anefzaoui/minecraft-server-manager/issues/91))
- ✅ Popular modpacks, mods and plugins show before you search
  ([#161](https://github.com/anefzaoui/minecraft-server-manager/issues/161))
- ✅ A whole Modrinth collection installs from its link, with what each mod needs and why some are left out
  ([#131](https://github.com/anefzaoui/minecraft-server-manager/issues/131))
- ✅ Players on Paper, Purpur and Spigot are recorded (joins, leaves, chat, chat commands), and nobody is missed in a
  server's first minute
- ✅ The file manager can download, move, copy and delete several files and folders at once
- ✅ The panel saves a snapshot of its own database before every upgrade, and the docs explain how to go back
- ✅ A server that can't start says why and names the mod at fault, instead of looking like a normal stop
- ✅ Bedrock players: one Bedrock Port setting opens TCP and UDP and tells Geyser, with a guide for the rest
  ([#153](https://github.com/anefzaoui/minecraft-server-manager/issues/153))
- ✅ The panel offers the port a mod like Simple Voice Chat needs, and checks extra ports before saving them
  ([#156](https://github.com/anefzaoui/minecraft-server-manager/issues/156))
- ✅ API keys that can start, stop and restart the servers picked for them
  ([#157](https://github.com/anefzaoui/minecraft-server-manager/issues/157))
- ✅ A Discord bot that starts, stops and restarts servers for the people you pick
  ([#155](https://github.com/anefzaoui/minecraft-server-manager/issues/155))
- ✅ Panel-wide Analytics page (Overview, Servers, Players, activity heatmap) and Keep Player Stats on server delete
  ([#184](https://github.com/anefzaoui/minecraft-server-manager/issues/184))
- ✅ Automations: when something happens on a server (a join, everyone leaving, a crash, a failed backup, low disk
  space), say something, run a command, back up, restart, or tell Discord
- ✅ A server's Minecraft version can be changed from its Overview, with a backup first, and no start opens a world with
  an older version ([#132](https://github.com/anefzaoui/minecraft-server-manager/issues/132))
- ✅ Cleanroom servers: Forge mods for 1.12.2 on current Java, from the wizard, without a question at the first start
  ([#143](https://github.com/anefzaoui/minecraft-server-manager/issues/143))
- ✅ A default for every setting of the create wizard, such as PvP, Aikar's flags, or the time zone
  ([#158](https://github.com/anefzaoui/minecraft-server-manager/issues/158))
- ✅ Bring in a Minecraft server that already runs in Docker: the panel copies its world and settings, and the
  original stays as it is ([#159](https://github.com/anefzaoui/minecraft-server-manager/issues/159))
- ✅ A public link to a server's live map, off by default, and the map in its own closed-off frame
  ([#127](https://github.com/anefzaoui/minecraft-server-manager/issues/127))
- ✅ Sleep When Empty: an empty server stops, and joining it starts it again
  ([#163](https://github.com/anefzaoui/minecraft-server-manager/issues/163))
- ✅ Mods and plugins have an update policy of their own, with a backup and the old files back when a server doesn't come up
  ([#160](https://github.com/anefzaoui/minecraft-server-manager/issues/160))
- ✅ Files you changed in a modpack survive its updates, and you see which of them the new version changes too
- ✅ A new server gets at least 1 GB of memory beside its Java heap, so a small one no longer runs out of memory at its first start
- ✅ Copying a world with a linked folder in it works on Windows too, and the panel names the links it left out

## Released

The full notes for each release are in [CHANGELOG.md](CHANGELOG.md).

- ✅ **0.15.0**: change a server's game port, mod loader build and modpack version after it was created; backup
  retention in the panel; mod config editing; console autocomplete; a settings save changes only what was changed; the
  one-line installer works ([#64](https://github.com/anefzaoui/minecraft-server-manager/issues/64),
  [#69](https://github.com/anefzaoui/minecraft-server-manager/issues/69),
  [#92](https://github.com/anefzaoui/minecraft-server-manager/issues/92),
  [#93](https://github.com/anefzaoui/minecraft-server-manager/issues/93),
  [#113](https://github.com/anefzaoui/minecraft-server-manager/issues/113))
- ✅ **0.14.1**: a newer Minecraft version is offered only when every mod has a build for it; the Versions tab; undo a
  mod update ([#52](https://github.com/anefzaoui/minecraft-server-manager/issues/52))
- ✅ **0.14.0**: per-server permissions for operators and viewers, down to hiding a server entirely
  ([#43](https://github.com/anefzaoui/minecraft-server-manager/issues/43))
- ✅ **0.13.2**: settings changed in the panel survive a restart; creating a server from a modpack works again
  ([#39](https://github.com/anefzaoui/minecraft-server-manager/issues/39))
- ✅ **0.13.1**: the Settings dialogs work again; the memory meter explains a heap given up front
  ([#37](https://github.com/anefzaoui/minecraft-server-manager/issues/37),
  [#25](https://github.com/anefzaoui/minecraft-server-manager/issues/25))
- ✅ **0.13.0**: a public read-only API, live monitoring, world shrinking, ignoring an update, defaults for new servers,
  backup renaming, a mobile pass over every page
- ✅ **0.12.0**: update safety: no unpinned modpack updates, and an update policy that does what it says
  ([#22](https://github.com/anefzaoui/minecraft-server-manager/issues/22),
  [#24](https://github.com/anefzaoui/minecraft-server-manager/issues/24))
- ✅ **0.11.0**: content sources: Hangar, SpigotMC and GitHub Releases, `.mrpack` import, checksum-verified downloads,
  mclo.gs crash analysis
- ✅ **0.10.0**: structured logging, rate limiting, a dedicated encryption key, automatic daily backups, health
  endpoints, datapacks and zip imports on the Mods tab
- ✅ **0.9.x**: the panel as a Docker container with a multi-arch image
  ([#1](https://github.com/anefzaoui/minecraft-server-manager/issues/1)), Advanced Docker Settings, GT New Horizons,
  two-factor sign-in, fixes for schedules, time zones, the live map and Bedrock players
- ✅ **0.1.0 to 0.8.0**: the first public release (servers, modpacks, console, players, backups, schedules, blueprints,
  the live map, the status page) and the UI overhaul

## Being worked on

### Pull requests in review

Contributions waiting for review. Each is reviewed line by line and run on a real panel before it can merge.

- 🔄 Interface translations ([#66](https://github.com/anefzaoui/minecraft-server-manager/pull/66))
- 🔄 Native Bedrock runtime ([#65](https://github.com/anefzaoui/minecraft-server-manager/pull/65), see
  [#19](https://github.com/anefzaoui/minecraft-server-manager/issues/19))

## Asked for

Nothing is waiting here right now. New ideas are welcome in
[Issues](https://github.com/anefzaoui/minecraft-server-manager/issues).

## Looking into it

- 🔍 What Bedrock Edition support would actually take: research only, nothing committed
  ([#19](https://github.com/anefzaoui/minecraft-server-manager/issues/19))
