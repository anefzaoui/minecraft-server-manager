'use strict';

// Hands a server's BlueMap files to a browser, for both ways to see a map: the
// signed-in one (routes/mapView.js) and the public link (routes/publicMap.js).
// They differ in who may ask; what is served, and how, is the same.
//
// The map runs in its own closed-off frame: whatever page it is, the browser gives
// it an origin of its own. That is what the `sandbox` in the headers below does,
// and why every answer allows any origin to read it: to the browser, the map's own
// files come from somewhere else. No answer depends on a cookie.

const { ipKeyGenerator } = require('express-rate-limit');
const { resolveTarget, forgetTarget, requestMap, copyHeaders } = require('./mapUpstream');

// No file takes longer than this, however slowly it is read.
const MAX_TRANSFER_MS = 2 * 60 * 1000;
const MAX_CHANGED_BYTES = 1024 * 1024;
const PASS_STATUS = new Set([200, 204, 206, 304, 416]);

/**
 * The headers of every answer below a map's address, the panel's own error pages included.
 * @param {import('express').Response} res
 */
function setMapHeaders(res) {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'none'",
      // The nonce is for the panel's own two pages and for what withStorage() adds.
      // unsafe-eval: the library BlueMap has for its translations builds functions from
      // text, and without it no map loads. It stays inside the closed-off frame.
      `script-src 'self' 'unsafe-eval' 'nonce-${res.locals.cspNonce}'`,
      "style-src 'self' 'unsafe-inline'",
      // https: because a marker's icon may be a picture from any website.
      "img-src 'self' data: blob: https:",
      "font-src 'self'",
      "connect-src 'self'",
      "manifest-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'self'",
      // Never allow-same-origin: it would open the frame up again.
      'sandbox allow-scripts allow-downloads allow-popups',
    ].join('; ')
  );
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // Kept out of search engines: a map is for the people it's given to.
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  // BlueMap lets browsers keep files for a day; here each one is asked for again
  // (a short "not changed" answer), so that "off" means off.
  res.setHeader('Cache-Control', 'private, no-cache');
}

/**
 * One decoded piece of a path, or null when it isn't a plain file or folder name.
 * @param {string} raw
 */
function segment(raw) {
  let s;
  try {
    s = decodeURIComponent(raw);
  } catch {
    return null;
  }
  // "%" left after decoding is something encoded twice. A name never starts with
  // a dot here, which also rules out "." and "..".
  if (!s || s.length > 200 || s.startsWith('.') || /[/\\%\p{Cc}]/u.test(s) || /\.php$/i.test(s)) return null;
  return s;
}

/** The files of a BlueMap web page, by the folder they're in. */
function isMapFile(parts) {
  const [top, mapId, area, ...rest] = parts;
  if (parts.length === 1) return top === 'index.html' || top === 'settings.json';
  if (top === 'assets' || top === 'lang') return true;
  if (top !== 'maps' || !mapId || !area) return false;
  if (area === 'settings.json' || area === 'textures.json' || area === 'textures.json.gz') return rest.length === 0;
  if (area === 'tiles' || area === 'assets') return rest.length > 0;
  // Not live/sse: a connection that never ends would outlive the right to see the
  // map. Without it BlueMap asks for the two files below again and again, which works as well.
  return area === 'live' && rest.length === 1 && (rest[0] === 'players.json' || rest[0] === 'markers.json');
}

/**
 * The path to ask the map for, or null when it isn't one of its files.
 * @param {string} pathname as sent, without what the panel puts in front
 */
function upstreamPath(pathname) {
  if (pathname === '/') return '/';
  if (pathname.length > 1000 || !pathname.startsWith('/')) return null;
  const parts = pathname.slice(1).split('/').map(segment);
  if (parts.length > 40 || parts.some((p) => p === null)) return null;
  if (!isMapFile(parts)) return null;
  return '/' + parts.map((p) => encodeURIComponent(/** @type {string} */ (p))).join('/');
}

/**
 * How many files may be on their way at once: in all, for one server, and for one visitor.
 * @param {{ total: number, perServer: number, perVisitor: number }} limits
 */
function createSlots({ total, perServer, perVisitor }) {
  /** @type {Map<string, number>} */
  const taken = new Map();
  const count = (key) => taken.get(key) || 0;
  const add = (key, n) => {
    const next = count(key) + n;
    if (next > 0) taken.set(key, next);
    else taken.delete(key);
  };
  /**
   * @param {import('express').Request} req
   * @param {string} serverId
   * @returns {(() => void) | null} gives the slot back, or null when there is none
   */
  return function take(req, serverId) {
    // A home has a whole block of IPv6 addresses, so the block counts as one visitor.
    const visitor = `visitor ${ipKeyGenerator(String(req.ip))}`;
    const server = `server ${serverId}`;
    if (count('all') >= total || count(server) >= perServer || count(visitor) >= perVisitor) return null;
    const keys = ['all', server, visitor];
    for (const key of keys) add(key, 1);
    return () => {
      for (const key of keys.splice(0)) add(key, -1);
    };
  };
}

// Inside the closed-off frame there is no storage: only touching it throws, and BlueMap
// touches it while it loads its markers, whatever its settings say. So its page gets one
// that lasts as long as the page is open.
const STORAGE_FOR_THE_PAGE = `(() => {
  for (const name of ['localStorage', 'sessionStorage']) {
    const kept = new Map();
    Object.defineProperty(window, name, { value: {
      get length() { return kept.size; },
      key: (i) => [...kept.keys()][i] ?? null,
      getItem: (k) => kept.get(String(k)) ?? null,
      setItem: (k, v) => void kept.set(String(k), String(v)),
      removeItem: (k) => void kept.delete(String(k)),
      clear: () => kept.clear(),
    } });
  }
})();`;

/**
 * BlueMap's page, with the script above in front of its own.
 * @param {string} html
 * @param {import('express').Response} res
 */
function withStorage(html, res) {
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (!head) throw new Error('Not a page.');
  const at = head.index + head[0].length;
  return `${html.slice(0, at)}<script nonce="${res.locals.cspNonce}">${STORAGE_FOR_THE_PAGE}</script>${html.slice(at)}`;
}

/**
 * BlueMap's own settings, with "remember my settings" off: there is nothing that would keep them.
 * @param {string} text
 */
function withoutMemory(text) {
  const settings = JSON.parse(text);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Not a settings file.');
  return JSON.stringify({ ...settings, useCookies: false });
}

/** The two files that aren't passed on as they are. @type {Record<string, { type: string, change: (text: string, res: import('express').Response) => string }>} */
const CHANGED = {
  '/': { type: 'html', change: withStorage },
  '/index.html': { type: 'html', change: withStorage },
  '/settings.json': { type: 'json', change: withoutMemory },
};

/**
 * Serve one file of a map.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {object} options
 * @param {any} options.server
 * @param {any} options.cfg the server's map config
 * @param {string} options.file from upstreamPath
 * @param {ReturnType<typeof createSlots>} options.slots
 * @param {() => boolean} options.stillAllowed asked again after the map was looked for
 * @param {() => void} options.onMissing not there, or not allowed any more
 * @param {() => void} options.onBusy
 * @param {(err: any, target: { host: string, port: number }) => void} options.onDown the map didn't answer
 */
async function serveMapFile(req, res, { server, cfg, file, slots, stillAllowed, onMissing, onBusy, onDown }) {
  const release = slots(req, server.id);
  if (!release) return onBusy();
  /** @type {import('node:http').ClientRequest | null} */
  let upstream = null;
  const deadline = setTimeout(() => res.destroy(), MAX_TRANSFER_MS);
  res.on('close', () => {
    clearTimeout(deadline);
    release();
    if (upstream) upstream.destroy(); // the visitor is gone, so is the reason to ask
  });

  const target = await resolveTarget(server, cfg);
  if (res.destroyed) return;
  // Looking for the map takes a moment, and the answer may be another one by now.
  if (!stillAllowed()) return onMissing();

  const down = (/** @type {any} */ err) => {
    if (res.destroyed) return;
    if (res.headersSent) return void res.destroy(); // cut short, so nobody takes half a file for a whole one
    forgetTarget(server.id);
    onDown(err, target);
  };
  const changed = CHANGED[file];
  upstream = requestMap(
    // What is changed here is asked for whole and as it is.
    changed ? { method: 'GET', headers: {} } : req,
    target,
    file,
    (up) => {
      if (!PASS_STATUS.has(up.statusCode || 0)) {
        up.resume();
        return onMissing();
      }
      if (changed) return sendChanged(up, res, changed, down);
      res.status(up.statusCode || 200);
      copyHeaders(up, res);
      res.setHeader('Cache-Control', 'private, no-cache');
      res.removeHeader('Expires');
      up.pipe(res);
    },
    down
  );
}

/**
 * @param {import('node:http').IncomingMessage} up
 * @param {import('express').Response} res
 * @param {{ type: string, change: (text: string, res: import('express').Response) => string }} how
 * @param {(err: Error) => void} down
 */
function sendChanged(up, res, { type, change }, down) {
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  up.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_CHANGED_BYTES) return void up.destroy(new Error('A file of the map is too long.'));
    chunks.push(chunk);
  });
  up.on('error', down);
  up.on('end', () => {
    try {
      res.type(type).send(change(Buffer.concat(chunks).toString('utf8'), res));
    } catch (err) {
      down(/** @type {Error} */ (err));
    }
  });
}

module.exports = { setMapHeaders, upstreamPath, createSlots, serveMapFile };
