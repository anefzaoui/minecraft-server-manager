'use strict';

// Where a server's BlueMap web server answers, and how a request is passed on
// to it. Shared by the signed-in proxy (routes/mapProxy.js) and the public link
// (routes/publicMap.js), so both reach the map, and only the map, the same way.
//
// BlueMap's HOST-published port (127.0.0.1 bare metal, host.docker.internal
// when the panel is containerized - see config.mapProxyHost) is only ONE of
// several ways this proxy might actually reach it. A server whose Docker
// network was set (Advanced Docker Settings - e.g. a network shared with a
// reverse proxy like Pangolin) is reachable directly on its CONTAINER port
// over that network, with no host-port-publish involved at all - and if the
// panel container is ALSO joined to that network, that direct path is both
// more robust and required (the host-port path may not reach it at all in
// that topology). So on each server we try candidate targets in order -
// every network IP the sibling container has, THEN the host-published-port
// fallback - cache whichever one actually answers, and only re-probe when
// the cached one stops working (a fresh probe on every tile/asset request
// would be far too slow).

const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const config = require('../config');
const logger = require('../logger')(path.basename(__filename));
const { getDocker } = require('../docker/connect');
const containers = require('../docker/containers');
const { BLUEMAP_CONTAINER_PORT } = require('../services/map');

const CONTAINER_PORT = parseInt(BLUEMAP_CONTAINER_PORT, 10); // '8100/tcp' -> 8100
const CACHE_TTL_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 1500;
const UPSTREAM_TIMEOUT_MS = 20000;

// serverId -> { target: {host, port}, run, expiresAt }
const targetCache = new Map();
// serverId|run -> the look-up under way, so a page of tiles asks Docker once.
const lookups = new Map();

/** Which run of the container a target belongs to. Docker hands a stopped
 *  container's address to the next one, so a target never outlives its run. */
const runOf = (server) => `${server.container_id || ''}|${server.last_started_at || ''}`;

/** Every network IP the sibling container has, on its own CONTAINER port - no
 *  host-port-publish or host-gateway routing needed if the panel can reach it. */
async function containerNetworkTargets(server) {
  const ref = containers.containerRef(server.id);
  try {
    const info = await getDocker().getContainer(ref).inspect();
    const nets = (info.NetworkSettings && info.NetworkSettings.Networks) || {};
    return Object.values(nets)
      .map((n) => n.IPAddress)
      .filter(Boolean)
      .map((ip) => ({ host: ip, port: CONTAINER_PORT }));
  } catch {
    // container gone/uninspectable - fall through to the host-port candidate
    logger.debug('Could not inspect a container while resolving map proxy targets.', { serverId: server.id });
    return [];
  }
}

/** Raw TCP connect probe - cheap, and sidesteps whether BlueMap's bundled
 *  webserver implements any particular HTTP method correctly. */
function probeConnect(target, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: target.host, port: target.port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

/**
 * The address the server's map answers on.
 * @returns {Promise<{ host: string, port: number }>}
 */
async function resolveTarget(server, cfg) {
  const cached = targetCache.get(server.id);
  if (cached && cached.expiresAt > Date.now() && cached.run === runOf(server)) return cached.target;
  const key = `${server.id}|${runOf(server)}`;
  if (!lookups.has(key))
    lookups.set(
      key,
      findTarget(server, cfg).finally(() => lookups.delete(key))
    );
  return lookups.get(key);
}

async function findTarget(server, cfg) {
  const candidates = [...(await containerNetworkTargets(server)), { host: config.mapProxyHost, port: cfg.hostPort }];
  for (const target of candidates) {
    if (await probeConnect(target)) {
      targetCache.set(server.id, { target, run: runOf(server), expiresAt: Date.now() + CACHE_TTL_MS });
      return target;
    }
  }
  // Nothing answered - return the last (host-port) candidate so the error
  // message at least reflects the "final" attempt, uncached (so the
  // very next request re-probes everything instead of being stuck on a dead
  // target for the full TTL).
  return candidates[candidates.length - 1];
}

/** Forget a target that stopped answering: the next request looks again. */
function forgetTarget(serverId) {
  targetCache.delete(serverId);
}

// BlueMap's bundled webserver only serves static tiles/assets, so forward a
// small allowlist of request headers rather than the client's whole set -
// nothing else (cookies, auth, x-forwarded-*, custom headers) has any business
// reaching a target that may sit on a shared Docker network.
const FORWARD_REQ = ['accept', 'accept-encoding', 'accept-language', 'range', 'if-none-match', 'if-modified-since'];

// Symmetrically, copy back only headers a static asset legitimately needs -
// never a Set-Cookie / CSP / auth header BlueMap might emit.
const COPY_RES = new Set([
  'content-type',
  'content-length',
  'content-encoding',
  'content-range',
  'accept-ranges',
  'cache-control',
  'last-modified',
  'etag',
  'expires',
  'vary',
]);

/**
 * Ask the map for `upstreamPath` and hand the answer to `onResponse`.
 * @returns {import('node:http').ClientRequest} already sent
 */
function requestMap(req, target, upstreamPath, onResponse, onError) {
  const headers = { host: `${target.host}:${target.port}` };
  for (const h of FORWARD_REQ) if (req.headers[h] != null) headers[h] = req.headers[h];
  const upstream = http.request(
    {
      host: target.host,
      port: target.port,
      path: upstreamPath,
      method: req.method,
      headers,
      timeout: UPSTREAM_TIMEOUT_MS,
    },
    onResponse
  );
  upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
  upstream.on('error', onError);
  upstream.end();
  return upstream;
}

/** Copy the allowed headers of the map's answer onto ours. */
function copyHeaders(up, res) {
  for (const [k, v] of Object.entries(up.headers)) {
    if (COPY_RES.has(k.toLowerCase())) res.setHeader(k, v);
  }
}

module.exports = { resolveTarget, forgetTarget, requestMap, copyHeaders };
