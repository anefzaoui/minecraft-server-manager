// @ts-nocheck - dynamic Docker interop; not yet under checkJs (incremental typing).
'use strict';

// A panel in Docker can't listen on a sleeping server's game port: its own
// container doesn't publish it, and a running container can't publish more. So a
// small helper container does, from the panel's own image (wake/helper.js).
//
// Strangers can reach it, so it gets nothing to steal and nothing to break: no
// Docker socket, no volumes, no secrets, no settings of the panel, another user
// than root, a read-only file system, no capabilities, and little memory. It only
// ever tells the panel the names people try to join with. Its input is held open
// by the panel: when the panel goes away, it ends and Docker removes it.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const connect = require('./connect');
const config = require('../config');
const persistence = require('../storage/dataPersistence');
const logger = require('../logger')(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');

const SERVER_LABEL = 'msm.wake.server';
const ROLE = 'wake';
const GAME_PORT = '25565/tcp';
const HELPER = path.join(__dirname, '..', 'wake', 'helper.js');
const READY_MS = 20_000;
const GONE_MS = 15_000;
const MAX_LINE = 2048;

const nameOf = (serverId) => `msm-wake-${serverId}`;

/** The ids this container may have, best first: the kernel knows the real one, the host name can be changed. */
function ownIdCandidates(mountinfo, hostname) {
  const ids = [];
  // Docker: …/containers/<id>/hostname. Podman: …/overlay-containers/<id>/userdata/hostname.
  for (const m of mountinfo.matchAll(/containers\/([0-9a-f]{64})\//g)) ids.push(m[1]);
  if (/^[0-9a-f]{12}$/.test(hostname)) ids.push(hostname);
  return [...new Set(ids)];
}

let own;
/** The panel's own container, or null when the panel doesn't run in one. */
async function ownContainer() {
  if (!persistence.inContainer()) return null;
  if (own) return own;
  const mountinfo = await fs.promises.readFile('/proc/self/mountinfo', 'utf8').catch(() => '');
  for (const id of ownIdCandidates(mountinfo, os.hostname())) {
    const info = await connect
      .getDocker()
      .getContainer(id)
      .inspect()
      .catch(() => null);
    if (!info) continue;
    own = { image: info.Image, hostNetwork: info.HostConfig?.NetworkMode === 'host' };
    return own;
  }
  throw new Error("The panel can't find its own container, so it can't start a helper.");
}

/** What Docker is asked for. Kept apart so a test can hold it to the promises above. */
function helperSpec({ serverId, image, hostPort, bindHost, helperPath = HELPER, labels = {}, name }) {
  return {
    name: name || nameOf(serverId),
    Image: image,
    Entrypoint: ['node', helperPath],
    Cmd: [],
    Env: ['NODE_OPTIONS=--max-old-space-size=48'],
    User: '65534:65534',
    WorkingDir: '/',
    Labels: { 'msm.managed': 'true', 'msm.role': ROLE, [SERVER_LABEL]: serverId, ...labels },
    ExposedPorts: { [GAME_PORT]: {} },
    Healthcheck: { Test: ['NONE'] }, // the image's own one asks for the panel
    OpenStdin: true,
    StdinOnce: true, // the panel's connection ends, so does the input
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    HostConfig: {
      PortBindings: { [GAME_PORT]: [{ ...(bindHost ? { HostIp: bindHost } : {}), HostPort: String(hostPort) }] },
      AutoRemove: true,
      ReadonlyRootfs: true,
      // The image declares a /data volume; without this Docker would make an unnamed one.
      Tmpfs: { '/data': 'rw,noexec,nosuid,nodev,size=64k' },
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      Memory: 128 * 1024 * 1024,
      MemorySwap: 128 * 1024 * 1024,
      NanoCpus: 500_000_000,
      PidsLimit: 64,
      RestartPolicy: { Name: 'no' },
      LogConfig: { Type: 'none', Config: {} },
    },
  };
}

/** Remove a helper and wait until it's really gone, so that its port is free. */
async function removeHelper(ref) {
  const container = connect.getDocker().getContainer(ref);
  const until = Date.now() + GONE_MS;
  for (;;) {
    try {
      await container.remove({ force: true, v: true });
    } catch (err) {
      if (err.statusCode === 404) return;
      if (err.statusCode !== 409) throw err; // 409: Docker is removing it already
    }
    const left = await container.inspect().catch((err) => {
      if (err.statusCode === 404) return null;
      throw err;
    });
    if (!left) return;
    if (Date.now() > until) throw new Error('The helper container of a sleeping server could not be removed.');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/**
 * Start a helper on `hostPort`; resolves once it answers players.
 * @param {any} options what helperSpec needs, plus the callbacks
 * @returns {Promise<{ update: (answers: object) => void, stop: () => Promise<void> }>}
 */
async function startHelper({ serverId, image, hostPort, bindHost, answers, onJoin, onExit, ...rest }) {
  const spec = helperSpec({
    serverId,
    image: image || (await ownContainer()).image,
    hostPort,
    bindHost: bindHost ?? config.ports.gameBindHost,
    ...rest,
  });
  const docker = connect.getDocker();
  await removeHelper(spec.name); // one left behind by a panel that was killed
  const container = await docker.createContainer(spec);
  let stopped = false;
  let stream;
  const stop = async () => {
    stopped = true;
    if (stream) stream.destroy();
    await removeHelper(container.id);
  };
  try {
    stream = await container.attach({ stream: true, stdin: true, stdout: true, stderr: true, hijack: true });
    const out = new PassThrough();
    const err = new PassThrough();
    docker.modem.demuxStream(stream, out, err);
    let lastError = '';
    err.on('data', (chunk) => (lastError = (lastError + chunk.toString('utf8')).slice(-500)));
    let timer;
    const ready = new Promise((resolve, reject) => {
      const ended = () => {
        reject(new Error(lastError.trim() || 'The helper container ended at once.'));
        if (!stopped) {
          stopped = true;
          onExit();
        }
      };
      stream.on('end', ended);
      stream.on('close', ended);
      stream.on('error', ended);
      readLines(out, (message) => {
        if (message.ready) resolve();
        else if (typeof message.join === 'string') onJoin(message.join);
        else if (message.error) lastError = String(message.error);
      });
    });
    ready.catch(() => {}); // start() below may fail first; this is awaited after it
    await container.start(); // can take long by itself on a busy machine
    // The line break first: Docker sometimes hands the body of the attach request to
    // the container as its first input, and that must not become part of our line.
    stream.write(`\n${JSON.stringify({ answers })}\n`);
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('The helper container did not get ready in time.')), READY_MS);
    });
    await Promise.race([ready, late]).finally(() => clearTimeout(timer));
  } catch (err) {
    stopped = true;
    await stop().catch((e) =>
      logger.warn('A helper container that failed to start could not be removed.', {
        serverId,
        err: serializeError(e, { includeStack: false }),
      })
    );
    throw err;
  }
  return { stop, update: (next) => stream.write(`${JSON.stringify({ answers: next })}\n`) };
}

/** JSON lines from the helper. It is the part strangers talk to, so what it says is checked too. */
function readLines(stream, onMessage) {
  let pending = '';
  stream.on('data', (chunk) => {
    pending += chunk.toString('utf8');
    let end;
    while ((end = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      if (line.length > MAX_LINE) continue;
      let message = null;
      try {
        message = JSON.parse(line);
      } catch {
        // not one of ours
      }
      if (message && typeof message === 'object') onMessage(message);
    }
    if (pending.length > MAX_LINE) pending = '';
  });
}

/**
 * Remove helpers an earlier run of this panel left behind. Only for servers this
 * panel knows: another panel on the same Docker keeps its own.
 * @param {(serverId: string) => boolean} isOurs
 */
async function removeLeftovers(isOurs) {
  const list = await connect.getDocker().listContainers({
    all: true,
    filters: { label: [`msm.role=${ROLE}`] },
  });
  for (const c of list) {
    if (isOurs(c.Labels?.[SERVER_LABEL] || '')) await removeHelper(c.Id);
  }
}

/** The address Docker publishes ports on when none is asked for, or '' for all of them. */
async function defaultBindHost() {
  const info = await connect
    .getDocker()
    .getNetwork('bridge')
    .inspect()
    .catch(() => null);
  const ip = info?.Options?.['com.docker.network.bridge.host_binding_ipv4'];
  return ip && ip !== '0.0.0.0' ? ip : '';
}

/** Whether Docker runs on another machine, where a port opened here is no use. */
function dockerIsElsewhere(host = process.env.DOCKER_HOST || '') {
  const m = /^(?:tcp|https?|ssh):\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^:/]+)/.exec(host);
  return Boolean(m && !/^(localhost|127(\.\d+){3}|\[::1\])$/.test(m[1]));
}

module.exports = {
  SERVER_LABEL,
  ownContainer,
  ownIdCandidates,
  helperSpec,
  startHelper,
  removeLeftovers,
  defaultBindHost,
  dockerIsElsewhere,
};
