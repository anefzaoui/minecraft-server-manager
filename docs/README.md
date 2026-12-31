# Minecraft Server Manager Documentation

A complete, self-hosted control panel for [itzg/docker-minecraft-server](https://github.com/itzg/docker-minecraft-server). Create, run, and manage Minecraft servers from your browser. No command line, no editing YAML by hand.

![Dashboard](images/dashboard.png)

## Start here

- **[Getting started](getting-started.md)**: first-run setup, signing in, and finding your way around.
- **[Podman deployment](podman.md)**: rootless Podman on Fedora/Aurora, quadlet and podman-compose, SELinux notes.
- **[Reverse proxy](reverse-proxy.md)**: the panel behind Caddy, NGINX or Traefik with HTTPS, and what works for the game's own traffic.
- **[The dashboard](dashboard.md)**: the at-a-glance view of every server, players, and activity.

## Running servers

- **[Creating & managing servers](servers.md)**: the creation wizard and its defaults, bringing in a server that already runs in Docker, server types, versions, per-server settings, extra ports, and crash reports.
- **[Console & chat commands](console-and-chat.md)**: the live console, and custom in-game chat commands that run as the player.
- **[Modpacks](modpacks.md)**: install CurseForge, Modrinth, FTB, and GT New Horizons packs, always pinned to an exact version, and how downloads work.
- **[Worlds & files](worlds-and-files.md)**: swap worlds, add mods, plugins, and whole Modrinth collections, and work with the server's files in the browser.
- **[Shrinking a world](world-shrink.md)**: reclaim disk space by removing chunks nobody visits, on its own or as part of a backup.
- **[Live map](live-map.md)**: a one-click BlueMap 3D map of the world, behind the panel's sign-in.
- **[Letting Bedrock players join](bedrock-players.md)**: phones, consoles, and Windows on a Java server, with Geyser and Floodgate.
- **[Invites & status page](invites-and-status-page.md)**: the address, invite text and client modpack for friends, and a public status page.

## Data & automation

- **[Per-server chatbot](chatbot.md)**: local/OpenAI-compatible conversation, outreach, retained transcripts, and constrained gameplay powers.
- **[Backups](backups.md)**: one-click snapshots, scheduled backups, how many to keep (panel-wide or per server), restore, and going back to an older panel version.
- **[Blueprints](blueprints.md)**: capture a server's whole configuration and stamp out new ones from it.
- **[Schedules and automations](schedules.md)**: restarts, backups, and commands by the clock, or when something happens on a server.
- **[Storage](storage.md)**: per-server disk usage and panel-enforced quotas.
- **[Updates](updates.md)**: track new server, pack, image, and mod versions, check which Minecraft versions your mods support, undo a mod update, and update the panel itself.
- **[Activity log](activity.md)**: an audit trail of everything that happened.
- **[Integrations](integrations.md)**: Discord webhook notifications, the Alerts category, and the Discord bot that starts and stops servers.
- **[Public API](public-api.md)**: a token-authenticated HTTP API for fetching server status, players, and backups from outside the panel, including a Prometheus metrics endpoint. Keys only read, unless you let one start, stop, and restart servers you pick.

## Accounts & security

- **[Users & roles](users-and-roles.md)**: admin, operator, and viewer, what each can do, and per-server permissions that refine them.
- **[Two-factor authentication](two-factor-authentication.md)**: protect your login with an authenticator app.

## Guides

Not specific to this panel: the questions every Minecraft server owner runs into.

- **[How much RAM does a server need?](guide-server-memory.md)**: the two numbers to set, and why an idle server reads as 12 GB.
- **[Vanilla, Paper, Fabric, Forge, NeoForge, Quilt](guide-choosing-a-loader.md)**: which to run, and the plugin/mod difference behind the choice.
- **[Your server will not start](guide-server-wont-start.md)**: reading the log, and the handful of causes behind most failures.
- **[Backups that actually restore](guide-backups.md)**: consistent copies, what else to keep, and testing one before you need it.
- **[Moving a server to another host](guide-moving-a-server.md)**: the order that keeps downtime short and inventories intact.

## Under the hood

- **[Architecture](architecture.md)**: how the panel is put together.
- **[The website](website.md)**: how minecraft-server-manager.com is built, translated, and deployed from this repo.

---

> Screenshots in these docs are taken in the panel's dark theme. The panel starts dark unless your OS prefers light; use the theme toggle in the top bar to switch.
