// @ts-nocheck - dynamic Docker interop; not yet under checkJs (incremental typing).
'use strict';

// Containers the panel did not make: read them, stop and start one, and stream
// its files out. Nothing here changes, renames or removes one of them, and the
// files are only ever read. Used by services/dockerImport.js alone.

const tar = require('tar');
const connect = require('./connect');

/** Every container on this host that doesn't carry the panel's own labels. */
async function list() {
  const all = await connect.getDocker().listContainers({ all: true });
  return all.filter((c) => !isOurs(c.Labels));
}

const isOurs = (labels) => Boolean(labels && (labels['msm.id'] || labels['msm.managed']));

const inspect = (id) => connect.getDocker().getContainer(id).inspect();

const inspectImage = (id) => connect.getDocker().getImage(id).inspect();

/** Longest wait for a container to end by itself, also for one that asks for an endless one. */
const MAX_GRACE = 3600;

/**
 * How long this container may take to stop before Docker kills it: as long as
 * it asks for itself, and never less than three minutes. STOP_DURATION is what
 * the image gives the server, after the players were warned.
 */
function stopGrace(info) {
  const env = Object.fromEntries((info.Config.Env || []).map((line) => line.split(/=(.*)/s).slice(0, 2)));
  const seconds = (key) => Number.parseInt(env[key], 10) || 0;
  const own = info.Config.StopTimeout;
  const image = seconds('STOP_DURATION') + seconds('STOP_SERVER_ANNOUNCE_DELAY') + 30;
  return Math.min(MAX_GRACE, Math.max(180, own < 0 ? MAX_GRACE : own || 0, image));
}

/**
 * Whether a stopped container ended by itself. 143 and 130 are a server that
 * was told to end by a signal and did; a killed one has 137, or 255 when the
 * image gave up waiting for it.
 */
const endedCleanly = (state) => [0, 130, 143].includes(state.ExitCode);

/** Stop it the way `docker stop` does: the image saves the world and ends by itself. */
async function stop(id, { graceSeconds = 180 } = {}) {
  try {
    await connect.getDocker().getContainer(id).stop({ t: graceSeconds });
  } catch (err) {
    if (err.statusCode !== 304) throw err; // 304 = it was stopped already
  }
}

async function start(id) {
  try {
    await connect.getDocker().getContainer(id).start();
  } catch (err) {
    if (err.statusCode !== 304) throw err; // 304 = it runs already
  }
}

/**
 * How many bytes a container's /data takes. Docker has no answer to that, and
 * a panel in a container can't see the folder itself, so a throwaway container
 * of the same image looks at it with the same volumes, read-only.
 */
async function dataSize(id, imageId, { signal } = {}) {
  const docker = connect.getDocker();
  const podman = await connect.isPodmanDaemon();
  const helper = await docker.createContainer({
    Image: imageId,
    // The space it takes and the sum of the file sizes: either can be the larger one,
    // and a folder shared into Docker Desktop's machine only knows the second.
    Entrypoint: ['sh', '-c', 'du -sk /data; du -sk --apparent-size /data'],
    Cmd: [],
    User: '0:0',
    Tty: true, // plain text in the log, without stream headers
    Labels: { 'msm.managed': 'true', 'msm.role': 'measure' },
    HostConfig: {
      VolumesFrom: [`${id}:ro`],
      NetworkMode: 'none',
      // Instead of a relabel, which would change the original's own files.
      ...(podman ? { SecurityOpt: ['label=disable'] } : {}),
    },
  });
  // Never with its volumes: they are the original's.
  const remove = () => helper.remove({ force: true }).catch(() => {});
  signal?.addEventListener('abort', remove, { once: true });
  try {
    signal?.throwIfAborted();
    await helper.start();
    await helper.wait();
    signal?.throwIfAborted();
    const out = String(await helper.logs({ stdout: true, stderr: true }));
    const kb = [...out.matchAll(/^(\d+)\s+\/data\s*$/gm)].map((m) => Number(m[1]));
    if (!kb.length) throw new Error('The size of the data folder could not be read.');
    return Math.max(...kb) * 1024;
  } finally {
    signal?.removeEventListener('abort', remove);
    await remove();
  }
}

/** The files of a container's folder as a tar stream, running or not, whatever holds them. */
const archive = (id, path) => connect.getDocker().getContainer(id).getArchive({ path });

/** One small file out of a container, or null when it isn't there. */
async function readFile(id, path, { maxBytes = 20 * 1024 * 1024 } = {}) {
  let stream;
  try {
    stream = await archive(id, path);
  } catch (err) {
    if (err.statusCode === 404) return null;
    throw err;
  }
  try {
    for await (const entry of tar.entries(stream)) {
      if (entry.type === 'File' && entry.size <= maxBytes) return await entry.text();
    }
    return null;
  } finally {
    stream.destroy();
  }
}

module.exports = {
  list,
  isOurs,
  inspect,
  inspectImage,
  stopGrace,
  endedCleanly,
  stop,
  start,
  dataSize,
  archive,
  readFile,
};
