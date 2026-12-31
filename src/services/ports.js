'use strict';

const httpError = require('../utils/httpError');

// Host-port allocation. Scheme (user-approved): game ports first-free from
// 25565, RCON = game + 1000, Bedrock first-free from 19132. A port is "taken"
// if any DB server claims it, any Docker container publishes it, OR the OS
// reports it in use. The first two go by number alone, so they cover TCP and
// UDP; the OS is asked per protocol, for the ones the port is published on.

const dgram = require('node:dgram');
const net = require('node:net');
const path = require('node:path');
const db = require('../db');
const config = require('../config');
const containers = require('../docker/containers');
const logger = require('../logger')(path.basename(__filename));
const { makeFailureThrottle } = require('../logger');
const { BEDROCK_PORT, usableForBedrock } = require('../utils/bedrockPort');

/** @typedef {'tcp' | 'udp'} Protocol */
/** The game and Bedrock ports are published on both. @type {Protocol[]} */
const BOTH = ['tcp', 'udp'];

/**
 * OS availability probe. Bounded by a timeout so a wedged bind/close can't
 * leave the caller (and a server create) hanging forever.
 * @param {number} port
 * @param {Protocol} [protocol]
 */
function probe(port, protocol = 'tcp', host = '0.0.0.0', timeoutMs = 2000) {
  return protocol === 'udp' ? probeUdp(port, host, timeoutMs) : probeTcp(port, host, timeoutMs);
}

/** @returns {Promise<boolean>} */
function probeUdp(port, host, timeoutMs) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    socket.unref();
    let settled = false;
    const finish = (/** @type {boolean} */ ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Free only once the socket let go of it: Docker may bind it right after.
      try {
        socket.close(() => resolve(ok));
      } catch {
        resolve(ok);
      }
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref();
    socket.once('error', () => finish(false)); // EADDRINUSE or any bind failure = not free
    socket.bind({ port, address: host, exclusive: true }, () => finish(true));
  });
}

/** @returns {Promise<boolean>} */
function probeTcp(port, host, timeoutMs) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        srv.close();
      } catch {
        /* not listening */
      }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref();
    srv.once('error', () => finish(false)); // EADDRINUSE or any bind failure = not free
    srv.listen({ port, host, exclusive: true }, () => {
      // If the timeout already answered "not free", finish() is a no-op and
      // would leave this late-but-successful listener holding the port.
      if (settled) {
        try {
          srv.close();
        } catch {
          /* ignore */
        }
        return;
      }
      finish(true);
    });
  });
}

// Ports a server is moving onto right now (its port change is restarting it):
// claimed against everyone else until the change finishes either way, so no
// create or other port change can take them mid-restart. serverId -> ports.
/** @type {Map<string, number[]>} */
const reservations = new Map();

/**
 * Claim `list` for `serverId` until the returned release() is called.
 * @param {string} serverId
 * @param {number[]} list
 */
function reserve(serverId, list) {
  reservations.set(serverId, list);
  return () => {
    if (reservations.get(serverId) === list) reservations.delete(serverId);
  };
}

/**
 * Whether an extra port mapping is how a server lets Bedrock players in so far:
 * it leads to Geyser's default port. A Bedrock port on the same number takes its
 * place (servers.changeBedrockPort).
 * @param {{ containerPort: number }} mapping
 */
const leadsToGeyser = (mapping) => mapping.containerPort === BEDROCK_PORT;

/**
 * Where a server's extra ports lead inside its container, Geyser's own aside. A
 * Bedrock port is the same number inside, so it can't be one of these.
 * @param {{ containerPort: number }[]} extras
 */
const takenInside = (extras) => new Set(extras.filter((p) => !leadsToGeyser(p)).map((p) => p.containerPort));

/**
 * Every host port a panel server or integration claims, plus ports reserved by
 * an in-progress port change. The ports `exceptServerId` is moving are left out,
 * and so is its own reservation: its game + RCON pair (it may move between
 * them), or with `moving: 'bedrock'` its Bedrock port and the extra ports that
 * one can take over. Everything else it has still counts, since it keeps it.
 * @param {{ exceptServerId?: string, moving?: 'game' | 'bedrock' }} [opts]
 */
function dbPortsInUse({ exceptServerId, moving = 'game' } = {}) {
  const rows = db.all(
    'SELECT id, port_game, port_rcon, port_bedrock, extra_ports_json FROM servers WHERE deleted_at IS NULL'
  );
  const used = new Set();
  for (const [id, list] of reservations) if (id !== exceptServerId) for (const p of list) used.add(p);
  for (const r of rows) {
    const own = r.id === exceptServerId ? moving : null;
    if (own !== 'game') {
      used.add(r.port_game);
      used.add(r.port_rcon);
    }
    if (r.port_bedrock && own !== 'bedrock') used.add(r.port_bedrock);
    for (const p of JSON.parse(r.extra_ports_json || '[]')) {
      if (p && p.hostPort && !(own === 'bedrock' && leadsToGeyser(p))) used.add(p.hostPort);
    }
  }
  // BlueMap's web-server port lives in `integrations`, not on the server row -
  // it must be unioned in too, or a fresh port allocation could collide with it.
  for (const row of db.all("SELECT config_json FROM integrations WHERE kind = 'bluemap' AND enabled = 1")) {
    const hostPort = JSON.parse(row.config_json || '{}').hostPort;
    if (hostPort) used.add(hostPort);
  }
  used.add(config.port); // never hand out the panel's own port
  return used;
}

// Docker's view is cached briefly: the wizard and the Game Port card check on
// every pause in typing, and other containers' ports rarely change within
// seconds. Panel servers' own ports always come fresh from the DB.
const DOCKER_CACHE_MS = 3000;
/** @type {Map<string, { at: number, ports: Set<number> }>} */
const dockerCache = new Map();
const dockerThrottle = makeFailureThrottle();

/** Drop the cached Docker snapshot (tests, and anything that just changed containers). */
function clearPortCache() {
  dockerCache.clear();
}

/**
 * Host ports other containers publish. Unreachable or slow Docker = empty set:
 * the DB and OS checks still apply, exactly as before this check existed.
 * @param {string} [exceptServerId]
 * @param {string} [exceptContainerId] a container the panel did not make, whose ports its copy takes over
 * @returns {Promise<Set<number>>}
 */
async function dockerPortsInUse(exceptServerId, exceptContainerId) {
  const key = `${exceptServerId || ''}/${exceptContainerId || ''}`;
  const hit = dockerCache.get(key);
  if (hit && Date.now() - hit.at < DOCKER_CACHE_MS) return hit.ports;
  try {
    const ports = await containers.publishedHostPorts({ exceptServerId, exceptContainerId });
    dockerThrottle.ok(logger.info, 'The Docker published-port check works again.');
    dockerCache.set(key, { at: Date.now(), ports });
    return ports;
  } catch (err) {
    dockerThrottle.fail(logger.warn, 'Skipped the Docker published-port check because Docker did not answer.', {
      err: err.message,
    });
    // Cached too: with a wedged daemon, every keystroke check would otherwise
    // wait out the full deadline again.
    const none = new Set();
    dockerCache.set(key, { at: Date.now(), ports: none });
    return none;
  }
}

/**
 * What a server itself holds on this machine of the ports it is moving, as
 * "port/protocol".
 * @param {string | undefined} serverId
 * @param {'game' | 'bedrock'} moving
 * @returns {Set<string>}
 */
function ownPorts(serverId, moving) {
  const row =
    serverId &&
    db.get('SELECT port_game, port_rcon, port_bedrock, extra_ports_json FROM servers WHERE id = ?', serverId);
  if (!row) return new Set();
  if (moving === 'game') return new Set([...BOTH.map((p) => `${row.port_game}/${p}`), `${row.port_rcon}/tcp`]);
  const mapped = JSON.parse(row.extra_ports_json || '[]').filter(leadsToGeyser);
  return new Set([
    ...BOTH.map((p) => `${row.port_bedrock}/${p}`),
    ...mapped.map((/** @type {any} */ p) => `${p.hostPort}/${p.protocol}`),
  ]);
}

/**
 * One snapshot of every taken port plus a check against it. The ports a server
 * is moving count as free FOR IT without an OS probe: while it runs, Docker
 * holds them, and they are released when its container stops for the change.
 * @param {{ exceptServerId?: string, exceptContainerId?: string, moving?: 'game' | 'bedrock' }} [opts]
 */
async function portChecker({ exceptServerId, exceptContainerId, moving = 'game' } = {}) {
  const used = dbPortsInUse({ exceptServerId, moving });
  for (const p of await dockerPortsInUse(exceptServerId, exceptContainerId)) used.add(p);
  const own = ownPorts(exceptServerId, moving);
  /**
   * @param {number} port
   * @param {Protocol[]} [protocols] what it will be published on
   */
  return async (port, protocols = ['tcp']) => {
    // undefined/null/NaN/'25565xyz' must NOT pass as free - that silently
    // skipped RCON collision validation for explicit game ports.
    if (!Number.isInteger(port)) return false;
    if (port < 1024 || port > 65535) return false;
    if (used.has(port)) return false;
    // Through the exports, so a test can stand in for the OS: what a real probe
    // finds depends on whatever else the machine has open at that moment.
    for (const protocol of protocols) {
      if (!own.has(`${port}/${protocol}`) && !(await module.exports.probe(port, protocol))) return false;
    }
    return true;
  };
}

/**
 * @param {number} port
 * @param {{ exceptServerId?: string, exceptContainerId?: string, protocols?: Protocol[] }} [opts]
 */
async function isPortFree(port, { protocols, ...opts } = {}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return false; // no DB/Docker work for junk
  return (await portChecker(opts))(port, protocols);
}

/**
 * Throw a friendly 400 naming the first taken port in `list`. Used by create
 * for an explicitly chosen set of ports.
 * @param {{ port: number, protocols: Protocol[] }[]} list
 * @param {{ exceptContainerId?: string }} [opts]
 */
async function assertPortsFree(list, opts = {}) {
  if (new Set(list.map((p) => p.port)).size !== list.length) {
    throw httpError(400, "The game, RCON, and Bedrock ports of a server can't be the same. Pick another port.");
  }
  const isFree = await portChecker(opts);
  for (const { port, protocols } of list) {
    if (!(await isFree(port, protocols))) {
      throw httpError(400, `Port ${port} is already in use or not allowed. Pick another, or use the next free port.`);
    }
  }
}

/**
 * The game ports a user may move a server to. RCON lands at game + offset, so
 * non-admins stay inside the game runway: a game port below it could drop RCON
 * into the range an admin opened to the internet for players.
 * @param {{ isAdmin?: boolean }} [opts]
 */
function gamePortRange({ isAdmin = false } = {}) {
  return { min: isAdmin ? 1024 : config.ports.gameStart, max: 65535 - config.ports.rconOffset };
}

/**
 * Check a game port for an existing server: the range rule, then its derived
 * RCON port, then both against everything taken. `reason` says why it isn't
 * usable so the UI can say something precise.
 * @param {number} port
 * @param {{ exceptServerId?: string, isAdmin?: boolean }} [opts]
 * @returns {Promise<{ port: number, rcon: number, free: boolean, reason: null | 'range' | 'taken', min: number, max: number }>}
 */
async function checkGamePort(port, { exceptServerId, isAdmin = false } = {}) {
  const { min, max } = gamePortRange({ isAdmin });
  const rcon = port + config.ports.rconOffset;
  const base = { port, rcon, min, max };
  if (!Number.isInteger(port) || port < min || port > max) return { ...base, free: false, reason: 'range' };
  const isFree = await portChecker({ exceptServerId });
  const free = (await isFree(port, BOTH)) && (await isFree(rcon));
  return { ...base, free, reason: free ? null : 'taken' };
}

/**
 * Throw the friendly 400 matching checkGamePort's verdict.
 * @param {number} port
 * @param {{ exceptServerId?: string, isAdmin?: boolean }} [opts]
 */
async function assertGamePortFree(port, opts = {}) {
  const r = await checkGamePort(port, opts);
  if (r.reason === 'range') {
    throw httpError(400, `Pick a game port from ${r.min} to ${r.max}.`);
  }
  if (r.reason === 'taken') {
    throw httpError(
      400,
      `Port ${port} or its RCON port ${r.rcon} is already in use. Pick another, or use the next free port.`
    );
  }
  return r;
}

/**
 * The ports a user may give a server for Bedrock players. As with the game port,
 * non-admins stay inside the range kept for it.
 * @param {{ isAdmin?: boolean }} [opts]
 */
function bedrockPortRange({ isAdmin = false } = {}) {
  return { min: isAdmin ? 1024 : config.ports.bedrockStart, max: 65535 };
}

/**
 * Check a Bedrock port for an existing server, on TCP and UDP. `reason` says why
 * it isn't usable: outside the range, needed inside every server ('reserved'),
 * in one of the server's own extra port rows, on either side ('extra'), or taken.
 * @param {number} port
 * @param {{ exceptServerId?: string, isAdmin?: boolean }} [opts]
 * @returns {Promise<{ port: number, free: boolean, reason: null | 'range' | 'reserved' | 'extra' | 'taken', min: number, max: number }>}
 */
async function checkBedrockPort(port, { exceptServerId, isAdmin = false } = {}) {
  const { min, max } = bedrockPortRange({ isAdmin });
  const base = { port, min, max };
  if (!Number.isInteger(port) || port < min || port > max) return { ...base, free: false, reason: 'range' };
  if (!usableForBedrock(port)) return { ...base, free: false, reason: 'reserved' };
  const row = exceptServerId && db.get('SELECT extra_ports_json FROM servers WHERE id = ?', exceptServerId);
  const extras = row ? JSON.parse(row.extra_ports_json || '[]') : [];
  if (
    takenInside(extras).has(port) ||
    extras.some((/** @type {any} */ p) => p.hostPort === port && !leadsToGeyser(p))
  ) {
    return { ...base, free: false, reason: 'extra' };
  }
  const free = await (await portChecker({ exceptServerId, moving: 'bedrock' }))(port, BOTH);
  return { ...base, free, reason: free ? null : 'taken' };
}

/** What to tell a person whose Bedrock port can't be one, whoever uses it. */
const reservedForServers = (/** @type {number} */ port) =>
  `Port ${port} can't be a Bedrock port, because the server uses it for something else. Pick another, or use the next free port.`;

/**
 * Throw the friendly 400 matching checkBedrockPort's verdict.
 * @param {number} port
 * @param {{ exceptServerId?: string, isAdmin?: boolean }} [opts]
 */
async function assertBedrockPortFree(port, opts = {}) {
  const r = await checkBedrockPort(port, opts);
  if (r.reason === 'range') throw httpError(400, `Pick a Bedrock port from ${r.min} to ${r.max}.`);
  if (r.reason === 'reserved') throw httpError(400, reservedForServers(port));
  if (r.reason === 'extra') {
    throw httpError(
      400,
      `Port ${port} is already in one of this server's extra port rows. Change that row first, or pick another port.`
    );
  }
  if (r.reason === 'taken') {
    throw httpError(400, `Port ${port} is already in use on TCP or UDP. Pick another, or use the next free port.`);
  }
}

/**
 * The first free Bedrock port, by a portChecker() check that also leaves out
 * whatever the caller must avoid.
 * @param {(port: number, protocols: Protocol[]) => Promise<boolean>} isFree
 */
async function nextBedrockPort(isFree) {
  for (let port = config.ports.bedrockStart; port <= 65535; port += 1) {
    if (usableForBedrock(port) && (await isFree(port, BOTH))) return port;
  }
  throw httpError(409, 'No free Bedrock ports are available. Delete a server or widen the port range in your .env.');
}

/**
 * The Bedrock port to offer an existing server: the next free one. A server without
 * one is first offered what its own extra port mapping uses for Geyser, since
 * players know that number.
 * @param {string} serverId
 * @param {{ isAdmin?: boolean }} [opts]
 */
async function suggestBedrockPort(serverId, { isAdmin = false } = {}) {
  const row = db.get('SELECT port_bedrock, extra_ports_json FROM servers WHERE id = ?', serverId);
  const extras = JSON.parse(row?.extra_ports_json || '[]');
  const known = row?.port_bedrock ? null : extras.find(leadsToGeyser)?.hostPort;
  if (known && (await checkBedrockPort(known, { exceptServerId: serverId, isAdmin })).free) return known;
  const inside = takenInside(extras);
  const isFree = await portChecker({ exceptServerId: serverId, moving: 'bedrock' });
  return nextBedrockPort(async (port, protocols) => !inside.has(port) && (await isFree(port, protocols)));
}

/**
 * Suggest a { game, rcon } pair (and bedrock when requested). With
 * `exceptServerId`, the answer may be that server's current pair. Ports in
 * `avoid` are never suggested: Docker just refused them, whatever the checks say.
 * `extraPorts` are the server's own, which its Bedrock port must not meet inside.
 * @param {{ withBedrock?: boolean, exceptServerId?: string, exceptContainerId?: string, avoid?: Set<number>, extraPorts?: { containerPort: number }[] }} [opts]
 */
async function suggestPorts({
  withBedrock = false,
  exceptServerId,
  exceptContainerId,
  avoid = new Set(),
  extraPorts = [],
} = {}) {
  const check = await portChecker({ exceptServerId, exceptContainerId });
  /** @param {number} port @param {Protocol[]} [protocols] */
  const isFree = async (port, protocols) => !avoid.has(port) && check(port, protocols);
  // RCON = game + offset, so the largest LEGAL game port is 65535 - offset.
  // Probing an rcon > 65535 would fail every candidate and misreport "no free
  // game ports" for a perfectly good range.
  const maxGame = 65535 - config.ports.rconOffset;
  let game = config.ports.gameStart;
  for (;;) {
    const rcon = game + config.ports.rconOffset;
    if ((await isFree(game, BOTH)) && (await isFree(rcon))) break;
    game += 1;
    if (game > maxGame)
      throw httpError(409, 'No free game ports are available. Delete a server or widen the port range in your .env.');
  }
  const rcon = game + config.ports.rconOffset;
  const inside = takenInside(extraPorts);
  const bedrock = withBedrock
    ? await nextBedrockPort(
        async (port, protocols) =>
          port !== game && port !== rcon && !inside.has(port) && (await isFree(port, protocols))
      )
    : null;
  return { game, rcon, bedrock };
}

/**
 * Whether TCP on a Bedrock port is still to be had, for a server whose container
 * publishes it on UDP only. Asked by itself, because the server's own claim on the
 * number says nothing about TCP. A panel in a container sees other containers'
 * ports here, but not a program on the host itself.
 * @param {number} port
 */
async function bedrockTcpFree(port) {
  return (await module.exports.probe(port, 'tcp')) && !(await containers.tcpPortPublished(port));
}

/**
 * Which of `list` Docker could not bind on the host, read from its error, or
 * null when it failed for another reason or on another port. Docker is the only
 * one who knows: a panel in a container can't see the host's own ports (nor the
 * range the host hands to outgoing connections), and even a panel on the host
 * checked earlier than Docker binds. The host side comes first in every wording
 * ("0.0.0.0:35565:172.17.0.3:25565/tcp"), so the port inside the container
 * is never mistaken for it.
 * @param {any} err
 * @param {(number | null)[]} list
 * @returns {number | null}
 */
function clashingPort(err, list) {
  const text = String((err && err.message) || '');
  if (!/port is already allocated|address already in use|only one usage of each socket address/i.test(text))
    return null;
  const m = text.match(/(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]*\]):(\d+)/i);
  const port = m ? Number(m[1]) : null;
  return port && list.includes(port) ? port : null;
}

module.exports = {
  BOTH,
  isPortFree,
  assertPortsFree,
  checkGamePort,
  assertGamePortFree,
  takenInside,
  bedrockTcpFree,
  checkBedrockPort,
  assertBedrockPortFree,
  suggestBedrockPort,
  reservedForServers,
  leadsToGeyser,
  reserve,
  gamePortRange,
  suggestPorts,
  clashingPort,
  probe,
  dbPortsInUse,
  clearPortCache,
};
