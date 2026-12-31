# Architecture

[← Back to docs index](README.md)

Minecraft Server Manager is a single-process, server-rendered Node.js application. It manages
Minecraft servers that run as Docker containers using the
[itzg/docker-minecraft-server](https://github.com/itzg/docker-minecraft-server) image, talking to the
Docker daemon over its API (never by shelling out to the `docker` CLI).

## Runtime shape

- **Express + Handlebars** render pages server-side. There is no SPA; the browser JS in `public/js/`
  is hand-written progressive enhancement. An esbuild step (`pnpm run build:js`) bundles and
  minifies it into `public/dist/js/`; the app serves that bundle when it's present and the raw
  source otherwise, so a dev run without a build still works.
- **`node:sqlite`** (built into Node; the panel requires Node ≥ 24) is the database: synchronous,
  zero native modules, WAL mode. A small versioned-migration runner applies `src/db/migrations/*` on
  boot. Prepared statements are cached in `src/db/index.js` keyed on the SQL text (up to 500, least
  recently used dropped first), so a query passes a list as one JSON parameter,
  `IN (SELECT value FROM json_each(?))`, never as `IN (?, ?, …)`.
- **`ws`** carries the live console and stats streams. Both are **brokered**: one upstream
  `docker logs --follow` (or `docker stats`) per server, demuxed once and fanned out to every
  connected tab, rather than one upstream per viewer. The console broker sends what
  arrives within a few milliseconds as one message, keeps a small replay buffer for late-joining
  tabs, and drops a subscriber whose socket falls too far behind rather than
  stalling the shared stream: at once above 16 MB waiting to be sent, or after 5 seconds above 4 MB,
  checked after every chunk and once a second. The page reconnects by itself, is told why
  (`fell-behind`), and gets the replay buffer again. A stats socket that is behind only skips samples.
- **`compression`** gzips text responses (HTML, JS, CSS, JSON) ahead of the static handlers. Images
  and archives are skipped by its type filter, and the maps (`/map-view/`, `/live-map/`) are left out because they stream
  BlueMap's own responses through unchanged.
- **dockerode** is the only way the app talks to Docker. The endpoint is auto-detected per platform
  (Windows named pipe vs. unix socket).
- **All persistent state lives under one directory** (`$DATA_DIR`, default `./data`). Copying that
  directory migrates the entire panel.

## Layering

Dependencies flow in one direction:

```
                 ┌─────────────────────────────┐
   HTTP  ───────▶│  web/routes/*  (+ middleware)│   parse & validate input, shape responses
                 └──────────────┬──────────────┘
                                │
                 ┌──────────────▼──────────────┐
                 │         services/*          │   domain logic (the actual features)
                 └───┬─────────┬─────────┬─────┘
                     │         │         │
        ┌────────────▼──┐ ┌────▼────┐ ┌──▼──────────┐
        │   docker/*    │ │  db/*   │ │  storage/*  │   infrastructure
        └───────────────┘ └─────────┘ └─────────────┘
```

- **`web/routes/`**: one router per domain (`players`, `worlds`, `crashes`, `blueprints`, `files`, …).
  `web/app.js` mounts the top-level ones (`api.js`, the session JSON API that also holds the core
  server routes and mounts the per-server domain routers; `index.js`, the pages; `auth`, `account`,
  `tasks`, …). Routers validate with zod, call a service, and return JSON
  or render a view. Business logic does not belong here. Two routers are mounted in the **public
  zone**, before `requireAuth`: `routes/status.js` (opt-in per-server HTML status pages) and
  `routes/apiV1.js` (`/api/v1`, a JSON API authenticated by an admin-minted Bearer token
  from `services/apiTokens.js`, off unless enabled in Settings; see `docs/public-api.md`). It
  serves server status, per-server players and backup history, and a Prometheus `/metrics` scrape
  target, all from the in-memory live cache and the database (never a Docker call per request).
  Its only writes are start, stop, and restart, for keys an admin gave that permission on picked
  servers. They go through `services/outsidePower.js`, the one place with the rules for power
  actions from outside the panel, which the Discord bot (`integrations/discordBot.js`, over
  `discordGateway.js` and `discordApi.js`) uses as well.
  Successful responses are cacheable for five seconds (`Cache-Control: private, max-age=5`).
- **`services/`**: the heart of the app. Each service owns one domain and may depend on
  infrastructure and on other services.
- **`docker/`**: dockerode wrappers: `connect` (endpoint detection + daemon health), `containers`
  (create/start/stop/recreate with bind mounts, memory/CPU limits, and labels), `logs`, `stats`,
  `images`, `networks` (host network discovery), `hostPath` (re-roots bind paths under
  `DATA_DIR_HOST`), and a `watcher` that turns Docker events into history + crash detection.
- **`db/`**: the SQLite wrapper and migration runner.
- **`storage/`**: the `./data` bootstrap, the **path guard** (`safeJoin`, the file-safety
  backbone), and the background size-indexer + quota enforcement.

Cross-cutting:

- **`config/`**: environment config plus the **field catalog**: the single source of truth for
  server settings. Every itzg environment variable is catalogued (label, help, type, unit, default,
  validation, section, danger flags). The wizard, settings forms, and zod validation are all derived
  from it, so exposing a new setting is a data change, not new UI plumbing.
- **`events/`**: `recordEvent()` is the one entry point for the history log; lifecycle events also
  capture container-log excerpts to `data/logs/<id>/events/`.
- **`ws/`**: authenticated console + stats WebSockets (session cookie verified on upgrade, `Origin`
  checked to block cross-site hijacking), brokered per server (see "Runtime shape").
- **`logger.js` + `instrument.js`**: `require('./logger')(label)` returns a per-module
  [Pino](https://getpino.io) logger; level from `LOG_LEVEL`, `makeFailureThrottle()` keeps a
  persistently-failing background loop to one log line plus a "recovered" line.
  `src/utils/logSanitize.js` redacts credential-shaped keys and webhook tokens from the structured
  metadata; `src/config/logLevel.js` is the shared level allowlist (kept separate to avoid a
  require cycle with `config`). `src/instrument.js` is a dormant Sentry seam, loaded first in
  `src/server.js`. `src/web/middleware/requestLog.js` writes one access-log line per request
  (skipping `/healthz` and static assets). ESLint enforces `no-console` under `src/**`, with
  `preflight.js`, `instrument.js`, and `config/index.js` exempt (they run before the logger exists).
- **Rate limiting**: `src/web/middleware/rateLimit.js` puts `express-rate-limit` in front of `/api`
  (`RATE_LIMIT_API_PER_MIN`, default 1200) and the login / 2FA / setup POSTs
  (`RATE_LIMIT_AUTH_PER_15MIN`, default 100); `0` disables a limiter. It keys on `req.ip`, so
  `TRUST_PROXY` matters behind a proxy. `/api/v1` has its own limiters: a per-client-IP cap
  (five times the per-token budget) that runs before the token is verified, then a per-token
  budget (`RATE_LIMIT_PUBLIC_API_PER_MIN`, default 120) keyed on the verified token's id. Start, stop
  and restart asked for from outside (an API key or the Discord bot) have a lower one per actor
  (`RATE_LIMIT_OUTSIDE_POWER_PER_MIN`, default 10) in `src/services/outsidePower.js`. A
  separate per-account soft counter in
  `src/web/middleware/auth.js` handles the login lockout (per-IP and account-global, decaying).
- **Authorization**: two layers. The global role (`requireAuth` → `requireRole` / `requireWrite` in
  `src/web/middleware/auth.js`) gates panel-wide actions and is the default on every server. Per-server
  permissions (`src/services/permissions.js`, nine capabilities stored as a JSON list per
  `(user, server)` in `user_server_permissions`) refine that default for one server; every
  `/api/servers/:id` route, sub-router mount, page, WebSocket, and fleet-wide listing goes through
  `src/web/middleware/serverAccess.js` (`serverScope`, mounted on the `/servers/:id` prefix of both
  the API and the page router, hides a server without `view` as a 404; `requireCap(cap)` names the
  capability a route needs). Writes that name their server in the body (schedules, world extract and
  install, blueprint export) are opened for viewers by `requireWrite` only for that server, and each
  such route checks the capability itself. `test/permissions-routes.test.js` walks the live router
  stacks and fails if a server-scoped write route, mount, or page has no gate.

## Key domain behaviors

- **Modpacks are always pinned.** The image auto-upgrades unpinned packs on every restart, so the
  panel resolves "latest" to a concrete version id at install time and pins it. Upgrades are an
  explicit orchestrated flow (`updates/`): preview → pre-update backup → graceful stop → re-pin →
  rebuild → health-monitor → one-click rollback.
- **Downloads** go through `services/downloader.js`: one request finds the size (disk and quota checks happen there),
  then a file of 4 MB or more goes to Mister Download Manager (`services/mdm.js`, one short-lived process per file,
  in a folder of its own), anything else to the panel's own downloader, which resumes with `Range` and `If-Range`.
  `utils/guardProxy.js` is the only way out Mister Download Manager gets: a loopback proxy with a password per
  download that resolves, checks and pins every address the way `utils/urlGuard.js` does. The pinned version and its
  checksums are in `scripts/fetch-mdm.js`; the Docker image carries it in `/opt/mdm` with the glibc files it needs.
- **The custom-mod overlay** is panel-managed: user-added mods land in the deduplicated library and
  are hard-linked into the server so they survive pack updates. Disabling is class-aware. Because
  the library keeps every build it has downloaded, an update records the build it replaced
  (`server_content.previous_*`) and can be reverted from local files alone. Disabling a pack mod
  writes the pack's exclusion env var instead; `packs.applyPack` carries that and the rest of the
  pack tuning (`PACK_TUNING_KEYS`) across a version change of the same pack, and drops it when the
  pack changes.
- **A Minecraft version upgrade has to be earned.** `services/compat.js` scans a server's mods
  (resolved from panel-installed rows, then the CurseForge pack manifest, then by content hash
  against Modrinth/CurseForge) and builds a (loader, Minecraft version) support matrix per project
  out of CurseForge's `latestFilesIndexes` (200 projects per request) and Modrinth's per-project
  version list (one request per project, which is what keeps loader and version paired). The update
  checker offers only the newest version EVERY mod supports, and offers nothing at all when the
  answer cannot be established: no scan, a scan for a different version or loader, one that never
  finished, or a jar neither registry recognises. Scans are manual only, and their progress and
  partial results live in `version_compat` (not in the in-memory `services/tasks.js`), so a refresh
  or a panel restart resumes instead of hanging on a spinner; `reconcileScans()` marks scans
  orphaned by a shutdown on the next boot.
- **The mod loader version is a pin, like everything else.** `services/loaderPin.js` reads the
  installed build from the image's own install manifest (`.forge-manifest.json` and friends) and
  writes the pin: the loader's itzg variable on a plain server (`FORGE_VERSION`, …), or
  `CF_MOD_LOADER_VERSION` on a Forge or Fabric CurseForge pack, which overrides the version the
  pack declares. The image's CurseForge installer ignores that override for NeoForge, and Modrinth
  and FTB packs have none, so their loader follows the pack. `packs.applyPack` strips every `CF_`
  variable on a pack update or rollback, which drops an override with the rest. A typed build is
  checked against the registry's full list first (`services/loaderVersions.js`; Forge's comes from
  its maven metadata, which skips numbers; a miss is rechecked once against the registry itself),
  then the change is backup → pin (over the env as it is after the backup) → rebuild.
- **Moving a server to another Minecraft version or build** is `services/versionUpgrade.js`, the flow
  behind the Updates page's version and loader build rows. `assertUpgradable` refuses a version the
  mods can't follow (the refusal carries the blocking mods) and a change that changes nothing, before
  a task starts; `applyUpgrade` is backup → write (over the env as it is after the backup) → rebuild.
  The route only parses the request and shapes the answer.
- **A build pin belongs to one Minecraft version.** `services/versionPins.js` drops a numeric
  `FORGE_VERSION`, `NEOFORGE_VERSION`, `PAPER_BUILD` or `PURPUR_BUILD` when `mc_version` changes, and
  everything that changes it goes through there: `servers.updateServer` (the server API, the Updates
  page, the loader picker), `packs.applyPack` and a blueprint imported with another version. A build
  that differs from the stored one was sent for the new version and stays; a caller that knows an
  unchanged one was chosen on purpose names it in `keepPins`. What was cleared is in the history event.
- **Ports** are allocated from a base scheme (game from `PORT_GAME_START` upward, RCON = game +
  `PORT_RCON_OFFSET`, Bedrock from `PORT_BEDROCK_START`), probed for availability, and reserved in
  the DB. `containers.portBindings` publishes the game and Bedrock ports and the admin's extra ports on `GAME_BIND_HOST` when it is set and leaves RCON and BlueMap's port on the daemon's default address. The Bedrock port
  is published on TCP and UDP under the same number inside and outside the container, because Geyser
  tells players its own port. `servers.assembleEnv` passes that number to Geyser as system properties
  (`utils/bedrockPort.js`), so its config file is never edited. A free-port check names the protocols
  the port will be published on, and probes each one. "Taken" is the union of every server's claims (live ports, plus a pending pair below),
  every host port any Docker container publishes (`containers.publishedHostPorts`: running
  containers' live bindings plus each stopped container's configured ones, because an OS bind probe
  from inside the panel's own container sees only that container's network namespace), and the OS
  probe. The Docker part is cached for 3 s and bounded: a list that doesn't answer in 2.5 s drops
  only the Docker part, and a slow inspect costs only that container's ports. Server creates and
  `servers.changeGamePort` / `changeBedrockPort` pick ports through one serialization chain that covers only the pick
  and its claim (the row write for a create, the in-memory reservation for a port change);
  BlueMap's port picker and the extra-port overrides are not in it and do
  not consult Docker.
  Docker binds the ports only when the container starts, so a checked port can still be busy then
  (an outgoing connection on it: Linux hands those 32768-60999; or a host program the panel's
  container can't see). `servers.startOnFreePorts` reads that from Docker's own error
  (`ports.clashingPort`), which is about the right machine wherever the panel runs, so the panel
  never reads `ip_local_port_range`: its container's copy may differ from the host's. It moves a
  server to the next free ports only on the first start and only if the panel picked them
  (`pickedPorts`, in memory: after a panel restart they count as chosen).
  A port change on an existing server (`servers.changeGamePort`, under the
  server's op lock) is applied at once, because Docker fixes port bindings at container creation:
  the new pair (RCON always game + `PORT_RCON_OFFSET`) is checked and reserved in memory
  (`ports.reserve`, both the old and the new pair, honored by every other pick) under the port
  lock. It is refused (409 `PENDING_CHANGES`) while other settings wait for a rebuild, so it only
  ever rebuilds a container that already ran, on a new port; and a running server is only changed
  when the request says `restart: true` (otherwise 409 `NEEDS_CONFIRM`). The image is pulled and a
  custom container name checked before anything is touched. A running server is stopped; then the
  new pair is written with `pending_recreate = 1` (so a panel crash from there leaves an honest
  "rebuild pending"), the container removed, rebuilt on the new pair and started. If any step
  after the stop fails, `putBackOnOldPort` writes the old pair back, rebuilds (and restarts, if it
  was running) on it and records which step failed; history and alerts say if even that failed,
  which leaves the server stopped until someone starts it. The `settings` capability is enough,
  running server included. Non-admins may only pick from `PORT_GAME_START` up.
  (The `port_*_pending` columns from migration 029 belong to an earlier, unreleased design and are
  unused; 031 clears them.) A lock collision answers 409 with `code: 'BUSY'`, which the retrying
  callers below check rather than the wording. A crash auto-restart
  (`watcher.restartAfterCrash`) and a scheduled backup or start (`scheduler.runTaskWithRetry`)
  that find the server busy with another action try again every 20 s / 60 s for up to 30 minutes,
  and a pack update or rollback retries its locked steps the same way (`opLock.retryWhileBusy`);
  a crash restart or a waiting scheduled start gives up once someone has stopped, killed or
  started the server since (`events.lifecycleActionSince`), and the crash restart also when
  auto-restart is off or the server is gone. `servers.stay_off` keeps that someone turned a server
  off, from before the stop until the next start: at boot, only a crashed server without it is
  started again (`servers.wantsCrashRestart`), because a Force Stop has the exit code of a crash.
  Scheduled restarts, stops, and commands are not
  retried, and a schedule whose last run is still waiting skips its next firing.
- **Automations** (`src/automations/`): `catalog.js` lists the events and actions, `index.js` stores them and checks who
  may, `engine.js` notices and acts. It adds no work to Docker: joins and leaves come from the log reader, failed
  backups from `services/backups.js`, and the rest from the history and the cached status. Every run checks the owner's
  permissions and the limits again. What an automation is lives in `automations`, how it stands on a server in
  `automation_servers`: the switch, whom it acts for, the limits, the last run. One with scope `all` is an
  admin's, and gets its row for a new server from the next look (`coverNewServers()`), switched as the automation itself
  is. Backups they start run two at a time.
- **Disk quotas** are enforced by the panel because Docker can't cap bind-mount usage: the indexer
  caches per-directory sizes and disk-growing operations are gated on them.
- **Secrets** (RCON passwords, API keys, TOTP secrets, the Discord webhook URL, the
  Discord bot token) are encrypted at
  rest with AES-256-GCM using a dedicated random key at `$DATA_DIR/.secret-key` (mode `0600`,
  auto-generated). It's independent of `SESSION_SECRET`; a `SESSION_SECRET`-derived key is kept as a
  decrypt-only fallback for values written before the dedicated key existed, and
  `src/services/secretsMigration.js` re-encrypts those under the dedicated key once on boot.
  A `.secret-key` that exists but doesn't parse is a hard boot error (it is never silently
  regenerated over the top). Blueprints strip all secrets on export.
- **`server.properties` is read and changed the way Java does it.** `src/utils/javaProperties.js`
  follows `java.util.Properties` (`key = value`, `key: value`, escapes, continued lines, the last of
  two equal keys wins) and changes one value without touching another byte.
  `src/storage/serverProperties.js` reads and writes the file: UTF-8, or Latin-1 when it isn't valid
  UTF-8, as the game does. Never match its lines with a regular expression of your own.
  Only a missing file counts as empty: any other read error stops the write (`utils/orNone.js`).
  A page that only shows a value uses `readForDisplay()` / `shownLevelName()`, which never throw.
- **`server.properties` is panel-owned but env-shadowed.** The itzg image re-asserts every
  env-backed property on each start (`OVERRIDE_SERVER_PROPERTIES` defaults true), so a value the
  panel edits directly (World Controls PvP/difficulty, the whitelist toggle, the Files editor)
  would be silently reverted on the next start unless the matching env var is removed and the
  container rebuilt. Every direct property write goes through `writeServerProperties()` (whole
  file) or `setServerProperty()` (one key) in `src/services/servers.js`, which atomically rewrite
  the file, un-set the env var behind each changed key (via the `prop:` attribute on catalog
  fields, checked in tests against the image's own property definitions), and flag
  `pending_recreate`. Difficulty is written to the file as well as sent over RCON, because a
  dedicated server re-applies the `difficulty` property on every boot. Minecraft itself re-saves
  server.properties from its boot-time values on `whitelist on/off`, which would undo edits made
  while the server runs, so the running whitelist toggle snapshots the file first and writes it back
  with only `white-list` changed. The env
  vars stay fully configurable at creation (the wizard renders them and they apply once); they only
  un-pin the first time the panel edits the underlying property. MOTD is the same contract: a direct
  `motd` file edit un-sets it, so the last write wins.

## Data & wire formats

- **`data/panel.db`**: the SQLite database. Snapshotted via `VACUUM INTO` to `data/backups/_panel/`
  daily, before an upgrade and by hand (`src/storage/panelSnapshots.js`, newest 14, 5 and 10 kept);
  `PRAGMA integrity_check` runs on boot. `src/storage/panelFiles.js` keeps the database, the keys
  and the snapshots out of the file manager and every route.
- **`data/.session-secret`**: the auto-generated cookie-signing secret, created on first run if
  `SESSION_SECRET` is unset. Deleting it rotates the secret (which invalidates sessions).
- **`data/.secret-key`**: the dedicated 32-byte at-rest encryption key (mode `0600`), auto-created
  on first run. Independent of `SESSION_SECRET`; deleting it makes every stored credential
  undecryptable, so it belongs with your backups.
- **Blueprints (`.mcserver.zip`)**: a zip with a `manifest.json` describing config, resources, the
  pinned pack reference, the overlay manifest (source URLs + sha256), chosen config files, and
  optionally a world. Import re-downloads and hash-verifies each mod and assigns fresh ports.
- **Docker containers** created by the panel are named and labelled so the watcher can find them;
  the panel owns their full lifecycle.

## Boot sequence

1. `require('./instrument')` (the Sentry seam) before anything else, then `require('./preflight')`
   to fail clearly on an unsupported Node version.
2. Load config; ensure/generate `.session-secret` **and** `.secret-key`.
3. `ensureDataRoot()`: create the `./data` layout, wipe `tmp/`, and settle restores that were cut
   off (`src/storage/restoreSwap.js`). A restore extracts into `servers/.restore-incoming-*`, marks
   that folder complete, then swaps it in with two renames on one filesystem, parking the old folder
   as `servers/.restore-displaced-*`. Boot deletes a parked folder only when the server's folder
   carries that restore's marker. It puts the parked folder back when the server's folder is missing
   or empty, and otherwise keeps both (`servers/.restore-kept-*`). What it did goes into the
   server's history after the migrations.
4. Snapshot an existing database that has migrations waiting (no snapshot, no upgrade: the boot
   stops there), run DB migrations, then `PRAGMA integrity_check` (logs loudly, points at `data/backups/_panel`
   on failure).
5. Re-encrypt any legacy `SESSION_SECRET`-keyed secrets under `.secret-key` (`secretsMigration`).
6. Import API keys from the environment once (`apiKeys.importFromEnvOnce()`), pin any server still
   carrying an unpinned modpack selector (`packPins.pinUnpinnedServers()`), mark version
   compatibility scans left running by a previous process as interrupted
   (`compat.reconcileScans()`), then seed starter blueprints (guarded).
7. Start the HTTP + WS server. On an exposed bind, print the first-run `/setup` PIN.
8. Install the post-boot runtime guard (catches uncaught faults; `MSM_EXIT_ON_FATAL=1` makes it
   hard-exit for supervised deployments).
9. Start background services: WS broker, storage indexer, crash + inventory watchers, scheduler,
   Discord event bridge, the Discord bot (when turned on), automations, chatbot outreach watcher, and the **daily maintenance timer** (prune old
   server events and closed play sessions per the configurable retention settings, thin old stat
   snapshots, prune chatbot transcripts, event history (365 days) and API cache rows, then snapshot
   `panel.db`).
10. Initialize Docker **in the background**. The UI is fully usable while the daemon is down;
    Docker features light up when it becomes reachable. Once connected, `refreshStatuses({ boot })`
    reconciles cached statuses, emits a one-time `offline-after-restart` event for a server that was
    up before the panel restarted and won't be brought back, and the boot loop starts
    `auto_start` servers plus recovers `auto_restart` servers found crashed during the outage
    (respecting crash-loop backoff).

> The instrument-before-preflight order is a deliberate trade-off: it lets a future Sentry wiring
> patch the runtime first, at the cost of a slightly less friendly message on a truly ancient Node.

## Build pipeline

`pnpm run build` = `build:css` (Tailwind → `public/css/app.css`) + `build:js` (esbuild →
`public/dist/js/`, ESM with code-splitting). `postinstall` runs **CSS only**. `public/css/app.css`
and `public/dist/` are gitignored build artifacts; the Dockerfile build stage runs the full
`pnpm run build` and copies `public/` into the runtime image. Static assets are served
`immutable`/long-cache for fingerprinted files, short-cache for CSS/JS, and `no-cache` for HTML and
`/api`.

## Which Minecraft version a server has

`mc_version` is only the setting. The image installs at every start, so a server on LATEST moves on by itself, and a server that was just changed keeps its old version until it starts. `services/installedVersion.js` answers what is really there from two files: the manifest the image writes in the server folder, and the active world's `level.dat`. The world decides what counts as older.

`services/versionChange.js` holds the rules for a move: which servers have no version of their own, that a world never goes to an older version (`force` doesn't override that), what LATEST installs right now, and what the picker lists. `services/versionUpgrade.js` applies it, and the settings form asks the same rules. All of them go through `wouldInstall`, which answers for a whole server row (the setting, a leftover `VERSION`, a channel, a NeoForge build), because any of those can decide the version. `servers.js` asks `holdForWorld` before every start. A version is compared by name or id (`compareMc`), and `null` means nobody can tell: never treat it as the same. `loaderVersions.mcBuildState` tells a finished build from an early one and from none; when a registry doesn't answer, the version is treated as unknown and never refused for it.

Cleanroom's first start waits for an answer in the console. `services/cleanroom.js` writes the setting that skips the question before the container is created and before each start. The Java flag that answers every Forge question isn't used, because it would also accept a world with missing blocks.

## Analytics across servers

`analytics/global.js` answers everything on the Analytics page from `player_sessions` alone, for the servers `permissions.visibleServerIds()` allows, plus deleted ones whose `stats_kept` is 1. A player is their UUID; until one is known (`analytics/identity.js` fills it in from the server's `usercache.json`) the name stands in. Days and hours are cut in the panel's time zone.

The routes ask through `analytics/globalQueries.js`: up to 10,000 sessions are counted on the spot, more in a worker thread (`globalWorker.js`) with its own database connection, which ends after a minute without a question. Nothing else in the panel waits for it.

## Sleeping servers

`services/wake.js` owns servers that stop when empty and start on a join. The image's own auto-stop
does the stopping. The panel recognises it by its line in the log of a clean exit that nobody asked
for, and stores that in `servers.sleeping_since`. The status is `sleeping` only while something
really answers on the game port, otherwise it is `stopped` with a reason.

- **`src/wake/`** speaks the first packets of the Minecraft protocol and nothing else. It has no
  dependencies (but for what a player name looks like) and no access to the rest of the panel, because all it reads comes from strangers:
  every length, connection and conversation has a limit.
- **Who holds the port:** the panel's own process when it runs on the machine that has the port. A
  panel in a container starts `src/wake/helper.js` in a container from its own image
  (`docker/wakeHelper.js`), with only that port, no volumes, no Docker socket and no environment of
  the panel. It reports a login as a line on its output and ends when the panel lets go of its input.
- **The panel decides, never the helper:** `mayWake()` checks bans and the whitelist, and the limit
  on wakes that failed or that nobody played on.
- **Every container start goes through `wake.withPortFree()`**, which closes the listener first and
  takes the port back when the start fails. `wake.sync()` makes the listener match the row, and runs
  after every change, at boot and once a minute.
- **Nothing starts a server that is being worked on:** `onLogin()` does nothing while `opLock.heldBy()`
  names an action or a task runs for the server. Work in several steps (a pack update) takes
  `holdServer()` for all of them, and `wake.letGoForWork()` ends the sleep before the first one.

## Live maps

A map runs in its own closed-off frame, with no session. `web/mapFiles.js` serves BlueMap's files for
both ways in, with the same list of files, headers and limits. `/live-map/<address>/` is the public
link. For somebody signed in, `/map/<id>/frame` checks the session and the **View** right and sends the
frame to `/map-view/<token>/` (`web/mapFrames.js`). The token is good for that session and server,
ends after three minutes unless the page around the frame renews it, and both the session and the
right are looked up on every request. It never appears in the log.

## Interface toolkit

Hand-written browser modules in `public/js/lib/`, no outside library. `app.js` loads what every page
needs; the data table and the lightbox load only where a page has one. Modules without a DOM
(`tableModel`, `formRules`, `placement`, `lightboxMath`, `picks`) hold the decisions and are tested in
Node (`test/ui-*.test.js`).

**Data table** (`dataTable.js`). Mark a server-rendered `.table-base.table-stack` with `data-table`;
without JavaScript it stays the full table.

`<table class="table-base table-stack" data-table="backups" data-table-noun="backup|backups">`

- Each `<th>`: `data-col` (a stable name), `data-type` (`text`, `number`, `size`, `date`, `version`,
  or `none` for buttons), and if needed `data-filter`, `data-quick`, `data-first="desc"`,
  `data-sort`, `data-locked`, `data-hidden`.
- Each `<td>` whose text isn't its value: `data-value` to sort by (bytes, a number), `data-text` for
  its words, `data-values="A|B"` when it holds several. Names
  people choose may hold a `|`: write such a list with the `choiceList` helper in a view and
  `joinChoices()` (`tableModel.js`) in the browser. A long file name or version goes
  through the `breakable` helper in a `wrap-break-word` element, so its line ends between words. Dates read `data-ts` by themselves. The words
  on a button are never data.
- `data-rank` on a `<tr>` keeps groups together whatever the sort (folders before files), `data-pin`
  marks a row that isn't data and stays on top (".."), and a tick box in a sortable `<th>` carries
  `data-th-tool`. `.table-lines` beside `.table-stack` makes two lines of a row on a phone;
  `.table-feed` puts the cell marked `data-main` first and the others on one quiet line below it.
- The search bar appears from 8 rows on; `data-table-bar="none"` keeps it off a short, fixed list.
- Page buttons go into the table's bar from a `<div class="hidden" data-table-tools="backups">`, and
  any button with `data-table-csv="backups"` saves the listed rows.
- Rows may be added, changed and removed at any time. A script asks `enhanceTable(el)` for the
  controller: "Select All" and what is done to the picked rows must use `matching()` (with
  `createPicks()` from `picks.js`, or `createSelection({ listed, shown })` from `selection.js`), so
  nothing happens to a row a filter hides. The box at the top ticks the rows of this page
  (`shown()`), a button of its own offers the rest ("Select All 131"), and as soon as a ticked row is
  on another page, the page and the dialog that asks say how many (`elsewhereNote()`).
- `confirmDialog()` answers once it is closed and the focus is back. A row that is removed then hands
  the focus to the next row, or to the table when it was the last.
- A list that can reach thousands of rows: the server renders the first ones and sends the rest as
  JSON, and `enhanceTable(el, { items, cells, build })` builds a row when it first comes on screen.
  Players does this: `player-row.hbs` is the one row for both, and `?all=1` is the way to the whole
  list without JavaScript. One menu serves every row: it gets an `msm:menu` event as it opens.
- The layout is kept per table in this browser. What is saved there is checked on every load.
- A list the server pages adds `data-table-server="search"` with `data-total`, `data-page`, and
  `data-size`, and `data-server-sort` or `data-server-filter` (with `data-choices` from `choiceList`) on the
  columns it can do. Changes then go to the address:
  `?q=fox&sort=-when,name&page=2&size=50&f.type=start|stop&f.size=10MB..2GB&f.name=~fox`. The route
  must check every part against its own list of columns.

**Forms** (`forms.js`) work by themselves: a sentence beside the field that is wrong, focus on the
first one, no second submit, a show button on passwords, growing text areas, and dropped files.
`data-stepper` gives a number field minus and plus buttons, and `input[list]` gets the panel's own
suggestions (`combobox.js`). Scripts use `fieldError(field, text)`, `showErrors(root, errors)`,
`checkFields(root, { editedOnly })`, and `trackUnsaved(root, { onSave })`. A field that is wrong and
out of sight hears `msm:uncover`: a closed `<details>` opens by itself, and a page that hides fields
(a search over its settings) listens and shows them again. `data-no-guard` keeps a field out of the
unsaved changes. A toast is for what happened, never for what is wrong with a field. `askText({ … })` (`ask.js`) is the dialog for one
line of text, and `request(method, url, body, action)` (`request.js`) the API call that throws a
sentence with its `status`.

**What opens over the page**: `openModal`, `confirmDialog`, `openPopover`, menus (`data-menu`),
selects, tooltips (`data-tip`), toasts, and the lightbox (`data-lightbox="group"`, `data-caption`).
They share one stack in `overlay.js`: Esc and an outside click close the top one, the focus stays
inside and goes back after, and the page can't scroll below. Use `pushLayer` for anything new.

**Motion**: the `--motion-*` and `--ease-*` tokens in `input.css`. Animate only transform and
opacity. CSS animations go quiet under reduced motion by themselves; a script asks `reducedMotion()`.
To open or close a section use `reveal(el, show)`.

## Replacing the panel itself

An update from the Settings page (`src/services/selfUpdate/`) is done by a second container, because
the panel can't stop itself and go on. The panel downloads the image, saves a snapshot, writes
`data/.panel-update.json` and starts the helper: its own image, `VolumesFrom` itself, no network.
From there every step is written to that file before it is taken.

- The new container is made next to the old one as `<name>-new`, so settings Docker refuses are found
  out while the old panel still runs. The old one keeps its name until the new one is healthy.
- `containerSpec.js` starts from everything the inspection says and takes away what the image brought.
  A Docker setting nobody thought of is therefore carried over, not lost.
- Whoever comes next goes on from the file: the helper after a restart, the old panel before it opens
  its database (`settleBeforeBoot()`), or the new one once it runs (`watch()`).
- The helper removes itself only when the update has ended. Until then it exits with an error, and
  Docker starts it again, because it may be the only one left who can start a panel.
- One panel at a time has the database. A container that somebody else starts in the middle waits in
  `settle.js`: the new one and a third one until the switch is over, the old one until its database
  is back. A database that was in use after the switch is never replaced without keeping it.
- `:latest` is pointed at the new image while the container is made and again at the end. In between
  it means the old one, so a `docker compose up` doesn't delete the old container as out of date.
- `install.js` decides who gets a button. Every condition that isn't clearly met means the command is
  shown instead.
- The file never holds the container's configuration, which carries the owner's secrets.

### What the versions rely on in each other

The panel that starts an update and the one that finishes it are different versions, in both
directions: going back, a newer version writes the file and an older one reads it. So these are a
contract. Add to it, but never rename anything, change what it means, or stop writing it.

- **`.panel-update.json` in the data folder.** It is there from before the helper starts until the
  result is in the history. Every version reads `id`, `actor`, `from`, `to`, `back`, `phase`,
  `name`, `oldId`, `newId`, `helperName`, `restartPolicy`, `snapshot`, `restoreFrom`, `newStarted`,
  `switchedAt`, `databaseReplaced`, `databaseBack`, `keepSnapshot`, `keptName`, `reason`, `details`, and
  `endedAt`. The rest is for the helper and the old panel, which are the same version.
- **The phases.** `prepared`, `creating`, `stopping`, `switching`: the old version's turn. `waiting`,
  `finishing`: the new one may open the database. `undoing`: the old one gets it back, and has it
  once `databaseBack` is true or it was never touched. `done`, `undone`: over. A reader waits at a
  phase it doesn't know, as long as the helper is alive, and ignores fields it doesn't know.
- **Before opening the database,** a version calls `settleBeforeBoot()`. After it has started, it
  calls `watch()`, which writes the history and removes the helper and the file.
- **The labels.** `msm.panel-update` on the new container and `msm.panel-update.helper` on the
  helper, each with the update's `id`. The helper counts as alive while it runs or restarts.
- **The snapshot.** The helper leaves the note `panel_upgrade` with `byHelper: true` in the settings
  table, and `beforeUpgrade()` then makes no snapshot of its own. The file name says the version.
- **The image.** It has a health check that is only healthy once the panel answers, since that is
  what decides whether the new version stays. It runs with the owner's settings from before.
- **`GET /api/settings/panel-update/status`.** The page that is open during an update comes from the
  old version and asks the new one: `version`, `update` (null, or with `phase` and `ended`),
  `preparing`, and `result`.
- **`panel_went_back` in the settings table** says that the records of the servers can be older than
  their worlds.
