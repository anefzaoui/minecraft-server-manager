'use strict';

// The signed-in live map. The map port is never exposed to the browser: everything
// flows through the panel. These addresses check the session; the map itself runs in
// its own closed-off frame and is served from /map-view/<token>/ (routes/mapView.js).
//
//   /map/<id>/       a page with the map in full size
//   /map/<id>/frame  what a frame points at: sends it to its own address
//   /map/<id>/renew  the page around the frame, saying that it is still open

const path = require('node:path');
const express = require('express');
const logger = require('../../logger')(path.basename(__filename));
const { getMapConfig } = require('../../services/map');
const { getServer } = require('../../services/servers');
const permissions = require('../../services/permissions');
const mapFrames = require('../mapFrames');

const router = express.Router();

router.use('/:id', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    logger.debug('Rejected a non-GET request to the map proxy.', { serverId: req.params.id, method: req.method });
    return res.status(405).send('Method not allowed');
  }
  const server = getServer(req.params.id);
  const visible = server && permissions.can(req.user, server.id, 'view');
  const cfg = visible ? getMapConfig(server.id) : { enabled: false };
  if (!server || !visible || !cfg.enabled || !cfg.hostPort) {
    logger.debug('Rejected a map proxy request for a server without a live map.', { serverId: req.params.id });
    return res.status(404).send('Live map is not enabled for this server');
  }
  res.locals.mapServer = server;
  next();
});

router.get('/:id', (req, res) => {
  const server = res.locals.mapServer;
  res.render('map-full', { layout: 'bare', title: `${server.display_name} Map`, serverId: server.id });
});

router.get('/:id/frame', (req, res) => {
  const token = mapFrames.open({ sid: req.sessionID, userId: req.user.id, serverId: res.locals.mapServer.id });
  res.setHeader('Cache-Control', 'no-store');
  res.redirect(302, `/map-view/${token}/`);
});

router.get('/:id/renew', (req, res) => {
  res.json({ ok: true, renewed: mapFrames.renew(req.sessionID, res.locals.mapServer.id) });
});

router.use((req, res) => res.status(404).send('Not found'));

module.exports = router;
