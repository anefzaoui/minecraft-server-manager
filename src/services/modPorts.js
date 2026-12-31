'use strict';

// Which installed mods and plugins need a port of their own (config/mod-ports.js),
// and which one: the mod's own config wins over its default.

const fsp = require('node:fs/promises');
const MOD_PORTS = require('../config/mod-ports');
const { dataPath } = require('../storage/pathGuard');
const portService = require('./ports');

const MAX_CONFIG_BYTES = 256 * 1024;

/** The jars a server loads. Read from the folders, so a pack's own mods count too. */
async function installedJars(/** @type {string} */ serverId) {
  const lists = await Promise.all(
    ['mods', 'plugins'].map((dir) => fsp.readdir(dataPath('servers', serverId, dir)).catch(() => []))
  );
  return lists.flat();
}

/**
 * The first of `files` the server has, as key -> value, or null.
 * @param {string} serverId
 * @param {string[]} files
 */
async function readProperties(serverId, files) {
  for (const file of files) {
    try {
      const abs = dataPath('servers', serverId, file);
      if ((await fsp.stat(abs)).size > MAX_CONFIG_BYTES) continue;
      const entries = (await fsp.readFile(abs, 'utf8'))
        .split(/\r?\n/)
        .map((line) => /^\s*([^#!=:\s][^=:\s]*)\s*[=:]\s*(.*?)\s*$/.exec(line))
        .filter((m) => m !== null)
        .map((m) => [m[1], m[2]]);
      return { file, values: Object.fromEntries(entries) };
    } catch {
      /* not there: the mod has not run yet, or it is the other kind of server */
    }
  }
  return null;
}

/** A whole port number from a config value, or null. */
function portNumber(/** @type {string | undefined} */ text) {
  const port = /^\d{1,5}$/.test(text || '') ? Number(text) : 0;
  return port >= 1 && port <= 65535 ? port : null;
}

/** The port in "24455", "host:24455" or "[2001:db8::1]:24455", or null when it names none. */
function portInAddress(/** @type {string | undefined} */ text) {
  const value = (text || '').trim();
  const m = /^(?:\[[^\]]*\]|[^:]*):(\d{1,5})$/.exec(value);
  return portNumber(m ? m[1] : value);
}

/**
 * The ports the installed mods need: `containerPort` is where the mod listens,
 * `hostPort` what players are told to use. `taken` says another server or
 * program has that port, so it can't be offered. Only for people who may add
 * extra ports.
 * @param {{ id: string, extraPorts?: { hostPort: number, containerPort: number, protocol: string }[] }} server
 */
async function neededPorts(server) {
  const jars = await installedJars(server.id);
  const found = MOD_PORTS.filter((mod) => jars.some((jar) => mod.jar.test(jar)));
  const needed = [];
  for (const mod of found) {
    const config = await readProperties(server.id, mod.configs);
    const values = config?.values || {};
    if (/^-\d+$/.test(values[mod.portKey] || '')) continue; // it shares the game port, which is open already
    const containerPort = portNumber(values[mod.portKey]) || mod.port;
    const hostPort = (mod.hostKey && portInAddress(values[mod.hostKey])) || containerPort;
    const own = (server.extraPorts || []).some((p) => p.hostPort === hostPort);
    needed.push({
      name: mod.name,
      hostPort,
      containerPort,
      protocol: mod.protocol,
      config: config?.file || null,
      taken: !own && !(await portService.isPortFree(hostPort, { protocols: [mod.protocol] })),
    });
  }
  return needed;
}

module.exports = { neededPorts, portInAddress };
