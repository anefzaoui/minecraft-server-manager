// @ts-nocheck - dynamic Docker/NBT/HTTP-JSON interop; not yet under checkJs (incremental typing).
'use strict';

// Container lifecycle for managed Minecraft servers. All containers are
// labeled msm.id=<serverId> and named msm-<serverId>.

const path = require('node:path');
const connect = require('./connect');
const { toHostPath } = require('./hostPath');
const { ensureNetwork } = require('./networks');
const db = require('../db');
const config = require('../config');
const { bedrockContainerPort } = require('../utils/bedrockPort');
const httpError = require('../utils/httpError');
const logger = require('../logger')(path.basename(__filename));

const LABEL = 'msm.id';
const GAME_PORT = '25565';
const RCON_PORT = '25575';

function containerName(serverId) {
  return `msm-${serverId}`;
}

/**
 * One bind-mount string. Volume options are comma-joined (`ro,z`): Podman
 * splits a bind on colons into path components first, so `host:ctr:ro:Z`
 * parses as a malformed four-part bind, not "read-only plus relabel".
 */
function bindString(hostPath, containerPath, { ro = false, label = '' } = {}) {
  const opts = [];
  if (ro) opts.push('ro');
  if (label) opts.push(label);
  return `${hostPath}:${containerPath}${opts.length ? `:${opts.join(',')}` : ''}`;
}

/**
 * Binds for a server container. Under Podman + SELinux enforcing the /data
 * bind carries the SHARED `:z` label or the server process cannot write to the
 * host data dir. Shared, not private `:Z`: the throwaway cleanup/chown
 * containers mount the same tree, and a private label would relabel it for one
 * container and lock the others out. Extra binds are admin-chosen host paths
 * that may back anything else on the host - never relabel them; the admin
 * applies their own labels when needed (see docs/podman.md).
 */
function serverBinds(hostDataDir, extraBinds, podman) {
  return [
    bindString(hostDataDir, '/data', { label: podman ? 'z' : '' }),
    ...(extraBinds || []).map((b) => bindString(b.hostPath, b.containerPath, { ro: b.mode === 'ro' })),
  ];
}

/**
 * Host port bindings for a server container. The player-facing ports (game and Bedrock, both
 * TCP+UDP, and extra ports marked `public` - the ones an admin added) are published on `gameBindHost` when
 * one is set (GAME_BIND_HOST); RCON and BlueMap's port never are, so they keep the daemon's default
 * address. Without a HostIp, Docker uses the daemon default: 0.0.0.0, or "ip" from daemon.json.
 * An extra port on the Bedrock port's own number is left out: that port already covers it, and Docker
 * refuses to start a container that claims one host port twice.
 * @param {{game: number, rcon: number, bedrock?: number|null}} ports
 * @param {Array<{container: string, host: number, public?: boolean}>} [extraPorts]
 * @param {string} [gameBindHost]
 */
function portBindings(ports, extraPorts = [], gameBindHost = config.ports.gameBindHost) {
  const player = (port) => [
    gameBindHost ? { HostIp: gameBindHost, HostPort: String(port) } : { HostPort: String(port) },
  ];
  /** @type {Record<string, Array<{HostIp?: string, HostPort: string}>>} */
  const bindings = {
    [`${GAME_PORT}/tcp`]: player(ports.game),
    [`${GAME_PORT}/udp`]: player(ports.game), // query protocol shares the game port
    [`${RCON_PORT}/tcp`]: [{ HostPort: String(ports.rcon) }],
  };
  const bedrockKeys = ports.bedrock ? bedrockPortKeys(ports.bedrock) : [];
  for (const key of bedrockKeys) bindings[key] = player(ports.bedrock);
  // BlueMap's web server + user-defined extras - [{container: '8100/tcp', host: 8123, public?: true}]
  for (const extra of extraPorts || []) {
    if (ports.bedrock && extra.host === ports.bedrock) continue;
    const binding = extra.public ? player(extra.host) : [{ HostPort: String(extra.host) }];
    // A second host port that leads to where Geyser listens is added, never put in its place.
    bindings[extra.container] = bedrockKeys.includes(extra.container)
      ? [...bindings[extra.container], ...binding]
      : binding;
  }
  return bindings;
}

/** The container-side keys of a Bedrock port: players find the server over TCP and play over UDP. */
function bedrockPortKeys(hostPort) {
  return ['tcp', 'udp'].map((protocol) => `${bedrockContainerPort(hostPort)}/${protocol}`);
}

/**
 * Create (but do not start) a container for a server.
 * @param {object} spec
 * @param {string} spec.serverId
 * @param {string} spec.image            e.g. itzg/minecraft-server:java21
 * @param {object} spec.env              flat { KEY: 'value' }
 * @param {string} spec.dataDir          absolute panel-local data dir, re-rooted to the host and bind-mounted to /data
 * @param {object} spec.ports            { game, rcon, bedrock? } host ports
 * @param {object} spec.resources        { memoryMb, swapMb, cpus }
 * @param {string} [spec.containerName]  Docker container name override; default `msm-<serverId>`
 * @param {string} [spec.networkName]    host Docker network to attach to; created if it does not exist; default bridge
 * @param {Array}  [spec.extraBinds]     [{hostPath, containerPath, mode: 'rw'|'ro'}] - RAW host paths, not re-rooted
 */
async function createContainer(spec) {
  const docker = connect.getDocker();
  const podman = await connect.isPodmanDaemon();
  const bindings = portBindings(spec.ports, spec.extraPorts);
  const exposed = Object.fromEntries(Object.keys(bindings).map((key) => [key, {}]));

  const memoryBytes = Math.round(spec.resources.memoryMb * 1024 * 1024);
  const swapBytes = memoryBytes + Math.round((spec.resources.swapMb || 0) * 1024 * 1024);

  // Extra binds are already HOST paths (the admin types the real host
  // location), unlike dataDir which is panel-local and must be re-rooted -
  // running them through toHostPath would reject anything outside DATA_DIR,
  // which is the entire point of this escape hatch.
  const hostConfig = {
    Binds: serverBinds(toHostPath(spec.dataDir), spec.extraBinds, podman),
    PortBindings: bindings,
    Memory: memoryBytes,
    MemorySwap: swapBytes,
    NanoCpus: spec.resources.cpus ? Math.round(spec.resources.cpus * 1e9) : 0,
    RestartPolicy: { Name: 'no' }, // the panel owns restarts (crash backoff, quota stops)
  };
  if (spec.networkName) {
    const created = await ensureNetwork(spec.networkName);
    if (created) logger.info('Created a Docker network.', { networkName: spec.networkName, serverId: spec.serverId });
    hostConfig.NetworkMode = spec.networkName;
  }

  const container = await docker.createContainer({
    name: spec.containerName || containerName(spec.serverId),
    Image: spec.image,
    Env: Object.entries(spec.env).map(([k, v]) => `${k}=${v}`),
    Labels: { [LABEL]: spec.serverId, 'msm.managed': 'true' },
    ExposedPorts: exposed,
    Tty: false,
    OpenStdin: false,
    Healthcheck: healthcheckSpec(),
    HostConfig: hostConfig,
  });
  return container.id;
}

/**
 * Explicit container healthcheck. Without one, `docker inspect` reports a
 * container as running the instant its process starts - long before the
 * Minecraft server accepts players - which is why the panel otherwise has to
 * scrape "Done (" out of the logs to tell those two states apart.
 *
 * `mc-health` is bundled in the itzg image and is the same probe its own
 * Dockerfile uses: it knows the real game/RCON port and is auto-pause aware
 * (reports healthy while the process is intentionally frozen), so it never
 * wakes a paused server or false-flags one.
 *
 * StartPeriod is deliberately long (2h): a large modpack's first boot
 * (server-pack download + world generation) can legitimately run 30-60 min,
 * and while the start period is active a failing probe keeps health at
 * `starting`, never `unhealthy`. The panel's own STARTUP_STALL_MS ceiling
 * (services/servers.js) is what surfaces a boot that has genuinely wedged.
 * Once the server is up, a probe that then starts failing for Retries in a row
 * flips it to `unhealthy` - a "running process, dead server" signal the panel
 * previously had no way to detect.
 */
function healthcheckSpec() {
  return {
    Test: ['CMD-SHELL', 'mc-health'],
    Interval: 30 * 1e9,
    Timeout: 10 * 1e9,
    Retries: 3,
    StartPeriod: 2 * 3600 * 1e9,
  };
}

/**
 * Resolve the Docker reference for a server: its stored container_id when one
 * exists, else the configured/derived name. container_id is only written once
 * a container has actually been created (createServer/recreateServerImpl) and
 * only changes when a NEW container is created - unlike container_name, which
 * a config-save (PATCH /api/servers/:id) can update immediately while the real
 * container still exists, unrenamed, under the old name until the pending
 * recreate actually runs. Resolving by ID keeps every lookup pointed at the
 * real container through that window instead of 404ing against a name that
 * isn't real yet.
 */
function containerRef(serverId) {
  const row = db.get('SELECT container_id, container_name FROM servers WHERE id = ?', serverId);
  if (row && row.container_id) return row.container_id;
  return (row && row.container_name) || containerName(serverId);
}

function getContainer(serverId) {
  return connect.getDocker().getContainer(containerRef(serverId));
}

/**
 * Remove a container by NAME if - and only if - it carries our msm.id label
 * for this exact serverId. Used to self-heal a 409 name conflict on create:
 * if the panel process crashes between a recreate's createContainer
 * succeeding and its DB write landing, the DB is left pointing at the
 * removed old container_id while Docker still holds the just-created
 * container under the target name - the next recreate attempt would
 * otherwise hit a permanent 409 on that name with no automatic recovery.
 * Verifying the label first means this can never remove an unrelated
 * container that happens to occupy the same name.
 */
async function removeStaleNameConflict(name, serverId) {
  const docker = connect.getDocker();
  try {
    const info = await docker.getContainer(name).inspect();
    const labels = (info.Config && info.Config.Labels) || {};
    if (labels[LABEL] !== serverId) return false;
    await docker.getContainer(name).remove({ force: true });
    return true;
  } catch (err) {
    if (err.statusCode === 404) return false;
    throw err;
  }
}

/**
 * Whether `name` belongs to a container that is NOT this server's (one without
 * its msm.id label). Its own orphan doesn't count: a rebuild removes that.
 */
async function nameTakenByOther(name, serverId) {
  try {
    const info = await connect.getDocker().getContainer(name).inspect();
    const labels = (info.Config && info.Config.Labels) || {};
    return labels[LABEL] !== serverId;
  } catch (err) {
    if (err.statusCode === 404) return false;
    throw err;
  }
}

/** Inspect → panel status. Returns { status, health, exitCode, startedAt, pid }. */
/** What a container was built to publish on this machine, as "port/protocol". */
function publishedOn(info) {
  return Object.entries((info.HostConfig && info.HostConfig.PortBindings) || {}).flatMap(([key, binds]) =>
    (binds || []).flatMap(hostPortsOf).map((port) => `${port}/${key.split('/')[1]}`)
  );
}

async function inspectStatus(serverId) {
  try {
    const info = await getContainer(serverId).inspect();
    const s = info.State;
    const health = s.Health ? s.Health.Status : null; // starting | healthy | unhealthy
    let status;
    if (s.Running) {
      if (health === 'starting') status = 'starting';
      else if (health === 'unhealthy') status = 'unhealthy';
      else status = 'running';
    } else if (s.Status === 'created') {
      status = 'stopped';
    } else {
      status = s.ExitCode === 0 ? 'stopped' : 'crashed';
    }
    return {
      exists: true,
      status,
      health,
      neverRan: s.Status === 'created',
      exitCode: s.Running ? null : s.ExitCode,
      startedAt: s.Running ? s.StartedAt : null,
      lastStartedAt: s.StartedAt || null, // also once it is off: where its last boot begins in the log
      finishedAt: s.FinishedAt,
      oomKilled: Boolean(s.OOMKilled),
      containerId: info.Id,
      imageId: info.Image,
      hostPorts: publishedOn(info),
    };
  } catch (err) {
    if (err.statusCode === 404) return { exists: false, status: 'stopped' };
    throw err;
  }
}

async function startContainer(serverId) {
  await getContainer(serverId).start();
}

/**
 * Graceful stop: send `stop` over rcon-cli inside the container (no password
 * needed via exec), then wait; fall back to docker stop with a generous grace
 * period so the world always saves.
 */
async function stopContainer(serverId, { graceSeconds = 90 } = {}) {
  const container = getContainer(serverId);
  try {
    // Send the in-game `stop` (saves the world). execCapture reads + destroys the
    // exec stream and has a timeout, so we don't leak a hijacked connection here.
    await execCapture(serverId, ['rcon-cli', 'stop'], { timeoutMs: 15000 }).catch(() => {});
    // Wait for the container to exit on its own after the stop command.
    await Promise.race([container.wait(), new Promise((resolve) => setTimeout(resolve, graceSeconds * 1000).unref())]);
  } catch {
    // rcon unavailable (early boot, crashed loop) - fall through to docker stop
  }
  const info = await inspectStatus(serverId);
  if (info.exists && (info.status === 'running' || info.status === 'starting' || info.status === 'unhealthy')) {
    try {
      await container.stop({ t: graceSeconds });
    } catch (err) {
      // 304 = already stopped between the inspect above and here; 404 = gone.
      if (err.statusCode !== 304 && err.statusCode !== 404) throw err;
    }
  }
  // Never report a stop as done without confirming it: a wedged daemon can let
  // `stop` return/throw without the container actually exiting, and callers
  // (stopServerImpl) would then record "stopped gracefully" over a live world.
  const final = await inspectStatus(serverId).catch(() => ({ exists: false }));
  if (final.exists && ['running', 'starting', 'unhealthy'].includes(final.status)) {
    throw new Error('The server did not stop in time. Try Force stop, or check that Docker is running.');
  }
}

async function killContainer(serverId) {
  try {
    await getContainer(serverId).kill();
  } catch (err) {
    if (err.statusCode !== 404 && err.statusCode !== 409) throw err; // 409 = not running
  }
}

async function removeContainer(serverId) {
  try {
    await getContainer(serverId).remove({ force: true });
  } catch (err) {
    if (err.statusCode !== 404) throw err;
  }
}

/**
 * Run a command via docker exec and capture its raw output (+ exit code on
 * request). A timeout guards against a hung exec (unresponsive/deadlocked JVM)
 * leaving the hijacked stream + connection open forever - critical because
 * liveCache fires this on an interval and hung calls would otherwise stack
 * without bound.
 */
/** Reject `promise` once `deadline` (epoch ms) passes; a late settle is ignored
 *  except that a late stream is destroyed so it cannot leak a hijacked socket. */
function withDeadline(promise, deadline, label) {
  const left = deadline - Date.now();
  if (left <= 0) return Promise.reject(new Error(`exec timed out before it started: ${label}`));
  let timer;
  return Promise.race([
    promise.then(
      (v) => {
        clearTimeout(timer);
        return v;
      },
      (e) => {
        clearTimeout(timer);
        throw e;
      }
    ),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`exec timed out after ${left}ms: ${label}`));
        // If the daemon eventually answers, drop whatever it hands us.
        promise.then((v) => v && typeof v.destroy === 'function' && v.destroy()).catch(() => {});
      }, left);
      timer.unref?.();
    }),
  ]);
}

async function execRaw(serverId, cmd, { timeoutMs = 15000, wantExitCode = false } = {}) {
  // ONE deadline for the whole call: creating the exec and starting it are
  // daemon round trips too, and a wedged Docker daemon (seen live under an
  // overloaded VM) can hang either of them for minutes - which hung the HTTP
  // request that triggered the command. The timeout below only covered the
  // output stream.
  const deadline = Date.now() + timeoutMs;
  const label = cmd.join(' ');
  const container = getContainer(serverId);
  const exec = await withDeadline(
    container.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true }),
    deadline,
    label
  );
  const stream = await withDeadline(exec.start({}), deadline, label);
  const stdout = await new Promise((resolve, reject) => {
    const chunks = [];
    // Demux the Docker stream framing (8-byte headers).
    const out = { write: (b) => chunks.push(b) };
    connect.getDocker().modem.demuxStream(stream, out, out);
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        stream.destroy();
      } catch {
        /* already gone */
      }
      fn(arg);
    };
    const timer = setTimeout(
      () => finish(reject, new Error(`exec timed out after ${timeoutMs}ms: ${label}`)),
      Math.max(1, deadline - Date.now())
    );
    timer.unref?.();
    stream.on('end', () => finish(resolve, Buffer.concat(chunks).toString('utf8')));
    stream.on('error', (err) => finish(reject, err));
  });
  // The inspect is a second daemon round trip, opted into by the callers that
  // read the code - everyone else skips both its cost and its failure modes. It must never hang past the timeout contract above, and it must
  // never fail a command whose output was already captured: the exit code is
  // best-effort, and null means "unknown" (callers already treat non-zero and
  // unknown the same, as "not a confirmed success").
  let exitCode = null;
  if (wantExitCode) {
    try {
      const inspected = await Promise.race([
        exec.inspect(),
        new Promise((resolve) => setTimeout(resolve, Math.max(1, deadline - Date.now()), null).unref?.()),
      ]);
      if (inspected && typeof inspected.ExitCode === 'number') exitCode = inspected.ExitCode;
    } catch {
      /* exit code stays unknown */
    }
  }
  return { stdout, exitCode };
}

/**
 * Run a command via docker exec and capture its output. An rcon-cli that could
 * not reach the server prints that and exits non-zero while the exec itself
 * succeeds: that is a failure here, or a backup would believe it paused saves.
 * An unknown exit code is no proof of one, so the output is returned.
 */
async function execCapture(serverId, cmd, opts = {}) {
  const isRcon = cmd[0] === 'rcon-cli';
  const { stdout, exitCode } = await execRaw(serverId, cmd, { ...opts, wantExitCode: isRcon });
  if (isRcon && exitCode) {
    throw httpError(503, "The server's console did not answer. If it is still starting, try again in a moment.");
  }
  return stdout;
}

/**
 * Like execCapture, but also resolves the command's exit code so callers can
 * tell "ran successfully but printed something unexpected" apart from "the
 * command itself failed" (e.g. rcon-cli exits non-zero and prints a connection
 * error to stderr when RCON isn't listening yet - docker exec itself still
 * succeeds since the container process is running). The code is best-effort:
 * `exitCode` is null when the daemon didn't answer the inspect in time, which
 * callers must treat as "not a confirmed success", never as an error.
 */
async function execCaptureChecked(serverId, cmd, opts = {}) {
  return execRaw(serverId, cmd, { ...opts, wantExitCode: true });
}

/**
 * Delete a server's data directory using a throwaway root container.
 *
 * The itzg image writes world/mod files as its own UID (default 1000). When the
 * panel process runs as a different host user it can't remove them - `rm` fails
 * with EACCES. Root inside a container can delete files of any UID, so we mount
 * the PARENT directory and remove the target by name. `Cmd: []` is required so
 * the image's default CMD isn't appended as extra arguments to our entrypoint.
 */
async function removeDataDir(dir, image) {
  const docker = connect.getDocker();
  const podman = await connect.isPodmanDaemon();
  const parent = path.dirname(dir);
  const base = path.basename(dir);
  const container = await docker.createContainer({
    Image: image,
    Entrypoint: ['rm', '-rf', `/work/${base}`],
    Cmd: [],
    User: '0:0',
    Labels: { 'msm.managed': 'true', 'msm.role': 'cleanup' },
    // The PARENT is mounted (not the dir itself) because rm must remove the
    // directory entry too; a bind of the dir alone would leave a busy mount
    // point behind. Shared `:z`, never private `:Z`: the parent holds EVERY
    // server's data dir, and a private relabel would cut running servers off
    // from their own worlds. The shared label is what server containers use.
    HostConfig: {
      Binds: [bindString(toHostPath(parent), '/work', { label: podman ? 'z' : '' })],
      AutoRemove: false,
      NetworkMode: 'none',
    },
  });
  try {
    await container.start();
    const res = await container.wait(); // rm exits 0 on success
    if (res && res.StatusCode !== 0) {
      throw new Error(`cleanup container exited ${res.StatusCode} while removing ${base}`);
    }
  } finally {
    await container.remove({ force: true }).catch(() => {});
  }
}

/**
 * Chown a server's data directory to uid:gid using a throwaway root container.
 * Migrates servers whose files the container wrote under its old default uid so
 * the panel (running as uid:gid) can manage them. Binds only THIS server's dir
 * (chown needs no parent access), so the shared :z label touches one world
 * instead of the whole servers/ tree; `Cmd: []` clears the image's default CMD
 * (see removeDataDir).
 */
async function chownDataDir(dir, image, uid, gid) {
  const docker = connect.getDocker();
  const podman = await connect.isPodmanDaemon();
  const container = await docker.createContainer({
    Image: image,
    Entrypoint: ['chown', '-R', `${uid}:${gid}`, '/work'],
    Cmd: [],
    User: '0:0',
    Labels: { 'msm.managed': 'true', 'msm.role': 'chown' },
    HostConfig: {
      Binds: [bindString(toHostPath(dir), '/work', { label: podman ? 'z' : '' })],
      AutoRemove: false,
      NetworkMode: 'none',
    },
  });
  try {
    await container.start();
    const res = await container.wait();
    if (res && res.StatusCode !== 0) {
      throw new Error(`chown container exited ${res.StatusCode} for ${path.basename(dir)}`);
    }
  } finally {
    await container.remove({ force: true }).catch(() => {});
  }
}

/** Stopped containers are inspected this many at a time. */
const INSPECT_CONCURRENCY = 8;

/** `promise`'s value, or `fallback` once `ms` passes (or on rejection). */
function within(promise, ms, fallback) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    timer.unref();
  });
  return Promise.race([promise.catch(() => fallback), late]).finally(() => clearTimeout(timer));
}

/** Host ports in a binding's HostPort: "25565", or a "25565-25570" range. */
function hostPortsOf(binding) {
  const m = /^(\d+)(?:-(\d+))?$/.exec(String((binding && binding.HostPort) || ''));
  if (!m) return [];
  const from = Number(m[1]);
  const to = Math.min(Number(m[2] || m[1]), from + 1024); // a sane cap on a giant range
  const out = [];
  for (let p = from; p <= to; p++) if (p > 0 && p <= 65535) out.push(p);
  return out;
}

/**
 * Host ports published by any container on the daemon, managed or not, except
 * `exceptServerId`'s own and `exceptContainerId`. When the panel itself runs in a container, an OS bind
 * probe only sees the panel's own network namespace, so this is its one view of
 * ports held by sibling containers. Running containers report live bindings in
 * the list itself; a stopped one reports none, so each is inspected for the
 * bindings it will claim on start. Managed ones are inspected too: an `msm.id`
 * label alone doesn't mean THIS panel's DB knows the server (another install, a
 * restored DB). Throws only when the list itself fails or misses the deadline;
 * inspections are best-effort within what is left of it, so a slow one costs
 * its own ports, never the running containers' ones already collected.
 * @param {{ exceptServerId?: string, exceptContainerId?: string, deadlineMs?: number }} [opts]
 * @returns {Promise<Set<number>>}
 */
async function publishedHostPorts({ exceptServerId, exceptContainerId, deadlineMs = 2500 } = {}) {
  const docker = connect.getDocker();
  const deadline = Date.now() + deadlineMs;
  // At the deadline, cancel whatever is still in flight rather than leave
  // requests hanging on a wedged daemon; within() stops the waiting.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), deadlineMs);
  timer.unref();
  try {
    return await collectPublishedPorts(docker, {
      exceptServerId,
      exceptContainerId,
      deadline,
      abortSignal: abort.signal,
    });
  } finally {
    clearTimeout(timer);
    // Whatever is still in flight when we return - including when the wait gave
    // up a moment before the timer - is cancelled, never left hanging.
    abort.abort();
  }
}

/**
 * Whether a running container publishes this port on TCP. False when Docker
 * doesn't answer in time: the caller's own probe still counts.
 * @param {number} port
 */
async function tcpPortPublished(port, deadlineMs = 2500) {
  const list = await within(connect.getDocker().listContainers(), deadlineMs, []);
  return list.some((c) => (c.Ports || []).some((p) => p.PublicPort === port && p.Type === 'tcp'));
}

async function collectPublishedPorts(docker, { exceptServerId, exceptContainerId, deadline, abortSignal }) {
  const list = await within(docker.listContainers({ all: true, abortSignal }), deadline - Date.now(), null);
  if (!list) throw new Error('Docker did not list its containers in time.');
  const used = new Set();
  const stopped = [];
  for (const c of list) {
    // A sleeping server's port is held by its helper container, for that server.
    const owner = c.Labels && (c.Labels[LABEL] || c.Labels['msm.wake.server']);
    if (exceptServerId && owner === exceptServerId) continue;
    if (exceptContainerId && c.Id === exceptContainerId) continue;
    for (const p of c.Ports || []) if (p.PublicPort) used.add(p.PublicPort);
    if (c.State !== 'running') stopped.push(c.Id);
  }
  let next = 0;
  const worker = async () => {
    while (next < stopped.length) {
      const id = stopped[next++];
      const left = deadline - Date.now();
      if (left <= 0) return;
      const info = await within(docker.getContainer(id).inspect({ abortSignal }), left, null);
      for (const binds of Object.values((info && info.HostConfig && info.HostConfig.PortBindings) || {})) {
        for (const b of binds || []) for (const p of hostPortsOf(b)) used.add(p);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(INSPECT_CONCURRENCY, stopped.length) }, worker));
  return used;
}

module.exports = {
  LABEL,
  bindString,
  serverBinds,
  publishedHostPorts,
  tcpPortPublished,
  portBindings,
  containerName,
  containerRef,
  createContainer,
  getContainer,
  removeStaleNameConflict,
  nameTakenByOther,
  inspectStatus,
  startContainer,
  stopContainer,
  killContainer,
  removeContainer,
  removeDataDir,
  chownDataDir,
  execCapture,
  execCaptureChecked,
};
