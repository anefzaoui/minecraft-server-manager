# Minecraft Server Manager

<p align="center">
  <img src="docs/screenshots/01-dashboard.png" alt="Dashboard with all Minecraft servers at a glance" width="920">
</p>

<p align="center">
  <a href="https://github.com/anefzaoui/minecraft-server-manager/releases/latest"><img src="https://img.shields.io/github/v/release/anefzaoui/minecraft-server-manager?logo=github" alt="GitHub release"></a>
  <a href="https://github.com/anefzaoui/minecraft-server-manager/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/anefzaoui/minecraft-server-manager/ci.yml?logo=github&label=ci" alt="CI"></a>
  <a href="https://github.com/anefzaoui/minecraft-server-manager/pkgs/container/minecraft-server-manager"><img src="https://img.shields.io/badge/ghcr.io-amd64%20%7C%20arm64-2496ED?logo=docker&logoColor=white" alt="GHCR image"></a>
  <img src="https://img.shields.io/github/stars/anefzaoui/minecraft-server-manager?logo=github" alt="GitHub stars">
  <img src="https://img.shields.io/badge/node-%E2%89%A524-339933?logo=nodedotjs&logoColor=white" alt="Node 24+">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/anefzaoui/minecraft-server-manager" alt="MIT license"></a>
</p>

A complete, self-hosted control panel for Minecraft servers that run as Docker containers on the
[itzg/docker-minecraft-server](https://github.com/itzg/docker-minecraft-server) image. It aims to
rival commercial panels (Pterodactyl, Multicraft, AMP) in polish and capability while staying
entirely free and local.

**Zero paid services. Everything runs on your machine, and your entire panel is one folder you can
copy to migrate.**

🤖 **Made with AI help:** most of the code is written with Claude Code, and every feature is
designed, reviewed and tested by a human. The details are in [AI-DECLARATION.md](AI-DECLARATION.md).

| 🚀 [Installation](#installation) | ✨ [Getting Started](docs/getting-started.md) | 📜 [Documentation](docs/README.md) | 🖼️ [Screenshots](#screenshots) |
| -------------------------------- | --------------------------------------------- | ---------------------------------- | ------------------------------ |

<h3 align="center">💬 We now have a Discord!</h3>

<p align="center">
  <b>Report bugs, suggest features, get help from real humans, and show off your servers.</b><br>
  There's a support forum, a showcase for your creations, and a dev corner if you want to contribute.
</p>

<p align="center">
  <a href="https://discord.gg/Ud6TrQkbDZ"><img src="https://img.shields.io/badge/Join%20the%20MSM%20Discord-5865F2?logo=discord&logoColor=white&style=for-the-badge" alt="Join the MSM Discord"></a>
</p>

<h3 align="center">👥 The people who build MSM</h3>

<p align="center">
  <a href="https://github.com/anefzaoui/minecraft-server-manager/graphs/contributors"><img src="docs/images/contributors.svg" alt="The people who have contributed code to this panel" width="636"></a>
</p>

<p align="center">
  <b>Most of this panel was written by people who showed up and stayed.</b><br>
  Every one of them started with a single issue or a single pull request, and that is still how it
  starts. Fix a typo, send a crash log, or pick something from
  <a href="#status--areas-that-need-work">areas that need work</a>. You will get help along the way,
  and your face lands here.
</p>

<p align="center">
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/Start%20here-CONTRIBUTING.md-3fa62b?style=for-the-badge" alt="Start here: CONTRIBUTING.md"></a>
  <a href="#status--areas-that-need-work"><img src="https://img.shields.io/badge/Pick%20a%20target-areas%20that%20need%20work-24292f?style=for-the-badge" alt="Pick a target: areas that need work"></a>
</p>

<p align="center">
  <a href="https://github.com/anefzaoui/minecraft-server-manager/issues"><img src="docs/images/contributors-reports.svg" alt="People credited for reports and ideas that shipped" width="374"></a>
</p>

<p align="center">
  <sub><b>These people made MSM better without writing any code.</b> A careful bug report or a good
  idea is worth just as much here, and it puts you on this page too.</sub>
</p>

## Features

**Run your servers**

- 🐳 **One Docker container per server**, with its own memory, CPU, and disk limits. Start, stop, restart, and rebuild from the browser, on a phone too
- 🧙 **Guided wizard**: Simple or Advanced, every setting explained in plain English, with defaults you choose. Or [bring in a server](docs/servers.md#bringing-in-a-server-that-already-runs-in-docker) that already runs in Docker: the panel copies it and leaves the original as it is
- 🖥️ **Live console and chat** with what players say, world controls, and **player moderation**: whitelist, ops, bans, teleports
- 📁 **File manager**: edit in the browser, or tick several files and folders to download, move, copy, or delete them together
- 📱 **Bedrock players can join**: one setting opens the port on TCP and UDP and tells Geyser ([how](docs/bedrock-players.md)). The port a voice chat mod needs is offered in one click

**Mods and modpacks**

- 📌 **Modpacks pinned to an exact version**: CurseForge, Modrinth, FTB, and GT New Horizons. An update takes a backup first and rolls back in one click. On CurseForge and Modrinth packs it leaves the config files you changed alone
- 🧩 **Mods and plugins from five sources**: search Modrinth, CurseForge, Hangar, and SpigotMC, with the popular ones listed before you type, or add from GitHub Releases by link. Only CurseForge needs an API key
- 🔗 **Add by link, or import**: a project page, a GitHub repo, a whole **Modrinth collection**, a `.mrpack`, a CurseForge export, or your own zip of jars
- 🧠 **Versions that fit**: pick mods and get the newest loader and Minecraft version they all support. Change a server's Minecraft version later, with a backup first and versions older than the world greyed out
- ⚡ **Fast, verified downloads**: large files come through [Mister Download Manager](https://github.com/anefzaoui/misterdownloadmanager), built in. Downloads from a registry are checksum-verified, and a mod several servers use is stored once

**Keep them safe**

- 💾 **Backups** every day from the start, checked for damage, with retention you set. The panel also saves a **snapshot of itself before every upgrade**
- ⬆️ **Update the panel from Settings**: one button on a Docker install. Your servers keep running, and if the new version doesn't start, the panel goes back to the one you had
- 🔥 **Crashes and failed starts explained** in plain words, naming the mod at fault, with one-click [mclo.gs](https://mclo.gs) insights
- 🛡️ **Java security notice** when a server still runs a Java from before a critical fix, with a button that updates it
- 👥 **Several users** with roles, **per-server permissions**, and **two-factor sign-in**

**Let them run themselves**

- ⏰ **Schedules and automations**: restart, back up, or run a command by the clock, or when a player joins, everyone has left, or the server crashes. For one server, several, or all of them
- 😴 **Sleep When Empty**: a server nobody plays on stops by itself and gives its memory back. The first player who joins wakes it ([how](docs/servers.md#sleeping-servers))
- 🔄 **Updates on your terms**: one policy for the modpack, one for the mods and plugins you added. Leave them alone, get told, or [let them install by themselves](docs/updates.md#automatic-updates-for-mods-and-plugins) after a backup, with the old files put back if the server doesn't start
- 🔔 **Discord**: notifications by webhook, and an optional **bot** that starts and stops servers for the people you pick
- 🔌 **Public API** with Prometheus metrics. Keys only read, unless you let one start and stop the servers you choose

**And more**

- 🗺️ One-click **live map** (BlueMap), which you can share with a **public link**, a **public status page**, and invites with a client modpack
- 📈 **Analytics** for the whole panel and per server: playtime, players online, the busiest hours, and a scoreboard. Also inventory history, and storage use with quotas
- 📜 **Blueprints** (`.mcserver.zip`): export a server, import it anywhere, get the same server
- 🪄 Optional **in-game chatbot** on your own or any OpenAI-compatible model ([docs](docs/chatbot.md))

> **📚 New here?** The **[full documentation](docs/README.md)** walks through every feature with screenshots: [getting started](docs/getting-started.md), [servers](docs/servers.md), [modpacks](docs/modpacks.md), [backups](docs/backups.md), [reverse proxy](docs/reverse-proxy.md), and more. The [feature tour](#features-in-depth) further down this page has the detailed version of the list above.

---

## Installation

### Requirements

- **Node.js 24+** (current LTS) for the from-source install: uses the built-in `node:sqlite` (flagless from Node 24), so there are
  **no native modules to compile**. The panel prints a clear message and exits if run on an older Node. (The Docker image bundles its own runtime.)
- **Docker**
  - **Windows:** Docker Desktop (WSL2 backend). The panel talks to `\\.\pipe\docker_engine`.
  - **macOS:** Docker Desktop (`/var/run/docker.sock`).
  - **Linux:** Docker Engine (`/var/run/docker.sock`; add your user to the `docker` group).
- **Rootless Podman 4.0+** (Linux, alternative to Docker): the quadlet deploy needs Podman 4.0+ with systemd user services. Verified on 6.1.3 (Fedora/Aurora, SELinux enforcing). Enable `podman.socket` and `loginctl enable-linger` first; see [docs/podman.md](docs/podman.md).
- A few GB of disk for server images + worlds.

The panel and the Docker daemon are expected to run on the **same host** (server data is bind-mounted
by host path).

### 🐳 Option 1: Docker (Linux hosts, Portainer, Dockge, compose)

A pre-built multi-arch image (amd64 + arm64) is published to GHCR:
`ghcr.io/anefzaoui/minecraft-server-manager:latest`. `:latest` follows every change merged to `main`;
to stay on one release, pin its version tag, e.g. `:v0.15.0`, which is published once and doesn't
change afterwards.

On a fresh Linux server, the installer does the whole thing: installs Docker if it's missing, writes
`/opt/msm`, starts the panel, and waits until it answers.

```bash
curl -fsSL https://raw.githubusercontent.com/anefzaoui/minecraft-server-manager/main/deploy/install.sh | sudo bash
```

Later, update from **Settings** in the panel ([how](docs/updates.md#updating-the-panel-itself)), or run the installer
again: it keeps your data, your `.env`, and any edits you made to the
compose file. `--help` lists the rest: `--dir`, `--port`, `--bind 127.0.0.1` for a reverse-proxy
setup, `--tag v0.15.0` to pin a version, and `--uninstall`, which asks you to type `yes` first (add
`--yes` where there is no terminal to answer on, such as cron or cloud-init).

Prefer to drive it yourself, or using Portainer/Dockge? Grab the
[docker-compose.yml](docker-compose.yml) from the repo root, set **one** variable, and start:

```bash
mkdir -p /opt/msm/data
echo "DATA_DIR_HOST=/opt/msm/data" > .env   # ABSOLUTE host path for all panel data
docker compose up -d
```

Open **http://your-host:25564**. In Portainer/Dockge, paste the compose file as a stack and set
`DATA_DIR_HOST` in the stack's environment.

> [!IMPORTANT]
> The panel drives the **host's Docker daemon** through the mounted socket, and anything that holds
> the Docker socket is root-equivalent on the host, so treat the panel's admin login accordingly and
> never expose the UI raw to the internet. Docker Desktop (Windows/macOS) is not a target for this
> mode; run the panel natively there.

<details>
<summary><b>How the containerized panel works, and what to know</b></summary>

- The panel drives the **host's Docker daemon** through the mounted `/var/run/docker.sock` and creates
  each Minecraft server as a **sibling container** (not a child). Game ports are published by those
  containers directly on the host, so the panel container itself only exposes the web UI port.
- `DATA_DIR_HOST` is required and must be the **absolute host path** of the directory mounted at
  `/data`: bind mounts are resolved by the daemon against the **host** filesystem, so the panel
  re-roots every path it hands to Docker from its container-local view onto that host path. Without
  it the daemon would mount host directories that don't exist.
- The container binds to `0.0.0.0` **inside its own network namespace**; publish `127.0.0.1:25564:25564`
  instead of `25564:25564` if a reverse proxy on the host fronts the panel (then set `TRUST_PROXY` +
  `COOKIE_SECURE`).
- Features that reach a **sibling** container directly (currently just the live map (BlueMap))
  try, in order: every Docker-network IP the sibling container has (its own container port, no
  host-port involved), then the sibling's HOST-published port via `host.docker.internal` (not
  `127.0.0.1`, which is the panel's own loopback, not the host's). Whichever answers first is
  cached. The bundled `docker-compose.yml` maps `host.docker.internal` via `extra_hosts:
host.docker.internal:host-gateway` (Docker Engine 20.10+) for the fallback path; a raw
  `docker run` or a stack tool that doesn't read `extra_hosts` from the compose file needs the
  equivalent `--add-host=host.docker.internal:host-gateway` flag, or set `MAP_PROXY_HOST`
  yourself.
- **Reverse-proxy setups (Pangolin, NGINX, Traefik…) where a server's Docker network is set**
  (Advanced Docker Settings) for the reverse proxy to reach it directly: put the **panel**
  container on that same network too (add a `networks:` block to the panel service in
  `docker-compose.yml`, referencing it as `external: true`) so the direct container-IP path above
  actually has a route. Without that, the panel falls back to the host-published-port path,
  which may not be reachable at all in a network topology built around bypassing host ports.

</details>

### 🦭 Option 2: Rootless Podman (Fedora/Aurora)

No Docker installed? MSM ships a rootless Podman deployment (quadlet and
podman-compose) using the same published image as Docker, driving the user's
Docker-compatible Podman socket instead of `/var/run/docker.sock`. Verified on
Podman 6.1.3 with SELinux enforcing. See [docs/podman.md](docs/podman.md) for
the install, socket setup, and SELinux notes.

### 🖥️ Option 3: From source (any OS, incl. Windows/macOS)

```bash
git clone https://github.com/anefzaoui/minecraft-server-manager.git minecraft-server-manager
cd minecraft-server-manager
pnpm install               # installs deps and builds the Tailwind CSS (postinstall)
pnpm run build             # optional: also build the esbuild client-JS bundle (raw source is served otherwise)
cp .env.example .env      # optional - all values have sane defaults
pnpm start                 # or: pnpm run dev (auto-restart + CSS watch)
```

Open **http://localhost:25564**. By default the panel binds to **localhost only** (`127.0.0.1`), so it's
reachable just from this machine; set `PANEL_HOST=0.0.0.0` to reach it across your LAN. The **first run**
walks you through a system check, creating the admin account, and optional panel configuration (public
domain, CurseForge key, time zone). If Docker isn't running you still get the full UI, and the lifecycle
features light up when the daemon comes up.

> If you start with a non-loopback `PANEL_HOST`, first-run `/setup` is PIN-gated: a 6-digit PIN is
> printed to the server console and must be entered before the admin account can be created.

You do **not** need to set anything in `.env` to start: on first run the panel generates a strong
random cookie secret (`data/.session-secret`) and a separate at-rest encryption key
(`data/.secret-key`). Set `SESSION_SECRET` yourself only if you want to control it (e.g. to share one
across replicas); the at-rest key is always machine-local, so keep `data/.secret-key` with your
backups.

### ⚙️ Option 4: Under a process manager (PM2 / systemd)

For a from-source install that should survive reboots. Gotcha with **PM2**: it launches apps
with whatever Node version started the PM2 _daemon_, and later switching your shell with `nvm` does
**not** change it. A restart can silently re-launch on the old version and fail the Node-24 preflight.
Pin the interpreter per app:

```bash
pm2 start src/server.js --name minecraft-server-manager --interpreter "$(nvm which 24)"
pm2 save
```

(or `pm2 kill && pm2 resurrect` to relaunch the whole daemon under your current default Node.)

### 🪟 Windows notes

- Docker Desktop must be running before you start/create servers.
- Share your project drive with Docker Desktop (Settings → Resources → File sharing) so bind mounts
  work. The panel's Docker status endpoint tells you if the daemon is unreachable.
- Bind mounts on Docker Desktop are slower than named volumes; the panel uses bind mounts anyway
  because _portability wins_: your entire panel is one folder.

> **Time zone & region:** picked during first-run setup (auto-detected from your system) and changeable
> in Settings. All dates and player-activity times display in the zone you choose.

---

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/03-server-overview.png" alt="Server overview"><br><sub><b>Server overview & controls</b>: connect address, live usage, and the world-controls rail that rides along on every tab.</sub></td>
    <td width="50%"><img src="docs/screenshots/02-create-wizard.png" alt="Create wizard"><br><sub><b>Guided create wizard</b>: Simple or Advanced; every <code>server.properties</code> knob applied from the first start.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/04-chat.png" alt="Admin chat"><br><sub><b>Admin chat</b>: styled <code>tellraw</code>/<code>say</code> to everyone or one player: colors, bold/italic/underline, chat-style log.</sub></td>
    <td><img src="docs/screenshots/05-console.png" alt="Live console"><br><sub><b>Live console &amp; RCON</b>: streamed logs with level filters and a command bar with history.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/06-mods.png" alt="Mods & plugins"><br><sub><b>Mods &amp; plugins</b>: pack-managed and custom mods, one-click toggle, search across Modrinth, CurseForge, Hangar, and SpigotMC, add by link, and zip import. Every jar is identified and compatibility-checked, and registry downloads are checksum-verified.</sub></td>
    <td><img src="docs/screenshots/07-worlds.png" alt="Worlds"><br><sub><b>Worlds</b>: reset/re-roll with a custom or random seed, duplicate, and a shared world library.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/09-settings.png" alt="Settings"><br><sub><b>Settings</b>: the full image env catalog with plain-English help, resource sliders, and an editor for the message in the server list.</sub></td>
    <td><img src="docs/screenshots/08-backups.png" alt="Backups"><br><sub><b>Backups</b>: save-safe archives with retention classes and one-click restore.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/10-history.png" alt="History"><br><sub><b>History</b>: every action is a structured event that says who did it, with captured log excerpts.</sub></td>
    <td><img src="docs/screenshots/11-chat-commands.png" alt="Custom chat commands"><br><sub><b>Custom chat commands</b>: owner-defined <code>!triggers</code> (RTP, warp, console) with cooldowns &amp; permissions.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/14-schedules.png" alt="Schedules"><br><sub><b>Schedules</b>: restarts, backups, and commands every hour, day, week, or month, or on a cron expression, with the next run shown.</sub></td>
    <td><img src="docs/screenshots/15-storage.png" alt="Storage analytics"><br><sub><b>Storage analytics</b>: per-server usage, largest files, orphan detection, and panel-enforced quotas.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/13-blueprints.png" alt="Blueprints"><br><sub><b>Blueprints</b>: portable <code>.mcserver.zip</code> recipes; export a server, import it anywhere, get the same server.</sub></td>
    <td><img src="docs/screenshots/16-versions.png" alt="Minecraft version compatibility"><br><sub><b>Version compatibility</b>: which future Minecraft versions your mods actually have builds for, per version, so an update is only ever offered when the mods can follow.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/images/analytics.png" alt="Analytics"><br><sub><b>Analytics</b>: playtime, players online, and the busiest hours across every server, with top players and servers.</sub></td>
    <td><img src="docs/images/automations.png" alt="Automations"><br><sub><b>Automations</b>: when a player joins, everyone has left, or the disk is nearly full, the panel says something, runs a command, backs up, or tells Discord.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/images/crash-mclogs-card.png" alt="Crash reports"><br><sub><b>Crash reports</b>: the newest one opened up, with its likely cause and the suspected mods.</sub></td>
    <td><img src="docs/images/change-version.png" alt="Changing the Minecraft version"><br><sub><b>Change the Minecraft version</b>: what it means for the world and the mods, before anything happens.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/images/config-form.png" alt="A mod's config file as a form"><br><sub><b>Mod configs</b>: a config file as a form, with the comments of the file as help. Only the values you changed are replaced.</sub></td>
    <td><img src="docs/images/updates-selected.png" alt="Several updates at once"><br><sub><b>Update Selected</b>: tick several mods and update them together, with one restart per server.</sub></td>
  </tr>
</table>

## Why this over Pterodactyl, Crafty Controller, or AMP?

All three are capable general game panels. This one is **purpose-built for Minecraft on the
[itzg/docker-minecraft-server](https://github.com/itzg/docker-minecraft-server) image**, so the parts
that are fiddly elsewhere are first-class here:

- **vs [Pterodactyl](https://pterodactyl.io/)**: no separate Wings daemon, database server, or "egg"
  setup to run; it's one Node process talking to your Docker socket. Minecraft-specific features
  (pinned modpacks, a shared deduplicated mod library, crash forensics, portable blueprints) are built
  in, not community add-ons.
- **vs [Crafty Controller](https://craftycontrol.com/)**: same free, self-hosted spirit, but every
  server is a clean, resource-capped **Docker container** rather than a bare process, with per-server
  disk quotas, a one-click live map, and portable `.mcserver.zip` blueprints.
- **vs [AMP](https://cubecoders.com/AMP)**: no per-machine licence and no paid tiers. **MIT-licensed
  and free**, with the itzg image's entire environment-variable surface exposed and explained in plain
  English.

Not affiliated with any of them.

---

## Features in depth

**Servers**

- **Made for many servers too**: the list shows one short row per server, with **Start**, **Stop**, and **Restart**, and
  what needs a look comes first ([details](docs/dashboard.md)).
- **Lifecycle**: create, start, stop, restart, rebuild, and delete, with a graceful RCON `stop` before the container
  stops, health-aware status, and crash detection with backoff. **Stop**, **Restart**, and **Rebuild Server** ask first when
  people are playing, and say how many. The game port can be changed later
  ([how](#ports-at-a-glance)).
- **Guided wizard**: a name, what the server runs, and **Create**. **Advanced Options** has every environment variable the
  image supports, each with plain-English help, plus a raw `KEY=value` escape hatch. Only non-default values are applied, and
  only Minecraft versions the server type has a build for are offered. An admin can set a
  [default for every setting](docs/servers.md#defaults-for-every-setting).
- **Bring in a server**: an admin can copy a container that runs the `itzg/minecraft-server` image into the panel, with its
  world and settings. The page says first what comes along and what stays behind. The original stops only while its files
  are copied and is never changed ([details](docs/servers.md#bringing-in-a-server-that-already-runs-in-docker)).
- **Console, chat & RCON**: live console over WebSocket with colors, search and level filters, command history, and
  autocomplete with syntax help. **Chat** shows what players say and what you send in one log. Every server gets a generated, encrypted RCON password.
- **Player moderation**: whitelist, ops (levels 1 to 4), bans, and IP bans, through RCON while running and in the JSON
  files while stopped. Teleport by coordinates, to a player, or to the nearest biome.
- **File manager**: read, edit, upload, and search a server's files. Tick several files and folders to move, copy, or
  delete them, or to download them as one zip ([details](docs/worlds-and-files.md#several-files-at-once)).
- **Bedrock and voice chat ports**: the **Bedrock Port** card opens one port for TCP and UDP and tells Geyser its number
  at every start ([guide](docs/bedrock-players.md)). When Simple Voice Chat is installed, the panel offers the port it
  needs, and [extra ports](docs/servers.md#extra-ports) are checked before they are saved.

**Mods, plugins, and modpacks**

- **Modpacks are always pinned**: "latest" is resolved to a concrete version when you install, so a restart never
  updates a pack. Updates are explicit: preview → backup → graceful stop → re-pin → rebuild → health monitoring →
  **one-click rollback** if it doesn't come up. On CurseForge and Modrinth packs, the config files you changed in the
  panel stay yours, and you see first which of them the new version changes too
  ([details](docs/modpacks.md#files-you-changed-in-a-modpack)). A server can also [leave its pack](docs/modpacks.md#unlinking-a-modpack)
  and keep everything installed.
- **Five sources, one browser**: search Modrinth and CurseForge, and on plugin servers also **Hangar** (PaperMC's
  plugin registry) and **SpigotMC** (via Spiget). **GitHub Releases** work by link. All five feed the update checker and
  the one-click updater. The most downloaded modpacks, mods, and plugins that fit show before you search.
- **Add by link**: a project page, a GitHub repo or release (bare `owner/repo` works), a Modrinth slug, or a direct
  `.jar` URL. The panel finds the right build for the server's loader and Minecraft version.
- **Modrinth collections**: paste the link of a public collection. The panel sorts it into what fits, what those mods
  need, and what can't be installed and why, and installs the rest in one go
  ([details](docs/worlds-and-files.md#mods-from-a-modrinth-collection)).
- **Several at once**: drop jar files anywhere on the **Mods** tab (**Plugins** on a Paper or Purpur server), or install one after another from the same search, and
  restart once.
- **Mod configs**: change a mod's settings in a form. Saving replaces only the values you changed, and the panel asks
  before it saves over a newer file ([details](docs/worlds-and-files.md#changing-a-mods-config-file)).
- **Imports**: a Modrinth `.mrpack`, a CurseForge export, or a zip of jars, previewed first, with every jar identified and
  checked against the server. Each can also start a new server.
- **Downloads**: files from 4 MB up are fetched by
  [Mister Download Manager](https://github.com/anefzaoui/misterdownloadmanager) (same author, open source), which the
  Docker image includes: several connections at once, and a dropped one goes on where it stopped. Smaller files, and
  everything if it isn't there, go through the panel's own downloader. Every download from a registry is verified against
  the strongest checksum the registry publishes ([how downloads work](docs/modpacks.md#how-downloads-work)).
- **Custom-mod overlay**: mods you add live in a shared, sha256-deduplicated library and are hard-linked into the server,
  so they survive pack updates. An update that turns out badly can be reverted from the library.
- **Version compatibility**: the **Mods → Versions** tab checks every installed mod against Modrinth and CurseForge and
  shows the highest Minecraft version they all support. A newer version is only offered once that check backs it.
- **Minecraft version changes**: the Overview shows what a server really runs and moves it to another version. It says
  first what that means for the world and the mods, and takes a backup. An older version than the world's can't be picked
  ([details](docs/servers.md#changing-the-minecraft-version)).
- **Cleanroom servers**: Forge mods for Minecraft 1.12.2 on current Java, from the wizard
  ([details](docs/servers.md#cleanroom-servers)).
- **Any loader build**: pin a Fabric, Quilt, Forge, NeoForge, or Cleanroom build in the wizard or change it later, or override the
  one a Forge or Fabric CurseForge pack declares. A backup comes first.
- **Pick-mods-first solver**: choose the mods you want, and the solver proposes the newest loader and Minecraft version
  that fit all of them.

**Safety**

- **Backups**: save-safe archives with a free-space check, retention per backup reason, and optional age and size limits,
  panel-wide (**Settings → Backup Retention**) or per server. Every new server gets a daily backup, scheduled ones are
  verified file by file, and a restore saves the current files first.
- **Panel snapshots**: the panel copies its own database every day and before a new version changes it, so an upgrade
  [can be undone](docs/backups.md#going-back-to-an-older-panel-version).
- **Updating the panel**: on Docker with the official image, an admin updates it with a button in **Settings**. The new
  version takes over only once it works, otherwise the old one comes back with its database as it was. Other installs get
  the command to copy ([details](docs/updates.md#updating-the-panel-itself)).
- **Crashes and failed starts**: **Monitoring → Crashes** opens the newest report with its likely cause and suspected
  mods, and keeps track of read and unread ones. A server that can't start says why and names the mod, instead of looking
  like a normal stop. One click shares a report on mclo.gs (after a confirmation, since it's public) and shows its
  insights: known problems with suggested fixes.
- **Updates**: one page for packs, mods, plugins, Minecraft versions, and server images. Tick several mods and press
  **Update Selected**: the servers take turns, and each running one restarts once. Each server has a policy for its
  pack and one for the mods and plugins you added. When a server's image has a Java from before a critical security fix,
  the panel says so and offers the update.
- **Automatic mod updates**: with **Auto-Update**, new builds go in after the daily check, with a backup first and one
  restart for all of them. If the server goes down, the old files go back, and on the next days the panel tries the mods
  one at a time to find the one at fault ([details](docs/updates.md#automatic-updates-for-mods-and-plugins)).
- **Accounts**: **admin / operator / viewer** roles, refined per server on the **Permissions** page (view, power,
  console, players, content, backups, files, settings, delete), down to hiding a server entirely. What someone can't change, they
  can still read, with the permission it takes. Plus optional
  **two-factor sign-in (TOTP)** with backup codes for any account ([guide](docs/two-factor-authentication.md)).
- **History**: every action is a structured event with who did it and captured log excerpts.

**Automation and integrations**

- **Schedules**: restart, stop, start, back up, or run a command every hour, day, week, or month, or on a cron expression
  of your own. For one server or, for restarts and backups, all of them, with the next runs shown.
- **Automations**: when a player joins or leaves, everyone has left, the server is ready, stops, or crashes, a backup
  fails, or the disk is nearly full, the panel says something in chat, runs a command, backs up, restarts, or tells
  Discord. One automation can be for one server, for several, or for every server, including ones added later, with a
  switch for each. With ready-made ones, a **Test** button, and limits
  ([details](docs/schedules.md#automations-when-something-happens)).
- **Sleeping servers**: with **Sleep When Empty**, an empty server stops after a while. The panel answers for it in the
  game's server list, and the first player who joins starts it. With the whitelist on, only names on it and operators can
  ([details](docs/servers.md#sleeping-servers)).
- **Discord**: webhook notifications with per-event toggles, plus an **Alerts** category for what quietly leaves a server
  broken. An optional **bot** lets the roles and people you pick start, stop, and restart a server from Discord. See the
  [integrations guide](docs/integrations.md).
- **Public API**: optional `/api/v1` with revocable, expiring keys: server status, players, backups, and Prometheus
  metrics for Grafana or Uptime Kuma. Keys only read, unless an admin lets one start, stop, and restart the servers picked
  for it. See [docs/public-api.md](docs/public-api.md).
- **Chatbot**: an optional chatbot per server, on a local or any OpenAI-compatible model, with tightly limited in-game
  powers ([docs](docs/chatbot.md)).

**Worlds, players, and sharing**

- **Live map**: one click installs BlueMap for the server's loader and shows it in a tab, behind the panel's sign-in.
  A [public link](docs/live-map.md#sharing-the-map-with-a-public-link), off by default, shows it to players who have no
  account.
- **Statistics**: playtime, deaths, kills, blocks mined, and distance, with player profiles and a scoreboard.
- **Analytics**: playtime, players online, sessions, and the busiest hours across every server you may see, as one page
  in the sidebar. When you delete a server you can keep its player statistics
  ([details](docs/servers.md#analytics-across-servers)).
- **Activity timeline**: chat, joins, leaves, deaths, and advancements, searchable per server. Chat stays on your machine.
- **Inventories**: look into any player's inventory, armor, and ender chest, compare snapshots taken on join and death,
  search items across players, and give or clear items.
- **Investigation**: advisory x-ray scoring from ore ratios against the server's median. It shows the evidence and never
  punishes.
- **Invites**: a paste-ready invite with the address and version, and a client `.mrpack` with the server already in the
  list. On a modpack server the invite names the pack to install instead.
- **Status page**: an optional public page per server with its status, its message in the server list, version, uptime, and player count.
- **Blueprints (`.mcserver.zip`)**: a portable recipe of a server: configuration without secrets, the pinned pack, custom
  mods with their hashes, chosen config files, and optionally a world. Clone is an export and an import in one step.
- **Storage & quotas**: use per server, the largest files, orphans, and trends. The panel enforces a disk quota per
  server, because Docker can't.

---

## Networking, ports & remote access

A fresh install is **localhost-only**: it answers only at `http://localhost:25564` on the machine
it runs on. This section covers how to reach it from elsewhere and exactly which ports to open.

### Ports at a glance

| What                     | Port(s)                                      | Protocol  | Open to the internet?                    |
| ------------------------ | -------------------------------------------- | --------- | ---------------------------------------- |
| **Admin panel (web UI)** | `PANEL_PORT`, default **25564**              | TCP       | Only behind TLS (reverse proxy), not raw |
| **Game server (Java)**   | from `PORT_GAME_START` (**25565**) upward    | TCP + UDP | **Yes**: this is how players connect     |
| **RCON**                 | game port **+ 1000** (from **26565**)        | TCP       | **No, never.** Panel-internal management |
| **Bedrock / Geyser**     | from `PORT_BEDROCK_START` (**19132**) upward | TCP + UDP | Only if you run Bedrock                  |
| **Live map (BlueMap)**   | auto-allocated                               | TCP       | **No**: served through the panel's proxy |

The panel itself sits at **25564**, one below the game runway, so game instances count cleanly
upward from 25565 with nothing interrupting the sequence. Game ports are then assigned **first-free**,
one game + RCON pair per server. Ten servers therefore occupy game `25565-25574` (TCP+UDP), RCON
`26565-26574` (TCP), and, where Bedrock is enabled, `19132+` (TCP+UDP). The 1000-port RCON offset is
deliberate: it keeps RCON in a separate block so you can open a contiguous **game** range without ever
exposing RCON.

A port counts as taken if another server in the panel uses it (or is moving onto it right now), any
Docker container on the host publishes it (even one the panel didn't create, running or stopped), or
the operating system reports it in use. When the panel itself runs in Docker, that last check only
sees the panel's own container, so a program running directly on the host, or a container using host
networking, can still hold a port the panel thinks is free. Docker finds that out when the server
starts. On the **first** start of a server whose port you left to the panel, the server moves to the
next free port, and its history says which port was busy. A port you chose yourself never changes on
its own, and neither does the port of a server that has already run: the start fails and says that the
port is in use.

If you change `PORT_GAME_START`, keep it low enough that the game ports and their RCON ports stay below 32768. Linux gives ports 32768 to 60999 to outgoing connections (`cat
/proc/sys/net/ipv4/ip_local_port_range` on the host shows the exact range), so a game port in there can
be busy at any start, for no reason you can see. The same goes for `PORT_BEDROCK_START`.

Docker publishes these ports on its default address, which is every interface unless your Docker
daemon says otherwise. If `/etc/docker/daemon.json` sets `"ip": "127.0.0.1"` (a common hardening step),
players can't connect: `docker port` shows the game port on `127.0.0.1` only. Set `GAME_BIND_HOST=0.0.0.0`
(or the one public address players should use) and rebuild each server (**Apply Changes**, or change and
save any setting that rebuilds it). The game and Bedrock ports and the extra ports you add under Advanced Docker Settings move; RCON and the live map stay on the daemon's default.

To move a server later, open its **Settings → Configuration** tab and use the **Game Port** card: type a port,
or press **Use Next Free Port**, then **Save Port**. RCON moves with it, to the port 1000 higher. The
change applies right away. A running server asks first, then restarts on the new port (the world is
saved first, and players reconnect on the new port). A stopped server simply gets its new port, used from its next start. If the
server has other setting changes still waiting for **Apply Changes**, apply those first: the port
change only rebuilds what already ran, so it can always put the server back. If the running server
can't start on the new port (something took it in the meantime), the panel starts it again on its
old port, the port is not changed, and the card and the server's history say why.

Admins may pick any port from 1024 up; other users pick from `PORT_GAME_START` upward. Either way the
port must leave room for RCON below 65535. RCON sits 1000 above the game port, so as long as the game
range you open to players is narrower than 1000 ports, RCON never lands inside it. The world and everything else in the data folder are untouched.

> **Why RCON must stay closed:** RCON is a plaintext remote-admin protocol guarded only by a password.
> The panel reaches it via `docker exec` _inside_ the container, so the host RCON port is never needed
> from outside. Leave `26565+` blocked at the firewall.

### Reach the panel from another machine

The panel binds to `127.0.0.1` out of the box. To listen on all interfaces, set in `.env`:

```env
PANEL_HOST=0.0.0.0
PANEL_PORT=25564
```

Restart the panel so it re-reads the environment. **Under PM2 you must pass `--update-env`**, or
PM2 keeps the old value:

```bash
pm2 restart <id> --update-env      # PM2 - --update-env is essential
# or restart however you launched it
```

Confirm the bind address actually changed:

```bash
ss -tlnp | grep 25564              # want 0.0.0.0:25564, not 127.0.0.1:25564
```

Then open the panel port in **both** the host firewall and, on a VPS, your provider's separate
cloud firewall (the one people forget):

```bash
sudo ufw allow 25564/tcp                                                            # ufw
# sudo firewall-cmd --add-port=25564/tcp --permanent && sudo firewall-cmd --reload  # firewalld
```

### Open game ports for players

Open a range sized to how many servers you plan to run. Game ports are **TCP and UDP**: UDP carries
the query protocol on the same port.

```bash
sudo ufw allow 25565:25584/tcp
sudo ufw allow 25565:25584/udp
sudo ufw allow 19132:19141/tcp     # Bedrock / Geyser - only if used, and it needs both
sudo ufw allow 19132:19141/udp
```

Do **not** add a rule for the RCON range (`26565+`).

### Do it safely (recommended)

Exposing the raw panel port on the internet means logins travel over **plain HTTP**. Prefer one of:

- **Reverse proxy with TLS**: keep `PANEL_HOST=127.0.0.1`, terminate HTTPS in front, and set
  `TRUST_PROXY=1` + `COOKIE_SECURE=auto`. Minimal [Caddy](https://caddyserver.com/):

  ```
  mc.example.com {
      reverse_proxy 127.0.0.1:25564
  }
  ```

  You then open only `80`/`443`, never `25564`. The panel needs a (sub)domain of its own: a path like
  `example.com/minecraft` doesn't work. NGINX, Traefik and Minecraft's own traffic:
  [docs/reverse-proxy.md](docs/reverse-proxy.md).

- **SSH tunnel**: no exposure, no firewall change, just for you:

  ```bash
  ssh -L 25564:127.0.0.1:25564 user@your-server     # then open http://localhost:25564 locally
  ```

---

## Configuration (`.env`, all optional)

| Variable                                                                                 | Default                    | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATA_DIR`                                                                               | `./data`                   | Root for **all** panel state (DB, server data, backups, library).                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `DATA_DIR_HOST`                                                                          | = `DATA_DIR`               | Only when the panel runs **in a container**: the absolute host path of the `DATA_DIR` mount, used to re-root bind mounts for the host daemon.                                                                                                                                                                                                                                                                                                                                                                                      |
| `MAP_PROXY_HOST`                                                                         | see note                   | Address the panel uses to reach sibling containers' host-published ports (currently just the live map). `127.0.0.1` bare metal; auto-switches to `host.docker.internal` when `DATA_DIR_HOST` is set (containerized panel, needs `extra_hosts`, see above). Override for rootless Docker/remote daemons.                                                                                                                                                                                                                            |
| `PANEL_HOST` / `PANEL_PORT`                                                              | `127.0.0.1` / `25564`      | Web UI bind address + port. Localhost-only by default; set `PANEL_HOST=0.0.0.0` for LAN access.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SESSION_SECRET`                                                                         | auto-generated             | Signs session cookies. Auto-created and persisted at `$DATA_DIR/.session-secret` if unset. At-rest encryption uses a **separate** auto-generated `$DATA_DIR/.secret-key`, so rotating this no longer invalidates stored secrets.                                                                                                                                                                                                                                                                                                   |
| `TRUST_PROXY` / `COOKIE_SECURE` / `COOKIE_SAMESITE`                                      | - / - / `lax`              | Set when behind a TLS-terminating reverse proxy. `TRUST_PROXY` (hop count, `loopback`, or IP/CIDR list) is required for `req.ip` to see the real client, which the rate limiters key on. A bare `true` is deprecated and treated as `1` with a boot warning, because it trusts a spoofable `X-Forwarded-For`. `COOKIE_SECURE` is `true`/`false`/`auto` (`auto` only works together with `TRUST_PROXY`; the panel warns at boot when it is set alone). `COOKIE_SAMESITE` is `lax`/`strict`/`none`; `none` requires `COOKIE_SECURE`. |
| `RATE_LIMIT_API_PER_MIN` / `RATE_LIMIT_AUTH_PER_15MIN` / `RATE_LIMIT_PUBLIC_API_PER_MIN` | `1200` / `100` / `120`     | Per-client-IP request ceilings: all of `/api`, login / 2FA / setup POSTs, and per-token requests to the public `/api/v1`. `0` disables that limiter. A volume backstop on top of the per-account login lockout.                                                                                                                                                                                                                                                                                                                    |
| `RATE_LIMIT_OUTSIDE_POWER_PER_MIN`                                                       | `10`                       | Start, stop, and restart requests per minute from outside the panel, for each API token and each Discord member. `0` disables that limiter.                                                                                                                                                                                                                                                                                                                                                                                        |
| `RATE_LIMIT_PUBLIC_MAP_PER_MIN`                                                          | `3000`                     | Requests per minute and client IP on live maps, map tiles included. Public links and the signed-in map count apart. `0` turns it off.                                                                                                                                                                                                                                                                                                                                                                                              |
| `MSM_EXIT_ON_FATAL`                                                                      | -                          | `1`/`true`/`yes` makes the post-boot runtime guard hard-exit on an uncaught exception/rejection instead of logging and staying up. Meant for supervised deployments (`systemd`, Docker `restart:`).                                                                                                                                                                                                                                                                                                                                |
| `DOCKER_HOST`                                                                            | auto-detected              | Docker endpoint override for rootless Docker, Podman, or a remote daemon (per-OS socket/pipe otherwise).                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PODMAN_HOST`                                                                            | auto-detected              | Podman socket override: a `unix://` URL or a bare socket path. Wins over the default socket probes when it points at an existing socket; `DOCKER_HOST` still takes precedence.                                                                                                                                                                                                                                                                                                                                                     |
| `CF_API_KEY`                                                                             | -                          | Optional [CurseForge API key](https://console.curseforge.com/) to seed on first run (also settable in the UI). Wrap in single quotes; CF keys often contain `$`.                                                                                                                                                                                                                                                                                                                                                                   |
| `MSM_SKIP_UPGRADE_SNAPSHOT`                                                              | -                          | `1` lets a new version start when the snapshot of the panel's database before an upgrade can't be saved. Remove it afterwards: without a snapshot there is no [going back](docs/backups.md#going-back-to-an-older-panel-version).                                                                                                                                                                                                                                                                                                  |
| `GITHUB_TOKEN`                                                                           | -                          | Optional GitHub token to raise the unauthenticated API quota for the GitHub Releases content source (ETag caching keeps usage minimal either way).                                                                                                                                                                                                                                                                                                                                                                                 |
| `MC_IMAGE_REPO`                                                                          | `itzg/minecraft-server`    | Docker image repo for servers; override for a private mirror / air-gapped registry.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `MDM_PATH`                                                                               | `vendor/mdm`               | The folder with Mister Download Manager's programs. The Docker image sets it; from source, `pnpm run mdm` fills the default one. `off` leaves every download to the panel's own downloader.                                                                                                                                                                                                                                                                                                                                        |
| `DEFAULT_HEAP_MB` / `DEFAULT_CONTAINER_MEMORY_MB` / `DEFAULT_DISK_QUOTA_GB`              | host-aware                 | Starting resource defaults for new servers. The memory pair adapts to the host's RAM when unset (heap ≈ 25% of RAM, container limit ≈ 1.5× that, and at least 1 GB above it); the disk quota defaults to a flat `25` GB.                                                                                                                                                                                                                                                                                                           |
| `MAX_CONFIG_FILES`                                                                       | `1500`                     | Most config files the Configs tab lists per server. The tab says when a large modpack goes past it; the Files tab always shows every file.                                                                                                                                                                                                                                                                                                                                                                                         |
| `PORT_GAME_START` / `PORT_RCON_OFFSET` / `PORT_BEDROCK_START`                            | `25565` / `1000` / `19132` | Port allocation scheme. On Linux, keep every range below 32768 (see [Ports at a glance](#ports-at-a-glance)).                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `GAME_BIND_HOST`                                                                         | Docker default             | IP address the player ports (Java game port and Bedrock port, both TCP+UDP, and extra ports from Advanced Docker Settings) are published on. Blank uses the Docker daemon default (0.0.0.0, or `"ip"` from `daemon.json`); set `0.0.0.0` when the daemon defaults to `127.0.0.1`. RCON and the live map never use it. Takes effect when a server is rebuilt.                                                                                                                                                                       |
| `LOG_LEVEL`                                                                              | `info`                     | Log verbosity: `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`. Structured JSON to stdout.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `LOG_PRETTY`                                                                             | auto (TTY in dev)          | `false` forces JSON output; ignored in production.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `SENTRY_DSN` (+ `SENTRY_ENVIRONMENT`, `SENTRY_TRACES_SAMPLE_RATE`)                       | -                          | Optional error-reporting seam. Inert unless a DSN is set; the wiring in `src/instrument.js` is a no-op stub for now.                                                                                                                                                                                                                                                                                                                                                                                                               |

> **Exposure:** the panel binds to localhost by default. Set `PANEL_HOST=0.0.0.0` for LAN access, and only
> put it on the internet behind a reverse proxy with TLS (set `TRUST_PROXY` + `COOKIE_SECURE`). Auth is
> mandatory from the first run.

---

## The `./data` directory: everything lives here

```
data/
  .session-secret        auto-generated cookie-signing secret (keep private; delete = rotate)
  .secret-key            auto-generated at-rest encryption key (keep with backups; delete = lose
                         stored API keys / RCON passwords / TOTP secrets)
  panel.db               SQLite database (node:sqlite, WAL)
  servers/<id>/          bind-mounted as /data into each container (world, mods, configs…)
  backups/<id>/          backup archives
  backups/_panel/        snapshots of panel.db: daily, before an upgrade, and by hand
  blueprints/            .mcserver.zip exports
  library/mods/          shared mod/plugin jars, deduplicated by sha256
  library/modpacks/      pack archives
  library/worlds/        world archives (the world library)
  library/icons/         instance icons + cached mod icons
  logs/<id>/events/      captured log excerpts linked from history events
  logs/<id>/inventories/ player inventory snapshots (join/death)
  tmp/                   in-flight downloads (wiped on boot)
```

**Copy `data/` to another machine → you migrated the whole panel.** Back it up like you'd back up a
world. Every file operation is contained to this root (path-guard enforced).

---

## How the important things work

### Two memory limits

- **Memory for Minecraft** (the Java heap, `MEMORY`): what the game itself may use.
- **Container limit** (Docker `HostConfig.Memory`): the hard cap; hitting it runs the server out of
  memory and stops it.

Keep the container limit 25-50% above the heap, and at least 1 GB above it, modpack or not. The
wizard sets it 50% and at least 1 GB above the heap; the Settings form says when it is tight. A large
modpack can need up to 2 GB beside the heap, which the 50% covers from a 4 GB heap on.

**"Memory used" settles at the heap size. That is not a leak.** The image hands `MEMORY` to Java
as both the starting and the maximum heap, and Java fills a heap it was given up front within the
first minute of world generation, whether or not Aikar's or MeowIce's flags are on (they only make
it instantaneous). Measured on a Paper 1.21.1 server with a 2 GB heap and a fresh world, sampled
for three minutes after "Done" (each figure moved by under 50 MB in that time):

| Setting                                                       | Memory used |
| ------------------------------------------------------------- | ----------- |
| Default (`MEMORY` only), with or without a flag preset        | ~2.6 GB     |
| Aikar's flags plus `-XX:-AlwaysPreTouch` in Extra JVM options | ~1.95 GB    |
| Aikar's flags plus `INIT_MEMORY=512M` ("Memory at the Start") | ~1.4 GB     |
| No preset, `INIT_MEMORY=512M`                                 | ~1.25 GB    |

Turning off pre-touch only delays the fill: Java still works through the whole heap over time and
never hands it back (a Forge 1.20.1 server with a 4 GB heap and no preset read 3.7 GB after a week
with nobody on). A smaller **Memory at the Start** (Resources card on Settings → Configuration) is the setting that changes what Java asks for, so that
is the lever if you want idle memory to follow real use; the trade-off is that Aikar's flags
recommend equal heaps for the steadiest tick times. Java also needs memory outside the heap: about
0.5 GB on vanilla, 0.8 GB on Fabric packs with 80 to 110 mods, 1.5-2 GB on a large modpack, which is what the headroom above is for.

The panel's meters mark where the heap sits on the container-limit scale and say so. The panel
subtracts disk cache like `docker stats` does; hypervisor dashboards often do not (Proxmox counts
the VM's cache as used, and since version 9 the VM's own overhead on the host too), so a VM's
summary page can read well above the panel for the same server.

### Java version selection

The image does **not** pick Java for you. The panel maps MC version → image tag
(`java8/16/17/21/25/latest`) with a per-server override in Advanced settings.

### GT New Horizons

GTNH is installed from its own release index rather than CurseForge, and the panel always pins an
exact pack version. Java is chosen per version from the index's own `maxJavaVersion`: GTNH 2.8.0 and
later run on **Java 25** via the pack's bundled lwjgl3ify patches, older releases on Java 21 or 17.
Budget **6 GB of heap and 20 GB of disk** to start; the wizard raises both for you. See the
[modpacks guide](docs/modpacks.md) for the full pack workflow.

### Disk quotas are panel-enforced

Docker can't cap bind-mount disk usage, so a background size-indexer walks `./data`, caches sizes in
SQLite, and blocks disk-growing operations (mod installs, world installs, file uploads) for servers
over quota. Backups live outside a server's folder and don't count. Optional strict mode (**Stop the
Server When Over Quota** on the Resources card) gracefully stops a server more than 10% past its quota.

### Secrets at rest

API keys, RCON passwords, TOTP secrets, the Discord webhook URL, and the Discord bot token are
encrypted with AES-256-GCM using a **dedicated** random key at `$DATA_DIR/.secret-key` (auto-generated on first run, mode
`0600`). It's independent of `SESSION_SECRET`, so rotating the cookie secret no longer invalidates
stored credentials. Values written before this key existed used a `SESSION_SECRET`-derived key,
kept as a decrypt-only fallback and re-encrypted under the dedicated key automatically on boot.
**Back up `.secret-key` with your data.** Losing it means re-entering every stored credential.
Blueprints never contain secrets. The panel refuses to set footgun env vars (`REMOVE_OLD_MODS`,
`LOAD_ENV_FROM_*`).

### Password recovery

There is no self-service password reset (the panel has no email/SMTP dependency by design). If you're
locked out, stop the panel and reset the admin password with the maintenance script:

```bash
node scripts/reset-password.js <username>
```

---

## Security

- **Localhost-only by default**: binds `127.0.0.1` out of the box; LAN/internet exposure is an explicit opt-in.
- Session auth (SQLite-backed), async bcrypt password hashes, first-run admin setup. On an exposed
  (non-loopback) bind, first-run `/setup` is additionally gated by a 6-digit PIN printed to the
  server console.
- **Rate limiting**: a per-account login lockout (per-IP and account-global), plus per-client-IP
  `express-rate-limit` on all of `/api` (`RATE_LIMIT_API_PER_MIN`, default 1200) and on login /
  2FA / setup POSTs (`RATE_LIMIT_AUTH_PER_15MIN`, default 100). Behind a proxy, set `TRUST_PROXY`.
- **Two-factor authentication (TOTP)**: opt-in per account (any role), with one-time backup codes and an
  admin reset path; the login rate-limit is shared across the password and code steps so a correct
  password can't reset the counter before code-guessing.
- Roles: **admin / operator / viewer**, enforced on every mutating request, including side-effecting
  GETs (event export, world download, `.mrpack`). Per-server permissions refine the role for one
  server (see the [Users & roles guide](docs/users-and-roles.md)); a server a user may not view answers
  "not found" on every page, API call, and socket, and a structural test fails the build if a
  server-scoped route ships without a permission gate.
- `SameSite=Lax` cookies by default (`COOKIE_SAMESITE` to change) + Origin checks on all
  state-changing requests; with `COOKIE_SAMESITE=none`, writes with no `Origin`/`Referer` are also
  rejected. WebSocket upgrades check `Origin` and authenticate the session cookie. Per-request CSP
  nonces (no `unsafe-inline` in `script-src`), `X-Frame-Options`, `nosniff` on every response.
- Secrets encrypted at rest (AES-256-GCM, dedicated key; see the `SESSION_SECRET` row above), never readable through the file
  manager. Blueprints strip secrets on export. Uploaded images are verified by magic bytes, not the
  declared content type.
- Every file path is validated against escape from `./data` (including symlinks that resolve outside it);
  archive extraction is zip-slip-guarded, size-capped, and decompression-bomb-ceilinged, and backup
  zipping runs in a `worker_threads` worker. Server-side downloads (mods, icons) are SSRF-guarded
  against private/internal addresses, those of Mister Download Manager included: its only way out is a
  proxy inside the panel that checks every address. The BlueMap proxy never forwards your session cookie to the map
  container.
- **Health & monitoring endpoints**: `GET /healthz` (unauthenticated liveness; checks the DB,
  returns `503` on failure, deliberately no version) and `GET /api/status/summary` (authenticated:
  current problems, recent alerts, disk free) for operators and external monitors.

## Architecture

```
src/
  config/      env config + the FIELD CATALOG (every itzg var with friendly help text)
  db/          node:sqlite wrapper + versioned migrations
  storage/     data-root bootstrap, path guard, size indexer + quotas
  events/      recordEvent() - the single history entry point
  docker/      dockerode: connect, containers, logs, stats, images, event watcher
  services/    domain logic (servers, ports, library, mods, packs, backups, players, …)
  analytics/   player-event ingestion, log classifier, global analytics, stats + scoreboard
  integrations/ Discord webhooks + bot, invites, mclo.gs, public status pages
  updates/     update checker + safe-upgrade orchestrator (rollback)
  crashes/     crash watcher + parser
  automations/ when something happens on a server, do something
  blueprints/  export / import / clone + starter blueprints
  ws/          live console (brokered) + stats WebSockets
  web/         express app, routes (pages + /api), view models, middleware
  logger.js    per-module Pino factory; instrument.js is the (dormant) Sentry seam
  utils/       shared helpers (httpError, ansi, logSanitize, safeExtract, cropMath, …)
views/         handlebars layouts / partials / pages (server-rendered)
public/        built CSS, icon system, shared js/lib/* UI components; dist/js is the
               esbuild bundle (served when present, raw source otherwise)
```

The layering rule: **routes (HTTP) → services (domain logic) → docker/db/storage (infrastructure).**
The field catalog in `src/config/` is the single source of truth for server settings. See
[`docs/architecture.md`](docs/architecture.md) and [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Scripts

| command               | what it does                                                                         |
| --------------------- | ------------------------------------------------------------------------------------ |
| `pnpm run dev`        | app with auto-restart + Tailwind watch                                               |
| `pnpm start`          | production start                                                                     |
| `pnpm run build`      | minified CSS + esbuild client-JS bundle (only the CSS runs automatically on install) |
| `pnpm run lint`       | ESLint over `src/`, `scripts/`, `public/js/`, `test/`                                |
| `pnpm run format`     | Prettier over the tree                                                               |
| `pnpm run typecheck`  | `tsc --checkJs` over the type-clean core                                             |
| `pnpm test`           | unit tests (`node:test`); runs on a clean clone                                      |
| `pnpm run test:watch` | unit tests, re-run on every save                                                     |
| `pnpm run test:smoke` | live QA sweep against a running panel (needs Docker)                                 |

## Status & areas that need work

What's being worked on and what's been asked for is in [`ROADMAP.md`](ROADMAP.md). This is an early public release. The core lifecycle is solid, but several features are
deliberately "good enough for now": honest contribution targets rather than finished work. If you
want to help, start here.

- **Custom RTP (random teleport)**: the panel's own random-teleport picks a point in a ring around
  the player and lands them on the highest solid block via `spreadplayers`. It retries a few times to
  dodge ocean/void, but there's **no real safety scan**; you can still land on tree canopy, a cave
  roof, or an exposed cliff. It's **online-only**, runs **one search at a time per server** (a
  `/locate`/`spreadplayers` sweep briefly stalls the server's main thread), seeds distance from the
  player's **last-saved** position (can be stale), and its point distribution clusters toward the
  centre rather than being area-uniform.

- **Structure finding**: nearest-structure teleport uses a bundled vanilla list plus a best-effort
  scan of the server's structure tags for modded content. Each structure's home dimension is a static
  lookup that **defaults to the Overworld**, so a modded structure that only generates elsewhere can
  fail to locate. "Surprise me" just searches from a random ring point, not a genuinely random
  structure. Online-only, same main-thread stall.

- **Biome finding**: modded biomes are only discovered on **Forge/NeoForge** (via their registry-tag
  commands). On Fabric/Quilt/Paper the picker falls back to the bundled **vanilla** biome list, so
  modded biomes won't appear, and cross-dimension biome mapping is partly heuristic.

- **Giving / taking items**: give and clear go over RCON and are **online-only**. `give` hands over a
  **plain stack, with no enchantments, custom NBT/components, names, or contents** (you can't give an
  enchanted or renamed item from the UI yet). Per-slot god-mode editing _can_ preserve component data
  offline (direct `.dat` rewrite), but a **live count change resets custom components**, and offline
  edits are refused while the player is online.

- **Item listing**: the JEI-style registry is built offline from each server's own jar lang files, so
  it works for any loader/pack, but it's **`en_us` only**, covers only `item.*`/`block.*` names, and so
  **misses datapack-added items, entities, and anything without a lang entry**. It's names + ids only,
  with **no icons/textures, NBT variants, or recipes** (not a full JEI). Listing and giving aren't fully
  wired together: you can find an item but only give its plain form.

- **Live map (BlueMap)**: one-click install works, but it only takes effect on the **next restart**,
  only manages `accept-download: true` (no in-panel render/marker/storage config), supports a **fixed
  set of server types**, and the map's web server is bound on all host interfaces. Reach it **only**
  through the panel's authenticated proxy and **don't open that port in your firewall** (binding it
  loopback-only is on the list).

- **General**: much of the god-mode surface is **online/RCON-first** with thinner offline paths;
  several version-specific assumptions (1.20.5 item components, 1.21.5 `equipment` layout) are
  confirmed only against a handful of versions and may drift; and there's no automated end-to-end
  coverage of these live-server flows yet beyond the manual `pnpm run test:smoke` sweep.

## Contributing

Issues and PRs welcome. Please read [`CONTRIBUTING.md`](CONTRIBUTING.md) first: it covers the layer
rule, the two non-obvious conventions (path-guarded `./data` access and lazy-requires for cycle
breaking), and how to run the QA sweep.

Stuck rather than contributing? [`SUPPORT.md`](SUPPORT.md) says where to ask and what to expect.
Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
Found a security problem? [`SECURITY.md`](SECURITY.md) has a private reporting link, so please don't
open a public issue for that one.

MSM is free and stays free: every feature lives in the MIT build, and nothing moves behind a payment.
If it saves you time and you want to chip in towards the domain, the machines it's tested on, and the
hours behind releases, there's a Sponsor button at the top of this page. It's optional, and it buys
no priority over anyone else's bug.

## License

[MIT](LICENSE). Not affiliated with Mojang, Microsoft, or itzg; it builds on the open-source
`itzg/docker-minecraft-server` image (used unmodified).

The server icon sprites in `public/icons/servers/` are Minecraft game assets
(© Mojang AB, sourced from [minecraft.wiki](https://minecraft.wiki)) and are **not** covered by the
MIT license; they are used here as visual identification for Minecraft servers.
