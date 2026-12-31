'use strict';

// PUBLIC live maps, mounted at /live-map BEFORE the session middleware: anybody
// with a server's link sees its BlueMap page here, without signing in and
// without a cookie. Off by default, switched on per server.
//
// Open to the internet, so it is narrower than the signed-in proxy (mapProxy.js):
//  - only the files BlueMap's page is made of. The path is taken apart, checked,
//    and put together again from the checked parts; the query is dropped.
//  - only a server that is up. A stopped server's address may be somebody else's.
//  - the switch is read on every request and the browser has to ask again for
//    every file, so switching it off works at once.
//  - the map runs in its own closed-off frame (mapFiles.js).
//  - an address that is off, unknown or not a map file gets the same answer.

const path = require('node:path');
const express = require('express');
const asyncHandler = require('../middleware/asyncHandler');
const { publicMapLimiter } = require('../middleware/rateLimit');
const logger = require('../../logger')(path.basename(__filename));
const { getMapConfig } = require('../../services/map');
const { getServer } = require('../../services/servers');
const publicMap = require('../../integrations/publicMap');
const { setMapHeaders, upstreamPath, createSlots, serveMapFile } = require('../mapFiles');

const router = express.Router();

// One popular map must leave room for the others, and one visitor for everybody else.
const slots = createSlots({ total: 200, perServer: 120, perVisitor: 60 });
// After a map didn't answer, visitors wait this long before it is asked again:
// looking for it asks Docker, which strangers must not be able to keep busy.
const DOWN_MS = 5000;

const UP = new Set(['running', 'starting', 'unhealthy', 'stalled']);

/** @type {Map<string, number>} serverId -> until when it counts as not answering */
const downUntil = new Map();

/** The one answer for everything that isn't there: off, unknown, or not a map file. */
function notFound(res) {
  res.status(404).render('public-map', { layout: 'bare', plain: true, title: 'Not Found', notFound: true });
}

/** On, but there is nothing to show right now. */
function notUp(res, isPage) {
  res.status(503).setHeader('Retry-After', '30');
  if (!isPage) return res.type('text/plain').send('The map is not available right now.');
  res.render('public-map', { layout: 'bare', plain: true, title: 'Map Not Available' });
}

/** The server behind a public address, when its map may be shown. */
function findMap(slug) {
  const serverId = publicMap.findBySlug(slug);
  const server = serverId ? getServer(serverId) : null;
  const cfg = server ? getMapConfig(server.id) : null;
  return server && cfg && cfg.enabled && cfg.hostPort ? { server, cfg } : null;
}

router.use((req, res, next) => {
  setMapHeaders(res);
  next();
});
router.use(publicMapLimiter);
router.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  res.status(405).setHeader('Allow', 'GET, HEAD');
  res.type('text/plain').send('Method not allowed.');
});

router.use(
  '/:slug',
  asyncHandler(async (req, res) => {
    const found = findMap(req.params.slug);
    if (!found) return notFound(res);
    const { server, cfg } = found;

    // The page loads its files relative to its own address, so it needs the slash.
    const asked = req.originalUrl.split('?')[0];
    if (req.path === '/' && !asked.endsWith('/')) return res.redirect(302, `/live-map/${req.params.slug}/`);
    const wanted = upstreamPath(req.path);
    if (!wanted) return notFound(res);
    const isPage = wanted === '/' || wanted === '/index.html';

    if (!UP.has(server.status) || (downUntil.get(server.id) || 0) > Date.now()) return notUp(res, isPage);

    await serveMapFile(req, res, {
      server,
      cfg,
      file: wanted,
      slots,
      stillAllowed: () => Boolean(findMap(req.params.slug)),
      onMissing: () => notFound(res),
      onBusy: () => notUp(res, isPage),
      onDown: (err) => {
        downUntil.set(server.id, Date.now() + DOWN_MS);
        logger.debug('A public map did not answer.', { serverId: server.id, code: err.code || 'timeout' });
        notUp(res, isPage);
      },
    });
  })
);
// No address at all.
router.use((req, res) => notFound(res));

module.exports = router;
