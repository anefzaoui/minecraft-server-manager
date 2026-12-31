// @ts-nocheck - dynamic Docker/NBT/HTTP-JSON interop; not yet under checkJs (incremental typing).
'use strict';

// Server orchestration: CRUD, env assembly, container lifecycle. The single
// place that turns a DB server row into a running itzg container.

const httpError = require('../utils/httpError');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { nanoid } = require('nanoid');
const db = require('../db');
const config = require('../config');
const { dataPath } = require('../storage/pathGuard');
const { recordEvent } = require('../events');
const secrets = require('./secrets');
const { pickJavaTag } = require('./javaMatrix');
const portService = require('./ports');
const { suggestPorts, assertPortsFree, assertGamePortFree, reserve, clashingPort } = portService;
const { usableForBedrock, geyserProperties } = require('../utils/bedrockPort');
const containers = require('../docker/containers');
const images = require('../docker/images');
const { fetchLogs } = require('../docker/logs');
const dockerSpec = require('./dockerSpec');
const settings = require('./settings');
const versionPins = require('./versionPins');
const { withSaveLock } = require('./serverLocks');
const logger = require('../logger')(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');
const { dirSize } = require('../utils/statSizes');
const { memoryFor } = require('../utils/memoryRoom');
const { propEnvMap, envPropMap } = require('../config/field-catalog');
const cleanroom = require('./cleanroom');

function rowToServer(row, { parseOverrides = true } = {}) {
  if (!row) return null;
  const server = {
    ...row,
    tags: JSON.parse(row.tags_json || '[]'),
    env: JSON.parse(row.env_json || '{}'),
    containerName: row.container_name || null,
    networkName: row.network_name || null,
  };
  if (parseOverrides) {
    server.extraPorts = JSON.parse(row.extra_ports_json || '[]');
    server.extraBinds = JSON.parse(row.extra_binds_json || '[]');
  }
  return server;
}

function listServers() {
  // Lean parse for the fleet-wide list: extra_ports_json / extra_binds_json are
  // only ever consumed by the singleton paths (getServer → create/container/
  // preview), so parsing them on EVERY server row for every sidebar/dashboard/
  // status-refresh render was dead work. The raw strings still ride along in
  // the spread; nothing reads them from a listServers result.
  return db
    .all('SELECT * FROM servers WHERE deleted_at IS NULL ORDER BY created_at')
    .map((row) => rowToServer(row, { parseOverrides: false }));
}

function getServer(id) {
  return rowToServer(db.get('SELECT * FROM servers WHERE id = ? AND deleted_at IS NULL', id));
}

/**
 * Assemble the container env from a server row. Panel-owned invariants
 * (EULA, RCON, memory, STOP_DURATION) are applied last so user env in
 * env_json can never break panel management.
 */
/** The host uid/gid the panel process runs as, or null where it doesn't apply
 *  (Windows / macOS Docker Desktop don't have this bind-mount ownership problem). */
function panelUidGid() {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return null;
  return { uid: process.getuid(), gid: process.getgid() };
}

// Catalog fields typed size-mb are plain number inputs, so their env value is
// stored as the bare number the user typed ("4096"). The image passes that
// straight to Java, which reads a bare number as BYTES: INIT_MEMORY=512 became
// -Xms512 and the JVM refused to start ("Too small initial heap", verified
// live). Normalise at assembly time so already-stored values are fixed too.
const SIZE_MB_ENV_KEYS = require('../config/field-catalog')
  .fields.filter((f) => f.scope === 'env' && f.type === 'size-mb')
  .map((f) => f.key);

function assembleEnv(server) {
  const env = { ...server.env };
  env.EULA = 'TRUE';
  env.TYPE = server.type;
  if (server.mc_version && server.mc_version !== 'LATEST') env.VERSION = server.mc_version;
  for (const key of SIZE_MB_ENV_KEYS) {
    if (/^\d+$/.test(String(env[key] ?? '').trim())) env[key] = `${String(env[key]).trim()}M`;
  }
  env.MEMORY = `${server.heap_mb}M`;
  if (server.port_bedrock) env.JVM_DD_OPTS = geyserProperties(env, server.port_bedrock);
  env.ENABLE_RCON = 'true';
  let rconPassword = secrets.tryDecrypt(server.rcon_password_cipher);
  if (!rconPassword) {
    // SESSION_SECRET changed - self-heal: mint a fresh password and persist it.
    rconPassword = secrets.generatePassword();
    db.run('UPDATE servers SET rcon_password_cipher = ? WHERE id = ?', secrets.encrypt(rconPassword), server.id);
    recordEvent({
      serverId: server.id,
      type: 'rcon-password-regenerated',
      summary: 'The saved RCON password could not be read. The panel generated a new one automatically.',
    });
  }
  env.RCON_PASSWORD = rconPassword;
  env.STOP_DURATION = env.STOP_DURATION || '60';
  // The itzg image defaults TZ to UTC, which makes the JVM's own console
  // timestamps disagree with every other time shown in the panel (which
  // uses the configured panel timezone). Inherit it unless the user set
  // their own TZ for this server via the advanced env fields.
  env.TZ = env.TZ || settings.getTimezone();
  // CurseForge features need the API key inside the container. It lives in
  // the panel's encrypted store - inject it whenever anything CF is in play.
  const usesCurseforge =
    server.type === 'AUTO_CURSEFORGE' ||
    env.CF_SLUG ||
    env.CF_FILE_ID ||
    env.CF_PAGE_URL ||
    env.CURSEFORGE_FILES ||
    env.CF_MODPACK_ZIP;
  if (usesCurseforge && !env.CF_API_KEY) {
    const cfKey = require('./apiKeys').getKey('curseforge');
    if (cfKey) env.CF_API_KEY = cfKey;
  }
  // Trust boundary: the wizard's "extra env" field is a DENYLIST, not an
  // allowlist. An operator can already set JVM_OPTS / EXTRA_ARGS / startup RCON
  // etc., which is arbitrary code execution *inside the container sandbox* - an
  // accepted operator capability (creating servers is inherently privileged; the
  // host-escaping knobs - binds, network - are separately admin-gated in
  // dockerOverridesSchema.js). What this denylist protects is the PANEL's own
  // invariants: anything an itzg var could use to move the listening port, mount
  // paths, or wrest restart control away from the panel. Keep it current as itzg
  // adds such vars.
  //
  // The panel is the sole restart authority; never let packs override env.
  delete env.LOAD_ENV_FROM_FILE;
  delete env.LOAD_ENV_FROM_GENERIC_PACK;
  delete env.LOAD_ENV_FROM_ARCHIVE;
  delete env.REMOVE_OLD_MODS;
  // Same for configs: it empties the config folder on every start, so an edit
  // made in the panel's file editor would not survive a restart.
  delete env.REMOVE_OLD_CONFIGS;
  // The image's own runner turns a container stop into a clean server stop, with
  // the world saved. Another runner would leave the stop to a hard kill.
  delete env.SERVER_RUNNER;
  // Docker's port bindings (docker/containers.js GAME_PORT/RCON_PORT) hardcode
  // the CONTAINER-side ports that host ports 25565/25575 forward to. Letting
  // these itzg env vars move the Minecraft process's actual listening port
  // would silently desync from that binding: the panel's own checks (docker
  // exec, healthcheck) never go through the mapped host port, so the server
  // would still show healthy/running while players get connection-refused.
  delete env.SERVER_PORT;
  delete env.RCON_PORT;
  delete env.QUERY_PORT;
  // Run the container as the panel's own host user so every file it writes under
  // ./data is owned by us. Otherwise it writes as its default uid (1000) and the
  // panel - a different user - can't manage those files (mod installs, deletes,
  // backups) and hits EACCES. This is the itzg image's intended ownership knob.
  const ids = panelUidGid();
  if (ids) {
    env.UID = String(ids.uid);
    env.GID = String(ids.gid);
  }
  return env;
}

/**
 * javaTagHint: a non-persisted, create-time-only fallback (see createServerImpl).
 * At create time no server_packs row exists yet, so the pin lookup below always
 * misses for a brand-new GTNH server - without the hint that resolves to java17,
 * the image is pulled once, then re-pulled at the correct tag on the recreate
 * `applyPack` schedules moments later. It's never used once a pin exists, and
 * it never overrides an explicit `server.java_tag` (that column means "the user
 * overrode auto" and must keep winning).
 */
function resolveImage(server, { javaTagHint } = {}) {
  // GTNH's Java support is a property of the pinned pack version, not of the
  // Minecraft version. Read it straight from the pin: packs.js requires this
  // module, so requiring it back would need a lazy-require cycle-breaker that a
  // single-column read doesn't justify.
  const pin =
    server.type === 'GTNH' ? db.get('SELECT max_java_version FROM server_packs WHERE server_id = ?', server.id) : null;
  const tag =
    server.java_tag ||
    (pin?.max_java_version == null && javaTagHint) ||
    pickJavaTag(server.mc_version, server.type, { maxJavaVersion: pin?.max_java_version });
  return images.imageRef(tag);
}

/**
 * Combine BlueMap's own (integrations-table-tracked) extra port with the
 * server's user-defined extra ports into the single array `createContainer`
 * expects. Lazily requires ./map - map.js requires this module (for
 * getServer), so a top-level require here would be circular.
 */
function mergeExtraPorts(server) {
  const bluemapPorts = require('./map').extraPortsFor(server.id);
  const userPorts = (server.extraPorts || []).map((p) => ({
    container: `${p.containerPort}/${p.protocol}`,
    host: p.hostPort,
    // An admin adds an extra port for players to reach (voice chat, a web map they host themselves),
    // so it is published like the game port (GAME_BIND_HOST). BlueMap's port stays private: the
    // panel serves the map through its own authenticated proxy.
    public: true,
  }));
  return [...bluemapPorts, ...userPorts];
}

/**
 * Best-effort preview of the container params a `createServer(input)` call
 * would produce - no persistence, no port allocation (unassigned ports show
 * as a placeholder since the real ones aren't claimed until creation).
 * Feeds the wizard's "Advanced Docker Settings" YAML preview.
 */
function previewCreateSpec(input) {
  const javaTag = input.javaTag || pickJavaTag(input.mcVersion || 'LATEST', input.type || 'VANILLA');
  const image = images.imageRef(javaTag);
  const defaults = settings.getDefaults();
  const memory = memoryFor(input, defaults);
  const env = { ...(input.env || {}) };
  env.EULA = 'TRUE';
  env.TYPE = input.type || 'VANILLA';
  if (input.mcVersion && input.mcVersion !== 'LATEST') env.VERSION = input.mcVersion;
  env.MEMORY = `${memory.heapMb}M`;
  if (input.portBedrock) env.JVM_DD_OPTS = geyserProperties(env, input.portBedrock);
  env.ENABLE_RCON = 'true';
  env.RCON_PASSWORD = '(generated at creation)';
  return {
    containerName: input.containerName || null,
    network: input.networkName || null,
    image,
    resources: {
      memoryMb: memory.containerMemoryMb,
      swapMb: input.containerSwapMb ?? 0,
      cpus: input.cpus ?? defaults.cpus,
    },
    ports: {
      game: input.portGame || '(auto-assigned)',
      rcon: input.portRcon || (input.portGame ? input.portGame + config.ports.rconOffset : '(auto-assigned)'),
      bedrock: input.portBedrock || (input.withBedrock ? '(auto-assigned)' : null),
      extra: input.extraPorts || [],
    },
    volumes: {
      data: '<panel data dir>/servers/<server id> -> /data',
      extra: input.extraBinds || [],
    },
    env,
  };
}

/** Same shape as previewCreateSpec, but from a real, already-created server. */
function previewServerSpec(id) {
  const server = mustGet(id);
  const env = assembleEnv(server);
  env.RCON_PASSWORD = '(hidden)';
  if (env.CF_API_KEY) env.CF_API_KEY = '(hidden)';
  return {
    containerName: server.containerName || containers.containerName(server.id),
    network: server.networkName || null,
    image: resolveImage(server),
    resources: { memoryMb: server.container_memory_mb, swapMb: server.container_swap_mb, cpus: server.cpus },
    ports: {
      game: server.port_game,
      rcon: server.port_rcon,
      bedrock: server.port_bedrock,
      extra: server.extraPorts,
    },
    volumes: {
      data: `${dataPath('servers', id)} -> /data`,
      extra: server.extraBinds,
    },
    env,
  };
}

// Port picks are serialized through this chain so two of them can't both probe
// the same free port before either has written its row (port-allocation TOCTOU
// → duplicate host ports → one un-startable server). Only the pick-and-write
// runs inside it - never an image pull, a container build or a start - so a
// port change never waits on someone else's slow create.
let portChain = Promise.resolve();

function withPortLock(run) {
  const result = portChain.then(run, run);
  portChain = result.then(
    () => {},
    () => {}
  ); // a failed run must not break the chain
  return result;
}

function createServer(input, opts = {}) {
  return createServerImpl(input, opts);
}

// Servers whose ports the panel picked and that have never started, so nobody
// plays on them yet: only these may move to other ports by themselves (see
// startOnFreePorts). The game port and the Bedrock port are chosen apart, so
// each has its own list. In memory on purpose: after a panel restart the ports
// count as chosen, and a clash is reported instead.
/** @type {Set<string>} */
const pickedPorts = new Set();
/** @type {Set<string>} */
const pickedBedrockPorts = new Set();
/** From here on the server's ports are the ones people know. */
const keepPorts = (id) => {
  pickedPorts.delete(id);
  pickedBedrockPorts.delete(id);
};
const MAX_PORT_MOVES = 10;

/** Extra port mappings without the ones a Bedrock port on the same number takes the place of. */
function withoutBedrockPort(extraPorts, bedrock) {
  return extraPorts.filter((p) => !(p.hostPort === bedrock && portService.leadsToGeyser(p)));
}

/**
 * The ports for a new server: the ones asked for, checked against everything
 * taken, and the next free ones for the rest.
 * @param {any} input
 * @param {boolean} pickBedrock a Bedrock port is wanted and nobody named one
 * @returns {Promise<{ game: number, rcon: number, bedrock: number | null }>}
 */
async function choosePorts(input, pickBedrock, exceptContainerId) {
  const asked = [];
  // The RCON port is derived when not given explicitly - validate the
  // DERIVED value too, or an explicit game port skips collision checks.
  const rcon = input.portRcon || input.portGame + config.ports.rconOffset;
  if (input.portGame) {
    asked.push({ port: input.portGame, protocols: portService.BOTH }, { port: rcon, protocols: ['tcp'] });
  }
  if (input.portBedrock) {
    if (!usableForBedrock(input.portBedrock)) {
      throw httpError(400, portService.reservedForServers(input.portBedrock));
    }
    asked.push({ port: input.portBedrock, protocols: portService.BOTH });
  }
  if (input.portQuery) asked.push({ port: input.portQuery, protocols: ['udp'] });
  if (asked.length) await assertPortsFree(asked, { exceptContainerId });

  // An extra port may only share the Bedrock port's number, which then covers it.
  const extras = input.extraPorts || [];
  const clash = extras.find((p) =>
    asked.some((a) => a.port === p.hostPort && !(a.port === input.portBedrock && portService.leadsToGeyser(p)))
  );
  if (clash) {
    throw httpError(
      400,
      `Port ${clash.hostPort} is both an extra port and one of the server's own ports. Change one of the two.`
    );
  }
  if (portService.takenInside(extras).has(input.portBedrock)) {
    throw httpError(
      400,
      `An extra port already leads to port ${input.portBedrock}, which is also the Bedrock port. Change one of the two.`
    );
  }
  const own = { game: input.portGame, rcon, bedrock: input.portBedrock || null };
  if (input.portGame && !pickBedrock) return own;
  const avoid = new Set([
    ...asked.map((a) => a.port),
    ...extras.filter((p) => !portService.leadsToGeyser(p)).map((p) => p.hostPort),
  ]);
  const free = await suggestPorts({ withBedrock: pickBedrock, avoid, extraPorts: extras, exceptContainerId });
  return {
    ...(input.portGame ? own : { game: free.game, rcon: free.rcon }),
    bedrock: input.portBedrock || free.bedrock,
  };
}

/**
 * Create a server: DB row + data dir + container. Does not start it unless
 * opts.start. onProgress(status) receives human-readable progress strings.
 * On any failure before the container exists, the half-created row + data dirs
 * are rolled back so no ghost server holds ports.
 * For a server copied from a container the panel did not make: `filesFrom` is
 * the folder with its files, which becomes the server's own (and goes with the
 * rollback), `exceptContainerId` the stopped original whose ports it takes, and
 * `onServerId` hears the new id before anything of the server exists.
 */
async function createServerImpl(
  input,
  {
    actor = 'system',
    start = false,
    onProgress = () => {},
    javaTagHint,
    filesFrom,
    onServerId = () => {},
    exceptContainerId,
  } = {}
) {
  // Fail fast instead of shipping a crash-looping container: anything
  // CurseForge needs the API key present in the panel's store.
  const inputEnv = input.env || {};
  const wantsCurseforge =
    input.type === 'AUTO_CURSEFORGE' ||
    inputEnv.CF_SLUG ||
    inputEnv.CF_FILE_ID ||
    inputEnv.CF_PAGE_URL ||
    inputEnv.CURSEFORGE_FILES;
  if (wantsCurseforge && !require('./apiKeys').getKey('curseforge')) {
    throw httpError(
      412,
      'CurseForge needs an API key. Add yours in Settings → API keys first (from console.curseforge.com), then create the server.'
    );
  }
  // Same fail-fast idea for the pinning invariant: an unpinned pack selector
  // would make the image re-resolve "latest" on every start (issue #22).
  require('./packPins').assertPinnedPackEnv(input.type, inputEnv);
  assertInitHeapFits(inputEnv, input.heapMb ?? settings.getDefaults().heapMb);

  if (cleanroom.isCleanroom(input)) {
    cleanroom.assertJava(input.type, input.javaTag);
    input = { ...input, mcVersion: cleanroom.MC_VERSION }; // the only one there is
  }

  const id = `srv_${nanoid(8)}`;
  onServerId(id);

  // Ports: honor explicit choices (validated), else auto-suggest. The row
  // written at the end of this locked section is what reserves them.
  let picked;
  const pickBedrock = Boolean(input.withBedrock) && !input.portBedrock;
  await withPortLock(async () => {
    picked = await choosePorts(input, pickBedrock, exceptContainerId);

    await dockerSpec.validateOverrides(
      {
        containerName: input.containerName,
        networkName: input.networkName,
        extraPorts: input.extraPorts,
        extraBinds: input.extraBinds,
      },
      { exceptContainerId }
    );

    const rconPassword = secrets.generatePassword();
    const defaults = settings.getDefaults();
    const memory = memoryFor(input, defaults);

    db.run(
      `INSERT INTO servers (id, display_name, description, icon, accent, tags_json, type, mc_version,
       java_tag, env_json, port_game, port_rcon, port_query, port_bedrock, rcon_password_cipher,
       heap_mb, container_memory_mb, container_swap_mb, cpus, disk_quota_bytes, quota_strict,
       update_policy, mod_update_policy, auto_start, auto_restart, status, container_name, network_name,
       extra_ports_json, extra_binds_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'stopped', ?, ?, ?, ?)`,
      id,
      input.name,
      input.description || '',
      input.icon || 'grass',
      input.accent || '#3fa62b',
      JSON.stringify(input.tags || []),
      input.type,
      input.mcVersion || 'LATEST',
      input.javaTag || '',
      JSON.stringify(input.env || {}),
      picked.game,
      picked.rcon,
      input.portQuery || null,
      picked.bedrock,
      secrets.encrypt(rconPassword),
      memory.heapMb,
      memory.containerMemoryMb,
      input.containerSwapMb ?? 0,
      input.cpus ?? defaults.cpus,
      (input.diskQuotaGb ?? defaults.diskQuotaGb) * 1024 ** 3,
      input.quotaStrict ? 1 : 0,
      input.updatePolicy || 'notify', // a badge when there's an update; nothing installs by itself
      input.modUpdatePolicy || null, // none chosen: follows the one above (updates/policies.js)
      input.autoStart ? 1 : 0,
      input.autoRestart === false ? 0 : 1,
      input.containerName || null,
      input.networkName || null,
      JSON.stringify(withoutBedrockPort(input.extraPorts || [], picked.bedrock)),
      JSON.stringify(input.extraBinds || [])
    );
  });
  if (!input.portGame) pickedPorts.add(id);
  if (pickBedrock) pickedBedrockPorts.add(id);

  const server = getServer(id);

  try {
    if (filesFrom) fs.renameSync(filesFrom, dataPath('servers', id));
    else fs.mkdirSync(dataPath('servers', id), { recursive: true });
    fs.mkdirSync(dataPath('logs', id, 'events'), { recursive: true });
    cleanroom.skipFirstStartQuestion(server);

    const image = resolveImage(server, { javaTagHint });
    onProgress(`Pulling image ${image} (first time can take a few minutes)…`);
    await images.ensureRecentImage(image, ({ current, total }) => {
      if (total) onProgress(`Downloading image: ${Math.round((current / total) * 100)}%…`);
    });

    onProgress('Creating container…');
    const containerId = await containers.createContainer({
      serverId: id,
      image,
      env: assembleEnv(server),
      dataDir: dataPath('servers', id),
      ports: { game: server.port_game, rcon: server.port_rcon, bedrock: server.port_bedrock },
      extraPorts: mergeExtraPorts(server),
      resources: { memoryMb: server.container_memory_mb, swapMb: server.container_swap_mb, cpus: server.cpus },
      containerName: server.containerName,
      networkName: server.networkName,
      extraBinds: server.extraBinds,
    });
    db.run('UPDATE servers SET container_id = ? WHERE id = ?', containerId, id);
  } catch (err) {
    // Roll back: remove any partial container, drop the row (frees its ports),
    // and delete the freshly-made data/log dirs. Then surface the original error.
    // A removal failure here isn't "expected" like the dir-cleanup misses below -
    // it can leak a real Docker container with nothing pointing back to it, so
    // it's worth a trace even though it doesn't block the rollback.
    await containers.removeContainer(id).catch((cleanupErr) => {
      logger.warn('Could not remove a partial container while rolling back a failed create.', {
        serverId: id,
        err: serializeError(cleanupErr, { includeStack: false }),
      });
    });
    db.run('DELETE FROM servers WHERE id = ?', id);
    keepPorts(id);
    try {
      fs.rmSync(dataPath('servers', id), { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    try {
      fs.rmSync(dataPath('logs', id), { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    if (err.statusCode === 409 && input.containerName) {
      throw httpError(409, `Container name "${input.containerName}" is already in use by another Docker container.`);
    }
    throw err;
  }

  recordEvent({
    serverId: id,
    actor,
    type: 'created',
    summary: `Server created: ${input.name} (${server.type} ${server.mc_version}, port ${picked.game}).`,
    details: { type: server.type, mcVersion: server.mc_version, ports: picked },
  });
  logger.info('Created a server.', { serverId: id, actor, type: server.type, mcVersion: server.mc_version });

  // Every server gets a daily backup schedule out of the box - otherwise the
  // only backups that ever happen automatically are the pre-update ones, and a
  // server that never updates is never backed up. Staggered by a random hour
  // (02:00-05:59) + minute so many servers created together don't all archive
  // on the same cron tick and jointly hammer the disk. Best-effort: a schedule
  // failure must never fail the create. The user can retime or delete it.
  if (input.autoBackup !== false) {
    try {
      const h = 2 + Math.floor(Math.random() * 4);
      const m = Math.floor(Math.random() * 60);
      require('./scheduler').createSchedule(
        { serverId: id, taskType: 'backup', cron: `${m} ${h} * * *`, enabled: true },
        { actor }
      );
    } catch (err) {
      logger.warn('Could not seed the default backup schedule for a new server.', {
        serverId: id,
        err: serializeError(err, { includeStack: false }),
      });
    }
  }

  if (start) {
    onProgress('Starting server…');
    await startServer(id, { actor });
  }
  return getServer(id);
}

// ---------------------------------------------------------------------------
// Per-server lifecycle mutex: concurrent start calls share one promise; any
// other overlapping lifecycle OR destructive world op (backup restore,
// world install/rename/activate/reset - see opLock.js) is rejected with 409
// instead of racing into container-name collisions and half-recreated/
// half-restored states.

const { guardOp } = require('./opLock');
const wake = require('./wake'); // needs this module too, and loads it when it's used

/**
 * Start a built container. The one way to do it: a sleeping server's port is held
 * by the panel's own listener, which has to let go first (services/wake.js).
 */
const startBuiltContainer = (id) => wake.withPortFree(id, () => containers.startContainer(id));

/**
 * Ensure a server's data dir is owned by the panel user so we can manage its
 * files. Containers now run as our uid (see assembleEnv), so this only does real
 * work once - migrating servers created before that, whose files the container
 * wrote as uid 1000. No-op when already aligned or on platforms without uids.
 */
async function ensureOwnership(id) {
  const ids = panelUidGid();
  if (!ids) return;
  const dir = dataPath('servers', id);
  let st;
  try {
    st = fs.statSync(dir);
  } catch {
    return; // no data dir yet
  }
  if (st.uid === ids.uid && st.gid === ids.gid) return; // already ours - fast path
  // The chown runs in a container of the server's own image, which a machine the
  // data folder was just moved to hasn't downloaded yet.
  const image = resolveImage(mustGet(id));
  await images.ensureImage(image);
  await containers.chownDataDir(dir, image, ids.uid, ids.gid);
}

// The version lists are asked before a start, and a start can't wait on them for long.
const HOLD_TIMEOUT_MS = 10_000;

/**
 * A modpack decides its server's Minecraft version, so holdWorldVersion() leaves it alone. But
 * after the panel itself went back to an older version (services/selfUpdate), its record can name
 * an older pack than the one that saved the world, and a rebuild would install that.
 */
function assertPackFitsWorld(server) {
  const packs = require('./packs');
  if (!require('./settings').get('panel_went_back') || !packs.getPack(server.id)) return;
  const world = packs.worldMcVersion(server);
  if (packs.compareMcVersions(server.mc_version, world) !== -1) return;
  throw httpError(
    409,
    `The panel went back to an older version, so it has this server down with a modpack for Minecraft ${server.mc_version}, but its world was last saved on ${world}. Minecraft can't open a world on an older version, so nothing was changed. Change the modpack to a version for ${world} first.`
  );
}

/**
 * Before a server starts: never open its world with an older Minecraft version.
 * LATEST can go back by itself (an early version that has moved on, a build
 * that was withdrawn), and Minecraft damages a newer world without asking. So
 * such a server is set to the version of its world, with a line in the history;
 * one that somebody set to an older version is not started (409). When nobody
 * can say what would be installed, the start goes on.
 */
async function holdWorldVersion(id) {
  assertPackFitsWorld(mustGet(id));
  let timer;
  const hold = await Promise.race([
    require('./versionChange').holdForWorld(mustGet(id)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('The version lists took too long to answer')), HOLD_TIMEOUT_MS);
    }),
  ])
    .catch((err) => {
      logger.warn('Could not compare the Minecraft version with the world before a start.', {
        serverId: id,
        err: serializeError(err, { includeStack: false }),
      });
      return null;
    })
    .finally(() => clearTimeout(timer));
  if (!hold) return;
  if (hold.refuse) {
    // A schedule or an automatic start has nobody to show the error to.
    recordEvent({ serverId: id, actor: 'system', type: 'start-refused', summary: hold.refuse });
    throw httpError(409, hold.refuse);
  }
  updateServer(id, hold.changes, { keepPins: versionPins.VERSION_PIN_KEYS });
  recordEvent({
    serverId: id,
    actor: 'system',
    type: 'mc-version-held',
    summary: `This start would have installed Minecraft ${hold.installs}, which is older than the world (${hold.world}). The server is now set to ${hold.world}, so the world stays safe.`,
    details: { installs: hold.installs, world: hold.world },
  });
  logger.warn('Set a server to the version of its world instead of starting it on an older one.', {
    serverId: id,
    installs: hold.installs,
    world: hold.world,
  });
}

/**
 * @param {string} id
 * @param {{ actor?: string, rebuilt?: boolean, wokenBy?: string }} [opts] rebuilt: the
 *   caller just built this container (recreate of a running server), so don't build
 *   again. wokenBy: the unchecked name somebody tried to join a sleeping server with.
 */
async function startServerImpl(id, { actor = 'system', rebuilt = false, wokenBy } = {}) {
  let server = mustGet(id);
  await ensureOwnership(id);
  const info = await containers.inspectStatus(id);
  // Already up (a start that waited out someone else's restart, say): nothing to
  // do. Starting it again would fail with "container already started".
  if (
    !rebuilt &&
    info.exists &&
    ['running', 'starting', 'unhealthy'].includes(info.status) &&
    !server.pending_recreate
  ) {
    return;
  }
  if (!rebuilt) {
    await holdWorldVersion(id);
    server = mustGet(id); // the hold may have changed its version
  }
  if (!rebuilt && (!info.exists || server.pending_recreate)) {
    // Rebuilding a running server starts it again itself; starting it a second
    // time here would fail with "container already started".
    const { started } = await recreateServerImpl(id, { actor, quiet: true });
    if (started) return;
  }
  cleanroom.skipFirstStartQuestion(server);
  await startOnFreePorts(id, actor);
  keepPorts(id); // from here on players may have the address
  markStarted(id, actor);
  if (wokenBy) wake.recordWoken(id, wokenBy);
}

/**
 * Start a built container. Docker binds the host ports only now, so a port that
 * was free when the panel picked it can be busy (#117). A server on its first
 * start, on ports nobody chose, then moves to the next free ones; for any other
 * server the clash is the caller's error, and its ports stay.
 */
async function startOnFreePorts(id, actor) {
  /** @type {Set<number>} */
  const refused = new Set();
  for (;;) {
    try {
      await startBuiltContainer(id);
      return;
    } catch (err) {
      const server = mustGet(id);
      const busy = clashingPort(err, [server.port_game, server.port_rcon, server.port_bedrock]);
      if (!busy) throw err;
      const picked = busy === server.port_bedrock ? pickedBedrockPorts : pickedPorts;
      if (!picked.has(id) || refused.size >= MAX_PORT_MOVES) {
        // The same words wherever the server was created or started from (#147),
        // instead of Docker's own.
        throw Object.assign(
          httpError(409, `Port ${busy} is already in use on this machine. Pick another port for this server.`),
          { code: 'PORT_TAKEN' }
        );
      }
      refused.add(busy);
      await moveOffBusyPort(server, busy, refused, actor);
    }
  }
}

/** Give a stopped server the next free ports instead of the `busy` one, and rebuild it on them. */
async function moveOffBusyPort(server, busy, refused, actor) {
  const id = server.id;
  const isBedrock = busy === server.port_bedrock;
  // Like a port change: the row says the new ports, with a rebuild pending,
  // before the container is replaced, so a crash in between stays honest.
  const next = await withPortLock(async () => {
    const pick = await suggestPorts({
      withBedrock: isBedrock,
      exceptServerId: id,
      avoid: refused,
      extraPorts: server.extraPorts,
    });
    // Only the port that is busy moves: the other one may be somebody's choice.
    const next = isBedrock
      ? { game: server.port_game, rcon: server.port_rcon, bedrock: pick.bedrock }
      : { game: pick.game, rcon: pick.rcon, bedrock: server.port_bedrock };
    db.run(
      'UPDATE servers SET port_game = ?, port_rcon = ?, port_bedrock = ?, pending_recreate = 1 WHERE id = ?',
      next.game,
      next.rcon,
      next.bedrock,
      id
    );
    return next;
  });
  await containers.removeContainer(id);
  const moved = mustGet(id);
  await buildContainer(moved);
  clearPendingRecreate(moved);
  const what = isBedrock
    ? `Bedrock port ${server.port_bedrock} to ${next.bedrock}`
    : `game port ${server.port_game} to ${next.game}`;
  recordEvent({
    serverId: id,
    actor,
    type: 'config-changed',
    summary: `Port ${busy} was already in use on this machine, so the server moved from ${what} before its first start.`,
    details: {
      diff: isBedrock
        ? { portBedrock: [server.port_bedrock, next.bedrock] }
        : { portGame: [server.port_game, next.game], portRcon: [server.port_rcon, next.rcon] },
    },
  });
  logger.info('Moved a new server off a busy port.', { serverId: id, actor, busy, to: next });
}

function markStarted(id, actor) {
  db.run("UPDATE servers SET status = 'starting', last_started_at = datetime('now'), stay_off = 0 WHERE id = ?", id);
  recordEvent({ serverId: id, actor, type: 'started', summary: 'Server start requested.' });
  logger.info('Started a server.', { serverId: id, actor });
}

/**
 * Remember that a server was turned off, until its next start. Written before the
 * stop itself, so it holds when the panel goes down halfway through.
 * @param {string} id @param {boolean} off
 */
const setStayOff = (id, off) => db.run('UPDATE servers SET stay_off = ? WHERE id = ?', off ? 1 : 0, id);

/**
 * Whether a server is down because it crashed and wants to be started again. One
 * that somebody turned off never is, whatever its exit code looks like.
 * @param {{ auto_restart: number|boolean, stay_off?: number }} server
 * @param {string} status
 */
const wantsCrashRestart = (server, status) => Boolean(server.auto_restart && status === 'crashed' && !server.stay_off);

/** @param {string} id @param {{ actor?: string, restarting?: boolean }} [opts] restarting: a start follows, so it isn't turned off */
async function stopServerImpl(id, { actor = 'system', restarting = false } = {}) {
  mustGet(id);
  if (!restarting) setStayOff(id, true);
  // Asked first and without a pause in between: from the event below on, the server can't fall asleep.
  if (wake.isAsleep(id)) {
    // Nothing to stop. It sleeps on until the start that follows has worked.
    if (restarting) return;
    await wake.switchOff(id);
    recordEvent({
      serverId: id,
      actor,
      type: 'stopped',
      summary: 'The sleeping server was switched off. Joining it no longer starts it.',
    });
    return; // its container stopped when it fell asleep
  }
  recordEvent({ serverId: id, actor, type: 'stop-requested', summary: 'Graceful stop requested.' });
  // A graceful stop triggers the game's own shutdown-time world save (rcon
  // `stop`, or docker's SIGTERM if that doesn't finish in time). Sharing the
  // backup/world-export save lock means a stop that lands mid-backup waits
  // for the backup's save-off/copy/save-on section to finish instead of
  // racing its own save against the archiver's mid-read of the same files.
  try {
    await withSaveLock(id, () => containers.stopContainer(id));
  } catch {
    // stopContainer only throws when the container is verifiably STILL running -
    // never claim a graceful stop that didn't happen.
    setStayOff(id, false);
    recordEvent({
      serverId: id,
      actor,
      type: 'stop-failed',
      summary: `The graceful stop did not take effect, and the server is still running. Try Force Stop.`,
    });
    throw httpError(502, 'The server did not stop. Try Force Stop, or check that Docker is running.');
  }
  db.run("UPDATE servers SET status = 'stopped' WHERE id = ?", id);
  const excerpt = await fetchLogs(id, { tail: 100 }).catch(() => '');
  recordEvent({
    serverId: id,
    actor,
    type: 'stopped',
    summary: 'Server stopped gracefully.',
    logExcerpt: excerpt || null,
  });
  logger.info('Stopped a server.', { serverId: id, actor });
}

/**
 * Earlier versions published a Bedrock port on UDP only; a rebuild opens TCP too.
 * If something else holds TCP on that number, the new container can't start, and
 * neither can one put back in its place. So whatever is about to stop a running
 * server for a rebuild asks this first, and the server keeps running.
 * @param {any} server
 * @param {{ hostPorts?: string[] }} info its running container
 */
async function assertBedrockPortOpens(server, info) {
  const port = server.port_bedrock;
  if (!port || (info.hostPorts || []).includes(`${port}/tcp`)) return;
  if (await portService.bedrockTcpFree(port)) return;
  // The Bedrock Port card refuses while changes wait, and a stopped server can apply them.
  const wayOut = server.pending_recreate
    ? 'Stop the server, click Apply Changes, then pick another port in the Bedrock Port card'
    : 'Pick another port in the Bedrock Port card';
  const err = httpError(
    409,
    `Bedrock port ${port} has to be open on TCP as well now, and something else on this machine uses it there. ${wayOut} (Settings → Configuration), or free the port. Until then the server keeps running as it is.`
  );
  err.code = 'BEDROCK_PORT_BUSY';
  throw err;
}

/** assertBedrockPortOpens for callers with work to do before their rebuild. A stopped server passes. */
async function assertCanRebuild(id) {
  const server = mustGet(id);
  if (!server.port_bedrock) return;
  const info = await containers.inspectStatus(id);
  if (info.exists && ['running', 'starting', 'unhealthy'].includes(info.status)) {
    await assertBedrockPortOpens(server, info);
  }
}

/** The same before a stop that a start follows: that start rebuilds only when changes wait. */
async function assertCanStartAgain(id) {
  if (mustGet(id).pending_recreate) await assertCanRebuild(id);
}

async function restartServerImpl(id, { actor = 'system' } = {}) {
  await assertCanStartAgain(id);
  await holdWorldVersion(id); // refused while it still runs, rather than after the stop
  recordEvent({ serverId: id, actor, type: 'restart-requested', summary: 'Restart requested.' });
  await stopServerImpl(id, { actor, restarting: true });
  await startServerImpl(id, { actor });
  recordEvent({ serverId: id, actor, type: 'restarted', summary: 'Server restarted.' });
}

const startServer = guardOp('start', startServerImpl);
const stopServer = guardOp('stop', stopServerImpl);
const restartServer = guardOp('restart', restartServerImpl);

async function killServerImpl(id, { actor = 'system' } = {}) {
  mustGet(id);
  setStayOff(id, true);
  recordEvent({ serverId: id, actor, type: 'kill-requested', summary: 'Force kill requested.' });
  const slept = await wake.switchOff(id);
  try {
    await containers.killContainer(id);
  } catch (err) {
    if (!slept) setStayOff(id, false); // it may well be running still, and a crash after this is a real one
    throw err;
  }
  db.run("UPDATE servers SET status = 'stopped' WHERE id = ?", id);
  recordEvent({ serverId: id, actor, type: 'killed', summary: 'Server force-stopped. The world may not have saved.' });
}

const killServer = guardOp('kill', killServerImpl);

/** Recreate: remove + create with current env/resources. Applies pending changes. */
async function recreateServerImpl(id, { actor = 'system', quiet = false } = {}) {
  let server = mustGet(id);
  await ensureOwnership(id);
  const info = await containers.inspectStatus(id);
  const wasRunning = info.exists && ['running', 'starting', 'unhealthy'].includes(info.status);
  if (wasRunning) await assertBedrockPortOpens(server, info);
  // A stopped server is only built here. Its start asks this itself.
  if (wasRunning) await holdWorldVersion(id);
  // A stop failure here isn't fatal to a recreate - removeContainer({force}) below
  // tears it down regardless - but log it so a chronically wedged daemon is visible.
  if (wasRunning) {
    // Emit the same stop-requested marker as stopServerImpl: without it, the
    // old container's `die` (docker stop escalates to SIGKILL on a slow-saving
    // world → exit 137) is read by the watcher as an unrequested crash,
    // recording phantom crash history and clobbering status - worst case it
    // lands after the new container's `start` and flips the fleet view to
    // crashed until the next health event.
    recordEvent({
      serverId: id,
      actor,
      type: 'stop-requested',
      summary: 'Stop requested before rebuilding the server.',
    });
    await containers.stopContainer(id).catch((err) => {
      logger.warn('A graceful stop failed while rebuilding a server, so removal is being forced.', {
        serverId: id,
        err: serializeError(err, { includeStack: false }),
      });
    });
    await holdWorldVersion(id); // a server that was booting may have converted its world meanwhile
  }
  server = mustGet(id); // the hold may have changed its version
  await containers.removeContainer(id);
  await buildContainer(server);
  clearPendingRecreate(server);
  // The new container is on the newest image here, so an image update found before is done.
  db.run("DELETE FROM update_checks WHERE subject_type = 'image' AND subject_id = ?", id);
  if (!quiet)
    recordEvent({
      serverId: id,
      actor,
      type: 'recreated',
      summary: 'Container rebuilt with the current configuration.',
    });
  if (wasRunning) await startServerImpl(id, { actor, rebuilt: true });
  return { started: wasRunning };
}

/**
 * Build (not start) a server's container from its row and record its id. The
 * one place a container spec is assembled for a rebuild.
 * @param {object} server a server row (getServer)
 */
async function buildContainer(server) {
  const id = server.id;
  const image = resolveImage(server);
  await images.ensureImage(image);
  const containerSpec = {
    serverId: id,
    image,
    env: assembleEnv(server),
    dataDir: dataPath('servers', id),
    ports: { game: server.port_game, rcon: server.port_rcon, bedrock: server.port_bedrock },
    extraPorts: mergeExtraPorts(server),
    resources: { memoryMb: server.container_memory_mb, swapMb: server.container_swap_mb, cpus: server.cpus },
    containerName: server.containerName,
    networkName: server.networkName,
    extraBinds: server.extraBinds,
  };
  let containerId;
  try {
    containerId = await containers.createContainer(containerSpec);
  } catch (err) {
    if (err.statusCode !== 409) throw err;
    // Most likely our OWN orphan: a prior recreate attempt crashed after Docker
    // created this container but before the DB write below landed, so this
    // process still thinks it needs to (re)create it. Verify via the msm.id
    // label before removing anything, then retry once - without this, that
    // crash window permanently strands the server on a 409 requiring a manual
    // `docker rm`.
    const targetName = server.containerName || containers.containerName(id);
    const removedOrphan = await containers.removeStaleNameConflict(targetName, id).catch(() => false);
    if (!removedOrphan) {
      if (server.containerName) {
        throw httpError(409, `Container name "${server.containerName}" is already in use by another Docker container.`);
      }
      throw err;
    }
    containerId = await containers.createContainer(containerSpec);
  }
  db.run('UPDATE servers SET container_id = ? WHERE id = ?', containerId, id);
}

/**
 * The container now matches `server` (the row as read before the rebuild):
 * clear pending_recreate - but only if none of the recreate-relevant columns
 * changed since. A concurrent config PATCH (updateServer) can legally commit
 * mid-recreate (it isn't covered by the op lock, since it's a synchronous,
 * Docker-independent DB write); if it flagged a NEW pending change, this
 * rebuild's completion must not silently clear that flag, or the new change
 * would never actually get applied to the container.
 */
function clearPendingRecreate(server) {
  db.run(
    `UPDATE servers SET pending_recreate = 0 WHERE id = ?
       AND container_name IS ? AND network_name IS ?
       AND mc_version IS ? AND java_tag IS ?
       AND heap_mb IS ? AND container_memory_mb IS ? AND cpus IS ?
       AND extra_ports_json IS ? AND extra_binds_json IS ? AND env_json IS ?`,
    server.id,
    server.container_name,
    server.network_name,
    server.mc_version,
    server.java_tag,
    server.heap_mb,
    server.container_memory_mb,
    server.cpus,
    server.extra_ports_json,
    server.extra_binds_json,
    server.env_json
  );
}

const recreateServer = guardOp('recreate', recreateServerImpl);

/**
 * Java refuses to launch when its starting heap (INIT_MEMORY) is larger than
 * the heap itself, so catch that when it's saved instead of at the next start.
 * @param {Record<string, string> | null | undefined} env
 * @param {number} heapMb
 */
function assertInitHeapFits(env, heapMb) {
  const initMb = require('./jvm').parseMemMb(env && env.INIT_MEMORY);
  if (initMb && initMb > heapMb) {
    throw httpError(400, `The initial heap (${initMb} MB) can't be larger than the Java heap (${heapMb} MB).`);
  }
}

/**
 * Build the config-column diff, SET clause, params, and recreate flag for a
 * config change. PURE: reads, never writes - the settings save-confirmation
 * preview reuses exactly the decisions the PATCH makes (same env-merge
 * semantics, quota/pin checks, blank-clears-a-key). updateServer runs the
 * UPDATE + event on top of this.
 */
function computeServerDiff(id, changes, { keepPins = [] } = {}) {
  const before = mustGet(id);
  const columns = {
    name: 'display_name',
    description: 'description',
    icon: 'icon',
    accent: 'accent',
    notes: 'notes',
    mcVersion: 'mc_version',
    javaTag: 'java_tag',
    heapMb: 'heap_mb',
    containerMemoryMb: 'container_memory_mb',
    cpus: 'cpus',
    updatePolicy: 'update_policy',
    modUpdatePolicy: 'mod_update_policy',
  };
  const diff = {};
  const sets = [];
  const params = [];
  const RECREATE_FIELDS = new Set(['mcVersion', 'javaTag', 'heapMb', 'containerMemoryMb', 'cpus']);
  let needsRecreate = false;

  for (const [key, col] of Object.entries(columns)) {
    if (changes[key] === undefined) continue;
    const beforeVal = key === 'name' ? before.display_name : before[col];
    if (String(beforeVal) === String(changes[key])) continue;
    diff[key] = [beforeVal, changes[key]];
    sets.push(`${col} = ?`);
    params.push(changes[key]);
    if (RECREATE_FIELDS.has(key)) needsRecreate = true;
  }
  // Tags and the quota come with every settings save, so only a real
  // difference counts (otherwise the summary and the history list them as changed).
  const sameTags = (a, b) => JSON.stringify([...(a || [])].sort()) === JSON.stringify([...(b || [])].sort());
  if (changes.tags && !sameTags(before.tags, changes.tags)) {
    diff.tags = [before.tags, changes.tags];
    sets.push('tags_json = ?');
    params.push(JSON.stringify(changes.tags));
  }
  if (changes.env || changes.heapMb !== undefined) {
    assertInitHeapFits(changes.env || before.env, changes.heapMb ?? before.heap_mb);
  }
  if (changes.env) {
    // The type column is not editable here, so the pinning check runs against
    // the server's existing type with the incoming env (issue #22).
    require('./packPins').assertPinnedPackEnv(before.type, changes.env);
  }
  if (changes.javaTag !== undefined) cleanroom.assertJava(before.type, changes.javaTag);
  const { env: nextEnv, clearedPins } = versionPins.dropStalePins(changes.env || before.env, {
    from: before.mc_version,
    to: changes.mcVersion === undefined ? before.mc_version : changes.mcVersion,
    previousEnv: before.env,
    keep: keepPins,
  });
  const pinsCleared = Object.keys(clearedPins).length > 0;
  if (changes.env || pinsCleared) {
    diff.env = ['(changed)', '(changed)'];
    sets.push('env_json = ?');
    params.push(JSON.stringify(nextEnv));
    needsRecreate = true;
  }
  if (changes.containerName !== undefined) {
    const val = changes.containerName ? changes.containerName.trim() : null;
    if (val !== (before.container_name || null)) {
      diff.containerName = [before.container_name, val];
      sets.push('container_name = ?');
      params.push(val);
      needsRecreate = true;
    }
  }
  if (changes.networkName !== undefined) {
    const val = changes.networkName ? changes.networkName.trim() : null;
    if (val !== (before.network_name || null)) {
      diff.networkName = [before.network_name, val];
      sets.push('network_name = ?');
      params.push(val);
      needsRecreate = true;
    }
  }
  const sameJson = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);
  if (changes.extraPorts !== undefined && !sameJson(before.extraPorts, changes.extraPorts)) {
    diff.extraPorts = ['(changed)', '(changed)'];
    sets.push('extra_ports_json = ?');
    params.push(JSON.stringify(changes.extraPorts));
    needsRecreate = true;
  }
  if (changes.extraBinds !== undefined && !sameJson(before.extraBinds, changes.extraBinds)) {
    diff.extraBinds = ['(changed)', '(changed)'];
    sets.push('extra_binds_json = ?');
    params.push(JSON.stringify(changes.extraBinds));
    needsRecreate = true;
  }
  if (changes.diskQuotaGb !== undefined && Number(changes.diskQuotaGb) * 1024 ** 3 !== (before.disk_quota_bytes || 0)) {
    diff.diskQuotaGb = [Math.round(before.disk_quota_bytes / 1024 ** 3), changes.diskQuotaGb];
    sets.push('disk_quota_bytes = ?');
    params.push(changes.diskQuotaGb * 1024 ** 3);
  }
  const FLAG_COLUMNS = {
    autoStart: 'auto_start',
    autoRestart: 'auto_restart',
    quotaStrict: 'quota_strict',
    wakeOnJoin: 'wake_on_join',
  };
  // Sleeping is the image's auto-stop plus waking up again, so the two go together:
  // it can't be turned on without the auto-stop, and goes off with it. Otherwise
  // turning the auto-stop on again one day would quietly bring it back.
  const autoStops = wake.autoStops({ env: nextEnv || before.env });
  if (changes.wakeOnJoin && !autoStops) {
    throw httpError(400, 'Sleep When Empty needs Auto-stop When Empty. Turn that on as well.');
  }
  const flags = autoStops ? changes : { ...changes, wakeOnJoin: false };
  for (const [flag, col] of Object.entries(FLAG_COLUMNS)) {
    if (flags[flag] === undefined) continue;
    if (Boolean(before[col]) === Boolean(flags[flag])) continue;
    diff[flag] = [Boolean(before[col]), Boolean(flags[flag])];
    sets.push(`${col} = ?`);
    params.push(flags[flag] ? 1 : 0);
  }

  return { before, diff, sets, params, needsRecreate, nextEnv, clearedPins };
}

/**
 * What the settings save-confirmation modal is going to show: one labelled row
 * per field that WILL change (friendly label + before → after), expanded
 * per-key for env so the user sees exactly which variables change. Read-only.
 */
function summarizeServerChanges(id, changes) {
  const { before, diff, needsRecreate, nextEnv } = computeServerDiff(id, changes);
  const { getField } = require('../config/field-catalog');
  const rows = [];

  const DIRECT_LABELS = {
    name: 'Display name',
    description: 'Description',
    icon: 'Icon',
    accent: 'Accent color',
    notes: 'Private notes',
    mcVersion: 'Minecraft version',
    javaTag: 'Java version',
    heapMb: 'Java heap',
    containerMemoryMb: 'Container memory limit',
    cpus: 'CPU limit',
    updatePolicy: 'Update policy',
    modUpdatePolicy: 'Update policy for mods and plugins',
    containerName: 'Container name',
    networkName: 'Docker network',
    diskQuotaGb: 'Disk quota',
    autoStart: 'Start on panel boot',
    autoRestart: 'Auto-restart on crash',
    quotaStrict: 'Strict quota enforcement',
    wakeOnJoin: 'Sleep when empty',
    tags: 'Tags',
    extraPorts: 'Extra port mappings',
    extraBinds: 'Extra volume binds',
  };
  // Mirrors computeServerDiff's RECREATE_FIELDS plus every block that pushes
  // pending_recreate: which keys need a container rebuild to take effect.
  const RECREATE_KEYS = new Set([
    'mcVersion',
    'javaTag',
    'heapMb',
    'containerMemoryMb',
    'cpus',
    'env',
    'containerName',
    'networkName',
    'extraPorts',
    'extraBinds',
  ]);

  const push = (label, beforeVal, afterVal, requiresRebuild, key = null) => {
    rows.push({
      key,
      label,
      before: beforeVal ?? null,
      after: afterVal ?? null,
      requiresRebuild: Boolean(requiresRebuild),
    });
  };

  for (const [key, [beforeVal, afterVal]] of Object.entries(diff)) {
    if (key === 'env') {
      for (const envKey of new Set([...Object.keys(before.env || {}), ...Object.keys(nextEnv || {})])) {
        const b = (before.env || {})[envKey];
        const a = (nextEnv || {})[envKey];
        if (String(b ?? null) === String(a ?? null)) continue;
        const field = getField('env', envKey);
        // Enough to say a password changes, without showing it.
        const shown = (v) => (v && field?.type === 'password' ? '••••••' : v);
        push(field?.label ?? envKey, shown(b), shown(a), true);
      }
    } else if (key === 'extraPorts' || key === 'extraBinds') {
      const describe =
        key === 'extraPorts'
          ? (m) => `${m.hostPort} → ${m.containerPort}/${m.protocol}`
          : (m) => `${m.hostPath} → ${m.containerPath} (${m.mode === 'ro' ? 'read-only' : 'read and write'})`;
      push(DIRECT_LABELS[key], (before[key] || []).map(describe), changes[key].map(describe), true);
    } else {
      push(DIRECT_LABELS[key] ?? key, beforeVal, afterVal, RECREATE_KEYS.has(key), key);
    }
  }
  rows.sort((a, b) => Number(b.requiresRebuild) - Number(a.requiresRebuild));
  return { changes: rows, needsRecreate };
}

/**
 * Update config fields; computes a diff event and flags recreate needs.
 * Changing `mcVersion` also drops the build pins made for the old version
 * (services/versionPins.js) and returns them as `clearedPins`. `keepPins`
 * names the pin variables the caller chose for the new version.
 */
function updateServer(id, changes, { actor = 'system', keepPins = [] } = {}) {
  const { before, diff, sets, params, needsRecreate, clearedPins } = computeServerDiff(id, changes, { keepPins });
  const pinsCleared = Object.keys(clearedPins).length > 0;
  if (!sets.length) return { server: before, needsRecreate: false, clearedPins };
  if (needsRecreate) sets.push('pending_recreate = 1');
  db.run(`UPDATE servers SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
  // A setting cleared back to its default: the image writes a property while
  // its env var is set and never takes one out, so without this the last value
  // stayed in server.properties for good (#113).
  let propertiesRemoved = [];
  if (changes.env) {
    const cleared = Object.keys(before.env || {}).filter(
      (key) => !Object.prototype.hasOwnProperty.call(changes.env, key) && envPropMap.has(key)
    );
    if (cleared.length) {
      propertiesRemoved = removeServerProperties(
        id,
        cleared.map((key) => envPropMap.get(key)),
        { actor }
      );
    }
  }
  recordEvent({
    serverId: id,
    actor,
    type: 'config-changed',
    summary: `Configuration changed: ${Object.keys(diff).join(', ')}${needsRecreate ? ' (rebuild required)' : ''}.${pinsCleared ? ` ${versionPins.describeClearedPins(clearedPins)}` : ''}`,
    details: {
      diff,
      needsRecreate,
      ...(propertiesRemoved.length ? { propertiesRemoved } : {}),
      ...(pinsCleared ? { clearedPins } : {}),
    },
  });
  if (wake.isAsleep(id)) wake.syncSoon(id); // the switch itself, or what the listener says
  return { server: getServer(id), needsRecreate, clearedPins };
}

/**
 * One port change, as changePort applies it and words it in history.
 * @typedef {object} PortChange
 * @property {any} after          the server row as it will be
 * @property {number[]} hold      ports nobody else may take meanwhile
 * @property {() => Promise<any>} assertFree
 * @property {string} attempt     'Game port change to 25570'
 * @property {string} unchanged   'It is still on 25565.'
 * @property {string} back        'the server is back on 25565'
 * @property {string} backFailed  'putting the server back on 25565'
 * @property {string} done        'Game port changed from 25565 to 25570'
 * @property {string} [restarted] said after it for a running server, instead of 'The server restarted on it.'
 * @property {Record<string, any[]>} diff
 * @property {() => void} settled the ports are somebody's choice now
 */

function pendingChanges() {
  const err = httpError(
    409,
    'This server has other changes waiting. Apply them first with Apply Changes, then change the port.'
  );
  err.code = 'PENDING_CHANGES';
  return err;
}

/**
 * Move a server to another host port, now.
 * Docker fixes port bindings when a container is created, so the container is
 * rebuilt on the new ports: a running server is restarted on them (the caller
 * must say `restart: true`), a stopped one just gets the new container. It is
 * refused while other settings wait for a rebuild (Apply Changes first), so it
 * only ever rebuilds a container that already ran. The image and a custom
 * container name are checked before anything is touched; the new ports are
 * written once the server has stopped (with pending_recreate, so a panel crash
 * from there leaves an honest "rebuild pending"). If any step after the stop
 * fails, the old ports are written back and the server rebuilt (and restarted,
 * if it was running) on them. Old and new ports are reserved meanwhile.
 * @param {any} before the server row
 * @param {PortChange} change
 * @param {{ actor: string, restart: boolean }} opts
 * @returns {Promise<{ server: object, changed: boolean, restarted: boolean }>}
 */
async function changePort(before, change, { actor, restart }) {
  const id = before.id;
  // Other settings waiting for a rebuild would ride along with this one - and
  // if one of them breaks the build, putting the server back on its old port
  // would fail the same way. So those go first, through Apply Changes; this
  // rebuild then only ever changes the port of a container that already ran.
  if (before.pending_recreate) throw pendingChanges();
  const info = await containers.inspectStatus(id);
  const running = info.exists && ['running', 'starting', 'unhealthy'].includes(info.status);
  if (running && !restart) {
    const err = httpError(409, 'This server is running. Changing its port restarts it.');
    err.code = 'NEEDS_CONFIRM';
    throw err;
  }
  if (running) {
    await holdWorldVersion(id);
    if (mustGet(id).pending_recreate) throw pendingChanges(); // it was set to another version just now
  }
  const release = await withPortLock(async () => {
    await change.assertFree();
    return reserve(id, change.hold);
  });
  try {
    // Pre-flight: anything that would make the rebuild fail for a reason that
    // has nothing to do with the port fails here, while the server is untouched.
    await ensureOwnership(id);
    await images.ensureImage(resolveImage(before));
    if (before.containerName && (await containers.nameTakenByOther(before.containerName, id))) {
      throw httpError(409, `Container name "${before.containerName}" is already in use by another Docker container.`);
    }

    // A change that leaves the Bedrock port alone opens it again; one that moves
    // it away is the way out, so it goes ahead.
    if (running && change.after.port_bedrock === before.port_bedrock) await assertBedrockPortOpens(before, info);

    if (running) {
      try {
        await stopServerImpl(id, { actor });
      } catch (err) {
        // Still running on its old port, and nothing was written: nothing to undo.
        recordEvent({
          serverId: id,
          actor,
          type: 'port-change-reverted',
          summary: `${change.attempt} failed because the server could not be stopped. ${change.unchanged}`,
          details: { error: String(err && err.message) },
        });
        throw err;
      }
    }
    // The server is down now: the row takes the new ports (with a pending rebuild,
    // so a panel crash from here leaves an honest state) before the container
    // is replaced. Written only now so no page shows the new port while players
    // are still on the old one.
    db.transaction(() => {
      db.run('UPDATE servers SET pending_recreate = 1 WHERE id = ?', id);
      writePorts(change.after, before);
    });
    let step = 'removing the old container';
    try {
      await containers.removeContainer(id);
      step = 'building the new container';
      await buildContainer(change.after);
      if (running) {
        step = 'starting on the new port';
        await startBuiltContainer(id);
      }
    } catch (err) {
      await putBackOnOldPort(before, { running, change, actor, err, step });
      throw err;
    }
    clearPendingRecreate(change.after);
    change.settled(); // chosen by a person now
    if (running) markStarted(id, actor);
    recordEvent({
      serverId: id,
      actor,
      type: 'config-changed',
      summary: running ? `${change.done}. ${change.restarted || 'The server restarted on it.'}` : `${change.done}.`,
      details: { diff: change.diff },
    });
    logger.info('Changed the ports of a server.', { serverId: id, actor, diff: change.diff, running });
    if (!running) await wake.sync(id); // a sleeping server listens on its new port
    return { server: getServer(id), changed: true, restarted: running };
  } finally {
    release();
  }
}

/**
 * Write the ports of `to`. Its extra port mappings only when this change touches
 * them and nobody saved others meanwhile. The rebuild flag is left as it is:
 * only a successful rebuild may clear it (clearPendingRecreate, which also keeps
 * it for a settings change saved meanwhile).
 * @param {any} to   the row whose ports to write
 * @param {any} from the row those replace
 */
function writePorts(to, from) {
  db.run(
    'UPDATE servers SET port_game = ?, port_rcon = ?, port_bedrock = ? WHERE id = ?',
    to.port_game,
    to.port_rcon,
    to.port_bedrock,
    to.id
  );
  if (to.extra_ports_json === from.extra_ports_json) return;
  db.run(
    'UPDATE servers SET extra_ports_json = ? WHERE id = ? AND extra_ports_json = ?',
    to.extra_ports_json,
    to.id,
    from.extra_ports_json
  );
}

/**
 * A port change failed after the old container was stopped: write the old ports
 * back, rebuild on them, start it again if it was running, and say in history
 * which step failed. The change's own error is what the caller reports; one
 * that happens here is logged.
 */
async function putBackOnOldPort(before, { running, change, actor, err, step }) {
  const id = before.id;
  writePorts(before, change.after);
  try {
    await containers.removeContainer(id).catch(() => {});
    await buildContainer(before);
    clearPendingRecreate(before); // the container matches the row again
    if (running) {
      await startBuiltContainer(id);
      markStarted(id, actor);
    }
  } catch (backErr) {
    logger.warn('A server could not be put back on its old port after a failed port change.', {
      serverId: id,
      port: before.port_game,
      err: serializeError(backErr, { includeStack: false }),
    });
    recordEvent({
      serverId: id,
      actor,
      type: 'port-change-failed',
      summary: `${change.attempt} failed while ${step}, and ${change.backFailed} failed too. Start it from the panel once the cause is fixed.`,
      details: { error: String(err && err.message), backError: String(backErr && backErr.message) },
    });
    return;
  }
  recordEvent({
    serverId: id,
    actor,
    type: 'port-change-reverted',
    summary: `${change.attempt} failed while ${step}, so ${change.back}.`,
    details: { error: String(err && err.message) },
  });
}

/**
 * Move a server to a new game port. RCON follows at game + offset.
 * @param {string} id
 * @param {number} port
 * @param {{ actor?: string, isAdmin?: boolean, restart?: boolean }} [opts]
 */
async function changeGamePortImpl(id, port, { actor = 'system', isAdmin = false, restart = false } = {}) {
  const before = mustGet(id);
  const old = before.port_game;
  const settled = () => pickedPorts.delete(id);
  if (old === port) {
    settled(); // a person confirmed it, so it is theirs now
    return { server: before, changed: false, restarted: false };
  }
  const rcon = port + config.ports.rconOffset;
  const change = {
    after: { ...before, port_game: port, port_rcon: rcon },
    hold: [port, rcon, old, before.port_rcon],
    assertFree: () => assertGamePortFree(port, { exceptServerId: id, isAdmin }),
    attempt: `Game port change to ${port}`,
    unchanged: `It is still on ${old}.`,
    back: `the server is back on ${old}`,
    backFailed: `putting the server back on ${old}`,
    done: `Game port changed from ${old} to ${port}`,
    diff: { portGame: [old, port], portRcon: [before.port_rcon, rcon] },
    settled,
  };
  return changePort(before, change, { actor, restart });
}

/**
 * Give a server a Bedrock port, move it to another one, or take it away (`null`).
 * An extra port mapping on the same number that led to Geyser's default port
 * makes way: the Bedrock port covers it, on TCP as well.
 * @param {string} id
 * @param {number | null} port
 * @param {{ actor?: string, isAdmin?: boolean, restart?: boolean }} [opts]
 */
async function changeBedrockPortImpl(id, port, { actor = 'system', isAdmin = false, restart = false } = {}) {
  const before = mustGet(id);
  const old = before.port_bedrock;
  const settled = () => pickedBedrockPorts.delete(id);
  if (old === port) {
    settled();
    return { server: before, changed: false, restarted: false };
  }
  const extraPorts = withoutBedrockPort(before.extraPorts, port);
  const tookOver = extraPorts.length < before.extraPorts.length;
  const change = {
    after: {
      ...before,
      port_bedrock: port,
      extraPorts,
      extra_ports_json: tookOver ? JSON.stringify(extraPorts) : before.extra_ports_json,
    },
    hold: [port, old].filter((p) => p !== null),
    assertFree: async () => {
      if (port !== null) await portService.assertBedrockPortFree(port, { exceptServerId: id, isAdmin });
    },
    ...bedrockChangeWords(old, port, tookOver),
    diff: { portBedrock: [old, port], ...(tookOver ? { extraPorts: ['(changed)', '(changed)'] } : {}) },
    settled,
  };
  return changePort(before, change, { actor, restart });
}

/** How history tells a Bedrock port that is added, changed, or removed. */
function bedrockChangeWords(old, port, tookOver) {
  if (port === null) {
    return {
      attempt: `Removing Bedrock port ${old}`,
      unchanged: 'It still has the port.',
      back: 'the server still has it',
      backFailed: 'putting the server back',
      done: `Bedrock port ${old} removed`,
      restarted: 'The server restarted.',
    };
  }
  const was = tookOver ? ' in place of the extra port with the same number' : '';
  if (old === null) {
    return {
      attempt: `Adding Bedrock port ${port}`,
      unchanged: 'It still has no Bedrock port.',
      back: 'the server is back as it was',
      backFailed: 'putting the server back',
      done: `Bedrock port ${port} added${was}`,
    };
  }
  return {
    attempt: `Bedrock port change to ${port}`,
    unchanged: `It is still on ${old}.`,
    back: `the server is back on ${old}`,
    backFailed: `putting the server back on ${old}`,
    done: `Bedrock port changed from ${old} to ${port}${was}`,
  };
}

const changeGamePortGuarded = guardOp('port change', changeGamePortImpl);
const changeBedrockPortGuarded = guardOp('port change', changeBedrockPortImpl);

/** A guarded port change with a friendly 409 while another action runs. */
async function orBusy(run) {
  try {
    return await run();
  } catch (err) {
    if (err && err.code === 'BUSY') {
      const busy = httpError(409, 'Another action is running on this server. Try again when it finishes.');
      busy.code = 'BUSY';
      throw busy;
    }
    throw err;
  }
}

const changeGamePort = (id, port, opts = {}) => orBusy(() => changeGamePortGuarded(id, port, opts));
const changeBedrockPort = (id, port, opts = {}) => orBusy(() => changeBedrockPortGuarded(id, port, opts));

/**
 * Delete server: container, DB rows, and (optionally) its data directory and
 * backups. By DEFAULT the whole data directory (world, mods, config) and the
 * backup rows + archive files are LEFT ON DISK — so a deleted server's data is
 * never silently destroyed. Pass `keepWorld: false` and/or `keepBackups: false`
 * to explicitly remove them (the UI makes this an opt-in checkbox).
 */
async function deleteServerImpl(
  id,
  { actor = 'system', keepWorld = true, keepBackups = true, keepPlayerStats = false } = {}
) {
  const server = mustGet(id);
  // Same stop-requested marker as stopServerImpl/recreateServerImpl: the
  // deleted container's `die` must not be read by the watcher as an
  // unrequested crash while the row is still live (the delete transaction
  // below is what tombstones it).
  await wake.switchOff(id); // lets go of its port
  if (!['stopped', 'crashed', 'sleeping'].includes(server.status)) {
    recordEvent({ serverId: id, actor, type: 'stop-requested', summary: 'Stop requested before deleting the server.' });
  }
  await containers.stopContainer(id).catch(() => {});
  await containers.removeContainer(id);
  keepPorts(id);
  // The kept sessions get their players' UUIDs now: the file with them may go below.
  if (keepPlayerStats) await require('../analytics/identity').resolveSessionUuids(id);
  let freedBytes = 0;
  const dir = dataPath('servers', id);
  if (!keepWorld && fs.existsSync(dir)) {
    // Async, not dirSize()/rmSync() - a modded server's world+logs can be tens
    // of GB across tens of thousands of files, and the sync versions block the
    // event loop (every other request, every WebSocket console/stats stream)
    // for the whole walk. fs.promises still runs on the main thread but yields
    // between operations instead of monopolizing it in one long sync call.
    freedBytes = await dirSize(dir);
    try {
      await fsp.rm(dir, { recursive: true, force: true });
    } catch (err) {
      // The itzg container writes files as its own UID (default 1000). When the
      // panel runs as a different host user it can't delete them (EACCES/EPERM);
      // fall back to a root container that removes the directory for us.
      if (err.code === 'EACCES' || err.code === 'EPERM') {
        const image = resolveImage(server);
        await images.ensureImage(image); // same as in ensureOwnership
        await containers.removeDataDir(dir, image);
        await fsp.rm(dir, { recursive: true, force: true }); // no-op if the container cleared it
      } else {
        throw err;
      }
    }
  }

  // Full cleanup cascade - without it schedules keep firing, backups pile up,
  // and server_content rows block library deletions forever.

  // Schedules: disarm the live cron jobs, not just the rows.
  const scheduler = require('./scheduler'); // lazy - avoids a require cycle
  for (const sched of db.all('SELECT id FROM schedules WHERE server_id = ?', id)) {
    try {
      scheduler.deleteSchedule(sched.id, { actor });
    } catch (err) {
      logger.error('Could not delete a schedule while deleting its server.', {
        serverId: id,
        scheduleId: sched.id,
        err: serializeError(err),
      });
    }
  }

  // Backups: DB rows + the files directory (optional - keep them for reuse).
  if (!keepBackups) {
    const backupRows = db.all('SELECT size_bytes FROM backups WHERE server_id = ?', id);
    freedBytes += backupRows.reduce((n, b) => n + (b.size_bytes || 0), 0);
    db.run('DELETE FROM backups WHERE server_id = ?', id);
    // force: true already no-ops on a missing path - no need for an existsSync guard.
    await fsp.rm(dataPath('backups', id), { recursive: true, force: true });
  }

  // Archived logs, event excerpts and inventory snapshots: part of "the
  // server's files" the dialog promises to keep, so they go only with the world.
  if (!keepWorld) await fsp.rm(dataPath('logs', id), { recursive: true, force: true });

  // All row cleanup + the soft-delete flag run in ONE transaction so a mid-cleanup
  // error can't leave a "live" (deleted_at IS NULL) server whose content/backups
  // are already gone - a zombie. Either everything is removed or nothing is.
  const contentIds = db.all('SELECT id FROM server_content WHERE server_id = ?', id).map((r) => r.id);
  const deletedAt = new Date().toISOString();
  if (keepPlayerStats) {
    // Container is gone: no leave lines will arrive, so end open sessions now.
    require('../analytics/ingest').closeAllSessions(id, deletedAt);
  }
  db.transaction(() => {
    db.run("DELETE FROM update_checks WHERE subject_type = 'pack' AND subject_id = ?", id);
    for (const cid of contentIds) {
      db.run("DELETE FROM update_checks WHERE subject_type = 'content' AND subject_id = ?", cid);
    }
    db.run('DELETE FROM server_content WHERE server_id = ?', id);
    db.run('DELETE FROM server_packs WHERE server_id = ?', id);
    db.run('DELETE FROM running_updates WHERE server_id = ?', id);
    db.run('DELETE FROM integrations WHERE server_id = ?', id);
    db.run('DELETE FROM player_events WHERE server_id = ?', id);
    if (!keepPlayerStats) {
      db.run('DELETE FROM player_sessions WHERE server_id = ?', id);
      db.run('DELETE FROM player_stat_snapshots WHERE server_id = ?', id);
    }
    db.run('DELETE FROM crash_reports WHERE server_id = ?', id);
    // Added: these were previously leaked on delete (no FK cascade).
    db.run('DELETE FROM chat_commands WHERE server_id = ?', id);
    db.run('DELETE FROM chat_command_settings WHERE server_id = ?', id);
    db.run('DELETE FROM automations WHERE server_id = ?', id);
    // Escaped: server ids can contain `_`, a LIKE wildcard, so an unescaped
    // pattern could also drop another server's cached sizes.
    db.run(
      "DELETE FROM storage_index WHERE rel_path = ? OR rel_path LIKE ? ESCAPE '\\'",
      `servers/${id}`,
      `servers/${require('../events').escapeLike(id)}/%`
    );
    // Keep the soft-deleted server row itself (history and kept stats reuse its
    // label and per-server permissions).
    db.run(
      "UPDATE servers SET deleted_at = datetime('now'), status = 'stopped', stats_kept = ? WHERE id = ?",
      keepPlayerStats ? 1 : 0,
      id
    );
  });
  const keptParts = [];
  if (keepPlayerStats) keptParts.push('player stats kept');
  if (keepWorld && keepBackups) keptParts.push('files and backups kept on disk');
  else if (keepWorld) keptParts.push('files kept on disk');
  else if (keepBackups) keptParts.push('backups kept');
  recordEvent({
    serverId: id,
    actor,
    type: 'deleted',
    summary: `Server deleted: ${server.display_name}${keptParts.length ? ` (${keptParts.join(', ')})` : ''}.`,
    details: { keepWorld, keepBackups, keepPlayerStats, freedBytes },
  });
  logger.info('Deleted a server.', { serverId: id, actor, keepWorld, keepBackups, keepPlayerStats, freedBytes });
  return { freedBytes };
}

const deleteServer = guardOp('delete', deleteServerImpl);

/**
 * Remove the player stats kept from a deleted server (sessions and stat
 * snapshots) and clear `stats_kept`. 404 when nothing was kept for that id.
 * @param {string} id
 * @param {{ actor?: string }} [opts]
 */
function purgeDeletedServerStats(id, { actor = 'system' } = {}) {
  const kept = db.get(
    'SELECT id, display_name FROM servers WHERE id = ? AND deleted_at IS NOT NULL AND stats_kept = 1',
    id
  );
  if (!kept) throw httpError(404, 'No kept player stats were found for that server.');
  db.transaction(() => {
    db.run('DELETE FROM player_sessions WHERE server_id = ?', id);
    db.run('DELETE FROM player_stat_snapshots WHERE server_id = ?', id);
    db.run('UPDATE servers SET stats_kept = 0 WHERE id = ?', id);
  });
  recordEvent({
    serverId: id,
    actor,
    type: 'config-changed',
    summary: `Kept player stats removed for ${kept.display_name}.`,
  });
  logger.info('Removed kept player stats for a deleted server.', { serverId: id, actor });
}

// A container's healthcheck stays in `starting` for the whole StartPeriod
// (see docker/containers.js healthcheckSpec - 2h), and a hang - as opposed to
// a crash - never fires Docker's die/oom events either. Without a ceiling the
// loop below just kept re-writing 'starting' every poll, with nothing telling
// the user anything was wrong. Past this many ms since last_started_at, flag it
// once as 'stalled' instead. Generous on purpose: a big modpack's mod download +
// world generation can legitimately run long, and the boot-phase detail chip
// (liveCache's statusDetail) already shows real progress underneath this -
// the ceiling only exists for the "no progress being shown at all" case.
const STARTUP_STALL_MS = 10 * 60_000;

/** @type {{ since: number } | null} */
let refreshing = null;
// Hard ceiling on one refresh pass. dockerode has no request timeout (a global
// one would kill the console follow stream), so a hung - not failed - Docker API
// call inside the loop would otherwise leave `refreshing` true forever and wedge
// every future poll. The race clears the guard; a leaked pending promise from
// the truly-hung daemon is harmless and settles when it recovers. 90s > the 60s
// poll interval so a big-but-healthy fleet never trips it.
const REFRESH_MAX_MS = 90_000;
// A pass that hasn't come back after this long never will (a socket that went
// silent), so the next tick starts a new one instead of waiting for it forever.
const REFRESH_STUCK_MS = 10 * 60_000;

/**
 * Refresh cached status for all servers from Docker.
 * @param {object} [opts]
 * @param {boolean} [opts.boot] first run after a panel (re)start - emits a
 *        one-time event for any server that was running before but isn't now
 *        and won't be auto-started, so a host reboot doesn't silently leave
 *        servers down.
 */
async function refreshStatuses({ boot = false } = {}) {
  // The 60s poll and an on-demand call can otherwise overlap and stack their
  // per-server inspect + log-fetch round trips when the daemon is slow.
  if (refreshing && Date.now() - refreshing.since < REFRESH_STUCK_MS) return;
  const pass = { since: Date.now() };
  refreshing = pass;
  let timer;
  // The lock follows the real pass, not the race below: when the timeout wins,
  // the inner pass keeps running against a slow daemon, and releasing the lock
  // then let the next tick stack a second pass on top of it.
  const inner = refreshStatusesInner({ boot }).finally(() => {
    if (refreshing === pass) refreshing = null;
  });
  try {
    await Promise.race([
      inner,
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error(`Status refresh exceeded ${REFRESH_MAX_MS} ms. The Docker daemon may be unresponsive.`)),
          REFRESH_MAX_MS
        );
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Bounded concurrency for the per-server status refresh (each server pays a
// Docker inspect - and for a boot-cross-check a docker logs read). Running them
// one-at-a-time makes the 60s poll N×(daemon latency); overloading with an
// unbounded fan-out could hammer the daemon. A modest pool overlaps the
// round-trips without exhausting sockets.
const STATUS_REFRESH_CONCURRENCY = 8;

/** Whether the history says how this container's last run ended. False for a new container or an end nobody saw. */
function endWasJudged(serverId, info) {
  const ended = info.exists && !info.neverRan ? Date.parse(info.finishedAt) : NaN;
  if (!Number.isFinite(ended)) return false;
  // Docker's clock and the panel's can be a little apart.
  const from = new Date(ended - 30_000).toISOString().slice(0, 19).replace('T', ' ');
  return Boolean(
    db.get(
      `SELECT 1 AS x FROM events WHERE server_id = ? AND type IN ('crashed', 'stopped', 'killed', 'asleep') AND created_at >= ? LIMIT 1`,
      serverId,
      from
    )
  );
}

async function refreshStatusesInner({ boot }) {
  const all = listServers();
  let failed = 0;
  const refreshOne = async (server) => {
    try {
      const info = await containers.inspectStatus(server.id);
      let status = info.exists ? info.status : 'stopped';
      // Docker reports a container healthy only once `mc-health` passes, but it
      // sits in `starting` for the whole (long) StartPeriod before then and a
      // missing/lagging probe would leave it there. When the panel still thinks
      // this server is starting, cross-check the log for 'Done (' and apply the
      // stall ceiling. Also re-check a server already flagged 'stalled' so it
      // can recover to 'running' once 'Done (' finally shows up.
      const stillBooting =
        info.exists && (info.status === 'starting' || (info.status === 'running' && info.health == null));
      if ((server.status === 'starting' || server.status === 'stalled') && stillBooting) {
        const startedMs = Date.parse(String(server.last_started_at || '').replace(' ', 'T') + 'Z');
        const elapsedMs = Number.isFinite(startedMs) ? Date.now() - startedMs : Infinity;
        if (elapsedMs > 2 * 60_000) {
          // Scope the log read to THIS boot: a normal stop->start reuses the
          // container, so `docker logs` still holds the previous run's "Done ("
          // line, which would otherwise flip a still-booting server straight to
          // 'running' and suppress stall detection.
          const tail = await fetchLogs(server.id, {
            tail: 120,
            since: Number.isFinite(startedMs) ? Math.floor(startedMs / 1000) - 5 : undefined,
          }).catch(() => '');
          if (/Done \(/.test(tail)) {
            status = 'running';
          } else if (elapsedMs > STARTUP_STALL_MS) {
            status = 'stalled';
            if (server.status !== 'stalled') {
              // Run the same fatal-error matcher the crash path uses - a hung
              // boot is often a config error (EULA, wrong Java, port clash)
              // that will never resolve itself, and the diagnosis says what to fix.
              const { diagnoseFatal } = require('../docker/watcher');
              const diag = diagnoseFatal(tail);
              recordEvent({
                serverId: server.id,
                type: 'startup-stalled',
                summary: diag
                  ? `Startup stalled after ${Math.round(elapsedMs / 60_000)} min: ${diag.summary}`
                  : `Still starting after ${Math.round(elapsedMs / 60_000)} minutes with no "Done" in the logs. Check the console for what's blocking it.`,
                details: { elapsedMs, diagnosis: diag ? diag.key : null },
                logExcerpt: tail || null,
              });
            }
          } else {
            status = 'starting';
          }
        } else {
          status = 'starting';
        }
      }

      // It fell asleep while the panel was down, or the event got lost.
      const wasUp = ['running', 'starting', 'unhealthy', 'stalled'].includes(server.status);
      if (wasUp && ['stopped', 'crashed'].includes(status)) {
        const cleanExit = info.exists && [0, 130, 143].includes(info.exitCode);
        if (cleanExit && (await wake.fellAsleep(server.id))) return;
      }
      status = wake.restingStatus(server.id, status);

      // Host reboot / crash while the panel was down: the DB still says this
      // server was up, but its container isn't running now and nothing will
      // bring it back. Say so once instead of silently flipping the row to
      // 'stopped'. Suppress it when the boot sequence WILL bring it back -
      // either auto_start, or auto_restart on a crashed server - so the alert
      // never contradicts what the panel is about to do.
      const bootWillStart =
        server.auto_start ||
        (wantsCrashRestart(server, status) && !require('../docker/watcher').inCrashLoopBackoff(server.id));
      if (
        boot &&
        !bootWillStart &&
        !server.stay_off &&
        ['running', 'starting', 'unhealthy', 'stalled'].includes(server.status) &&
        ['stopped', 'crashed'].includes(status)
      ) {
        recordEvent({
          serverId: server.id,
          type: 'offline-after-restart',
          summary: `Server was ${server.status} before the panel restarted and is now ${status}. It was not auto-started; start it from the panel when ready.`,
        });
      }

      // How a run ended was judged when it ended. The exit code alone can't tell a
      // start that failed (often 0) or a stop that was asked for (143, 137).
      const over = ['stopped', 'crashed'];
      if (over.includes(server.status) && over.includes(status) && endWasJudged(server.id, info)) {
        status = server.status;
      } else if (server.stay_off && status === 'crashed') {
        status = 'stopped'; // the exit code of a stop that nobody saw the end of
      }
      // It runs although it was turned off: the stop never arrived, or it was started from outside.
      if (boot && server.stay_off && info.exists && !over.includes(info.status)) setStayOff(server.id, false);

      // Only over the status this pass started from: a server that was started, woken or
      // stopped while Docker answered has a newer one.
      if (status !== server.status)
        db.run('UPDATE servers SET status = ? WHERE id = ? AND status = ?', status, server.id, server.status);
    } catch (err) {
      failed += 1;
      logger.debug('Skipped a server while refreshing status.', {
        serverId: server.id,
        err: serializeError(err, { includeStack: false }),
      });
    }
  };
  let i = 0;
  const workers = Array.from({ length: Math.min(STATUS_REFRESH_CONCURRENCY, all.length) }, async () => {
    while (i < all.length) {
      const server = all[i];
      i += 1; // sync claim, safe across the pool
      await refreshOne(server);
    }
  });
  await Promise.all(workers);
  if (failed > 0) {
    logger.warn('Some servers could not be refreshed; the Docker daemon may be offline.', {
      failed,
      total: all.length,
    });
  }
}

function mustGet(id) {
  const server = getServer(id);
  if (!server) throw httpError(404, 'Server not found.');
  return server;
}

/**
 * Parse server.properties text into a key→value map. Values may contain `=`,
 * so the first `=` on a line is the delimiter; blank/comment lines are skipped.
 */
function parseProperties(text) {
  const props = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    props.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return props;
}

/**
 * Remove specific env vars when the panel takes over the behavior they control
 * directly (e.g. the whitelist toggle clearing image-managed whitelist
 * provisioning). Sets pending_recreate when anything was removed, because the
 * container must be recreated for the env change to take effect.
 * @returns {{ removed: string[], rebuildNeeded: boolean }}
 */
function unsetEnvKeys(serverId, envKeys, { actor = 'system' } = {}) {
  const server = getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  const removed = [];
  for (const key of envKeys) {
    if (key && Object.prototype.hasOwnProperty.call(server.env, key)) {
      delete server.env[key];
      removed.push(key);
    }
  }
  if (!removed.length) return { removed, rebuildNeeded: false };
  db.run('UPDATE servers SET env_json = ?, pending_recreate = 1 WHERE id = ?', JSON.stringify(server.env), serverId);
  recordEvent({
    serverId,
    actor,
    type: 'config-changed',
    summary: `Removed the ${removed.join(', ')} environment ${removed.length === 1 ? 'variable' : 'variables'} so the server.properties edit sticks. The server rebuilds on the next restart.`,
    details: { removed, rebuildNeeded: true },
  });
  return { removed, rebuildNeeded: true };
}

/**
 * Un-set the env var(s) behind the given server.properties key(s) so the on-
 * disk property - which something just changed directly - wins instead of the
 * env (the itzg image re-applies env on every start). Sets pending_recreate so
 * the container is actually rebuilt, which is what drops the env var.
 * @returns {{ removed: string[], rebuildNeeded: boolean }}
 */
function unlockPropertyEnv(serverId, propKeys, { actor = 'system' } = {}) {
  const envKeys = propKeys.map((prop) => propEnvMap.get(prop)).filter(Boolean);
  return unsetEnvKeys(serverId, envKeys, { actor });
}

/**
 * THE single choke point for writing server.properties: atomically replaces the
 * file (tmp + rename) and un-sets the env var for every property whose value
 * changed (see unlockPropertyEnv). Callers that edit properties without this
 * (difficulty RCON, World Controls, whitelist toggle, Files editor) reintroduce
 * the revert-on-restart bug.
 * @returns {{ rebuildNeeded: boolean, unlocked: string[] }}
 */
function writeServerProperties(serverId, content, { actor = 'system' } = {}) {
  if (!getServer(serverId)) throw httpError(404, 'Server not found.');
  let oldText = '';
  try {
    oldText = fs.readFileSync(dataPath('servers', serverId, 'server.properties'), 'utf8');
  } catch {
    /* fresh server - nothing to diff against */
  }
  const oldProps = parseProperties(oldText);
  const newProps = parseProperties(content);
  const changed = [...newProps.keys()].filter((key) => newProps.get(key) !== oldProps.get(key));
  fs.mkdirSync(dataPath('servers', serverId), { recursive: true });
  const tmp = dataPath('servers', serverId, 'server.properties.tmp');
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, dataPath('servers', serverId, 'server.properties'));
  const { removed, rebuildNeeded } = unlockPropertyEnv(serverId, changed, { actor });
  return { rebuildNeeded, unlocked: removed };
}

/**
 * Take keys out of server.properties, so the server uses its own default for
 * each (Minecraft writes the default back on its next start). Every other line
 * is kept byte for byte. Through writeServerProperties like every writer.
 * @param {string} serverId
 * @param {string[]} keys
 * @param {{ actor?: string }} [opts]
 * @returns {string[]} the keys that were in the file and are gone now
 */
function removeServerProperties(serverId, keys, { actor = 'system' } = {}) {
  let text;
  try {
    text = fs.readFileSync(dataPath('servers', serverId, 'server.properties'), 'utf8');
  } catch {
    return []; // no file yet: nothing to take out
  }
  const drop = new Set(keys);
  const removed = new Set();
  const kept = text.split(/(?<=\n)/).filter((line) => {
    const eq = line.indexOf('=');
    const key = eq > 0 ? line.slice(0, eq).trim() : '';
    if (!drop.has(key)) return true;
    removed.add(key);
    return false;
  });
  if (!removed.size) return [];
  writeServerProperties(serverId, kept.join(''), { actor });
  return [...removed];
}

/**
 * Set ONE server.properties key (replace in place, or append when absent) via
 * writeServerProperties, so single-key writers (World Controls PvP, the
 * difficulty quick action, the whitelist toggle) share the choke point instead
 * of each carrying its own read/replace/rename plus a separate env unlock.
 * `baseText` replaces the on-disk file as the starting point: a caller that
 * knows the file was just rewritten behind the panel's back (Minecraft saves
 * server.properties itself on `whitelist on/off`) passes the snapshot it took
 * beforehand, so the panel's own edits survive and only `key` changes.
 * @returns {{ rebuildNeeded: boolean, unlocked: string[] }}
 */
function setServerProperty(serverId, key, value, { actor = 'system', baseText } = {}) {
  if (!getServer(serverId)) throw httpError(404, 'Server not found.');
  let text = '';
  try {
    text = baseText ?? fs.readFileSync(dataPath('servers', serverId, 'server.properties'), 'utf8');
  } catch {
    /* fresh server - create the file */
  }
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=.*$`, 'm');
  if (re.test(text)) text = text.replace(re, () => line);
  else text += `${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`;
  return writeServerProperties(serverId, text, { actor });
}

/**
 * Set (or clear, when blank) the per-server console label used to prefix
 * panel-run console actions in-game. Strips control chars and § codes.
 * @returns {string} the sanitized label ('' when cleared)
 */
function setConsoleLabel(id, label) {
  const clean = String(label || '')
    .replace(/[\r\n\x00-\x1f\x7f§]/g, '')
    .trim()
    .slice(0, 48);
  db.run('UPDATE servers SET console_label = ? WHERE id = ?', clean || null, id);
  return clean;
}

module.exports = {
  listServers,
  getServer,
  createServer,
  updateServer,
  changeGamePort,
  changeBedrockPort,
  summarizeServerChanges,
  deleteServer,
  purgeDeletedServerStats,
  startServer,
  stopServer,
  restartServer,
  killServer,
  setStayOff,
  wantsCrashRestart,
  recreateServer,
  assertCanRebuild,
  assertCanStartAgain,
  // Unguarded stop, for callers that have ALREADY taken the shared per-server
  // op lock themselves (e.g. backups.restoreBackup, guarded under 'restore')
  // and would otherwise deadlock calling the guarded `stopServer` reentrantly.
  // Do not call this from anywhere that hasn't already acquired that lock.
  stopServerUnguarded: stopServerImpl,
  refreshStatuses,
  assembleEnv,
  resolveImage,
  ensureOwnership,
  dirSize,
  setConsoleLabel,
  previewCreateSpec,
  previewServerSpec,
  parseProperties,
  writeServerProperties,
  setServerProperty,
  removeServerProperties,
  unlockPropertyEnv,
  unsetEnvKeys,
};
