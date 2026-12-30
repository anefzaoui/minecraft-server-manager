'use strict';

// A small proxy on this machine for a program that downloads on the panel's behalf (Mister
// Download Manager, src/services/mdm.js). The program looks names up and opens connections by
// itself, so urlGuard's checks can't sit inside it; they sit here, on the only way out it is
// given. Every connection's name is resolved once, checked, and connected to exactly those
// addresses, redirects included, as urlGuard.safeFetch does.
//
// One proxy per download: closing it cuts every connection the download still has. It listens on
// loopback only and asks for a password made for that download, so no other program on the
// machine can use it.

const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { resolveValidated } = require('./urlGuard');

const USER = 'msm';

/** `host:port` (IPv6 in brackets) as a CONNECT request names it, or null. */
function parseAuthority(authority) {
  const m = /^(?:\[([0-9a-f:.]+)\]|([^:[\]/@\s]+)):(\d{1,5})$/i.exec(String(authority || ''));
  if (!m) return null;
  const port = Number(m[3]);
  return port >= 1 && port <= 65535 ? { host: m[1] || m[2], port } : null;
}

/** A `lookup` that answers with the addresses already checked, never the resolver's own. */
function pinnedLookup(addresses) {
  const list = addresses.map((address) => ({ address, family: net.isIPv6(address) ? 6 : 4 }));
  return (_hostname, opts, cb) => (opts && opts.all ? cb(null, list) : cb(null, list[0].address, list[0].family));
}

/**
 * Start a proxy. `refusal()` is the reason a connection was last refused, if one was: the program
 * itself only reports that the proxy said no.
 * @param {{ allowPrivate?: boolean }} [options] allowPrivate is for tests, whose server is local.
 * @returns {Promise<{ url: string, password: string, refusal: () => Error | null, close: () => void }>}
 */
async function startGuardProxy({ allowPrivate = false } = {}) {
  const password = crypto.randomBytes(24).toString('base64url');
  const expected = Buffer.from(`Basic ${Buffer.from(`${USER}:${password}`).toString('base64')}`);
  /** @type {Set<import('node:stream').Duplex>} */
  const sockets = new Set();
  /** @type {Error | null} */
  let refused = null;

  const track = (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    return socket;
  };
  const authorized = (req) => {
    const given = Buffer.from(String(req.headers['proxy-authorization'] || ''));
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  };
  const resolve = async (host) => {
    try {
      return await resolveValidated(host, { allowPrivate });
    } catch (err) {
      refused = err;
      throw err;
    }
  };

  // Plain http:// addresses arrive as whole requests.
  const server = http.createServer(async (req, res) => {
    const fail = (status) => {
      if (res.headersSent) return res.destroy();
      res.writeHead(status, { connection: 'close' }).end();
    };
    if (!authorized(req)) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="msm"', connection: 'close' }).end();
      return;
    }
    let target;
    try {
      target = new URL(String(req.url));
    } catch {
      return fail(400);
    }
    if (target.protocol !== 'http:') return fail(400);
    const host = target.hostname.replace(/^\[|\]$/g, '');
    try {
      const addresses = await resolve(host);
      const headers = { ...req.headers };
      delete headers['proxy-authorization'];
      delete headers['proxy-connection'];
      const upstream = http.request(
        {
          host,
          port: target.port || 80,
          method: req.method,
          path: `${target.pathname}${target.search}`,
          headers,
          lookup: pinnedLookup(addresses),
          agent: false,
        },
        (answer) => {
          res.writeHead(answer.statusCode || 502, answer.headers);
          answer.pipe(res);
          answer.on('error', () => res.destroy());
        }
      );
      upstream.on('socket', track);
      upstream.on('error', () => fail(502));
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    } catch {
      fail(403);
    }
  });

  // https:// goes through a tunnel: the proxy sees the name and the port, never the content.
  server.on('connect', async (req, socket, head) => {
    track(socket);
    const end = (line, extra = '') => socket.end(`HTTP/1.1 ${line}\r\n${extra}Connection: close\r\n\r\n`);
    if (!authorized(req)) {
      return end('407 Proxy Authentication Required', 'Proxy-Authenticate: Basic realm="msm"\r\n');
    }
    const target = parseAuthority(req.url);
    if (!target) return end('400 Bad Request');
    let addresses;
    try {
      addresses = await resolve(target.host);
    } catch {
      return end('403 Forbidden');
    }
    if (socket.destroyed) return;
    let open = false;
    const upstream = track(net.connect({ host: target.host, port: target.port, lookup: pinnedLookup(addresses) }));
    upstream.on('connect', () => {
      open = true;
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => {
      if (!open && !socket.destroyed) end('502 Bad Gateway');
    });
    upstream.on('close', () => open && socket.destroy());
    socket.on('close', () => upstream.destroy());
  });
  server.on('connection', track);
  server.on('clientError', (_err, socket) => socket.destroy());

  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => done(undefined));
  });
  server.unref();
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    url: `http://${USER}@127.0.0.1:${port}`,
    password,
    refusal: () => refused,
    close: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

module.exports = { startGuardProxy, parseAuthority };
