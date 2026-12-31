'use strict';

// The files of a signed-in live map, at /map-view/<token>/. Mounted BEFORE the
// session middleware: the frame has no cookie, its token stands for the session
// (web/mapFrames.js). Only /map/<id>/frame hands tokens out.

const path = require('node:path');
const express = require('express');
const asyncHandler = require('../middleware/asyncHandler');
const { mapFrameLimiter } = require('../middleware/rateLimit');
const logger = require('../../logger')(path.basename(__filename));
const { serializeError } = require('../../utils/logSanitize');
const { getMapConfig } = require('../../services/map');
const { getServer } = require('../../services/servers');
const mapFrames = require('../mapFrames');
const { setMapHeaders, upstreamPath, createSlots, serveMapFile } = require('../mapFiles');

const router = express.Router();
const slots = createSlots({ total: 300, perServer: 200, perVisitor: 100 });

/** Plain text: this shows inside the frame, or in answer to one of its files. */
const say = (res, status, text) => res.status(status).type('text/plain').send(text);
const ended = (res) => say(res, 404, 'This view of the map has ended. Open the map again from the panel.');

/** The server behind a token, when its map is on and may be seen right now. */
function findMap(token) {
  const serverId = mapFrames.serverFor(token);
  const server = serverId ? getServer(serverId) : null;
  const cfg = server ? getMapConfig(server.id) : null;
  return server && cfg && cfg.enabled && cfg.hostPort ? { server, cfg } : null;
}

router.use((req, res, next) => {
  setMapHeaders(res);
  next();
});
router.use(mapFrameLimiter);
router.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  res.setHeader('Allow', 'GET, HEAD');
  say(res, 405, 'Method not allowed.');
});

router.use(
  '/:token',
  asyncHandler(async (req, res) => {
    const found = findMap(req.params.token);
    if (!found) return ended(res);
    const { server, cfg } = found;
    const file = upstreamPath(req.path);
    if (!file) return say(res, 404, 'Not a file of the map.');
    await serveMapFile(req, res, {
      server,
      cfg,
      file,
      slots,
      stillAllowed: () => Boolean(findMap(req.params.token)),
      onMissing: () => say(res, 404, 'Not found.'),
      onBusy: () => say(res, 503, 'Too many files at once. Try again in a moment.'),
      onDown: (err, target) => {
        logger.warn('A live-map proxy request failed.', {
          serverId: server.id,
          target: `${target.host}:${target.port}`,
          code: err.code || 'timeout',
        });
        if (err.code === 'ENOTFOUND') {
          return say(
            res,
            502,
            `Cannot resolve the map-proxy host "${target.host}". If the panel runs in its own container, ` +
              'add `extra_hosts: ["host.docker.internal:host-gateway"]` to its compose service ' +
              '(see docker-compose.yml), or set MAP_PROXY_HOST explicitly.'
          );
        }
        say(
          res,
          502,
          'The map server is not responding. Is the Minecraft server running? BlueMap needs a minute after startup to come up.'
        );
      },
    });
  })
);

router.use((req, res) => ended(res));

// Handled here, not by the app's own handler: that one logs the address, and the address is the key.
router.use((err, req, res, next) => {
  // An address that can't even be read, like /%zz/. Anybody can send those.
  if (Number(err && err.status) < 500 && !res.headersSent) return ended(res);
  logger.error('Serving a live map failed.', { err: serializeError(err) });
  if (res.headersSent) return res.destroy();
  say(res, 500, 'The map could not be loaded.');
});

module.exports = router;
