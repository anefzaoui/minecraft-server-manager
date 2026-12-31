'use strict';

// The addresses players can reach this machine's servers on, best one first.
// Game ports are published on every host address, IPv4 and IPv6, so a line that
// shares its public IPv4 (DS-Lite, CGNAT) can still be joined over IPv6 (#112).

const os = require('node:os');
const net = require('node:net');
const persistence = require('../storage/dataPersistence');

/** "host:port", with the brackets an IPv6 address needs. */
function hostPort(host, port) {
  return net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;
}

/** The host in "host:port", without an IPv6 address's brackets. */
const hostOf = (/** @type {string} */ address) => address.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');

const isPrivateIPv4 = (ip) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
const isDockerNetIPv4 = (ip) => /^172\.(1[6-9]|2\d|3[01])\./.test(ip);

/**
 * This machine's own addresses: private IPv4 first, then other IPv4, then the
 * IPv6 addresses that work from the internet (2000::/3).
 * @returns {string[]}
 */
function interfaceAddresses() {
  const v4 = [];
  const v6 = [];
  for (const nics of Object.values(os.networkInterfaces())) {
    for (const nic of nics || []) {
      if (nic.internal) continue;
      if (nic.family === 'IPv4') v4.push(nic.address);
      else if (/^[23]/.test(nic.address)) v6.push(nic.address);
    }
  }
  v4.sort((a, b) => Number(isPrivateIPv4(b)) - Number(isPrivateIPv4(a)));
  return [...v4, ...v6];
}

/**
 * @param {number} port
 * @param {object} [opts]
 * @param {string} [opts.seenAs] the host name or address the person has the panel
 *   open under. In a container it is the only sign of the host's own address: the
 *   panel's interfaces are on a Docker network nobody else can reach.
 * @returns {{ address: string, kind: 'domain' | 'seen' | 'lan' | 'ipv6' }[]}
 */
function connectAddresses(port, { seenAs = '' } = {}) {
  /** @type {{ address: string, kind: 'domain' | 'seen' | 'lan' | 'ipv6' }[]} */
  const list = [];
  const add = (host, kind) => {
    const address = hostPort(host, port);
    if (!list.some((entry) => entry.address === address)) list.push({ address, kind });
  };
  const domain = require('../services/settings').getPublicHost();
  if (domain) add(domain, 'domain');
  const seen = seenAs.replace(/^\[|\]$/g, '').toLowerCase();
  if (seen && seen !== 'localhost' && seen !== '::1' && !seen.startsWith('127.')) add(seen, 'seen');
  const own = interfaceAddresses();
  const reachable = persistence.inContainer() ? own.filter((ip) => !isDockerNetIPv4(ip)) : own;
  for (const ip of reachable.length || list.length ? reachable : own) add(ip, net.isIPv6(ip) ? 'ipv6' : 'lan');
  return list;
}

module.exports = { connectAddresses, hostPort, hostOf };
