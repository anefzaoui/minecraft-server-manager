// @ts-nocheck - dynamic Docker/NBT/HTTP-JSON interop; not yet under checkJs (incremental typing).
'use strict';

// Image management: ensure-pulled with progress, and digest comparison for
// "image update available" checks.

const { getDocker } = require('./connect');
const config = require('../config');
const { serializeError } = require('../utils/logSanitize');
const logger = require('../logger')(require('node:path').basename(__filename));

// Overridable via MC_IMAGE_REPO for a private mirror / air-gapped registry.
const IMAGE_REPO = config.mcImageRepo;

function imageRef(javaTag) {
  return javaTag ? `${IMAGE_REPO}:${javaTag}` : `${IMAGE_REPO}:latest`;
}

async function imageExists(ref) {
  try {
    await getDocker().getImage(ref).inspect();
    return true;
  } catch (err) {
    if (err.statusCode === 404) return false;
    throw err;
  }
}

/**
 * Pull an image, invoking onProgress({status, layers, done}) as layers move.
 * Resolves when the pull completes.
 */
function pullImage(ref, onProgress = () => {}) {
  const docker = getDocker();
  return new Promise((resolve, reject) => {
    docker.pull(ref, (err, stream) => {
      if (err) return reject(err);
      const layers = new Map();
      docker.modem.followProgress(
        stream,
        (doneErr) => (doneErr ? reject(doneErr) : resolve()),
        (evt) => {
          if (evt.id && evt.progressDetail) layers.set(evt.id, evt.progressDetail);
          let current = 0;
          let total = 0;
          for (const d of layers.values()) {
            current += d.current || 0;
            total += d.total || 0;
          }
          onProgress({ status: evt.status || '', current, total });
        }
      );
    });
  });
}

async function ensureImage(ref, onProgress) {
  if (!(await imageExists(ref))) await pullImage(ref, onProgress);
}

// The image is rebuilt every few days, and a rebuild is also how a fixed Java
// reaches it.
const FRESH_FOR_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * For a new server: make sure the image is there and not an old copy. A copy
 * built more than a week ago is pulled again, which costs next to nothing when
 * the registry has no newer one. When the registry can't be reached, the copy
 * that is there is used.
 */
async function ensureRecentImage(ref, onProgress) {
  let info;
  try {
    info = await getDocker().getImage(ref).inspect();
  } catch (err) {
    if (err.statusCode !== 404) throw err;
    return pullImage(ref, onProgress);
  }
  if (Date.now() - Date.parse(info.Created) < FRESH_FOR_MS) return undefined;
  try {
    return await pullImage(ref, onProgress);
  } catch (err) {
    logger.warn('Could not look for a newer server image, so the copy already here is used.', {
      ref,
      err: serializeError(err, { includeStack: false }),
    });
    return undefined;
  }
}

/**
 * Local image ID for update comparison. Unlike RepoDigests (which can be
 * absent for images pulled through some mirrors, or multiple for
 * multi-registry tags), the image ID is always present and is exactly what a
 * container's own `inspect().Image` field records - the direct, authoritative
 * way to tell whether a given container is running a stale image.
 */
async function imageId(ref) {
  try {
    const info = await getDocker().getImage(ref).inspect();
    return info.Id || null;
  } catch {
    return null;
  }
}

/** When an image was built, in ms; NaN when it isn't there or doesn't say. */
async function imageBuiltAt(ref) {
  try {
    return Date.parse((await getDocker().getImage(ref).inspect()).Created);
  } catch {
    return NaN;
  }
}

module.exports = {
  imageBuiltAt,
  IMAGE_REPO,
  imageRef,
  imageExists,
  pullImage,
  ensureImage,
  ensureRecentImage,
  imageId,
};
