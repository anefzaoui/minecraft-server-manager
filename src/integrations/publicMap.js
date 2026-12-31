'use strict';

// The public link to a server's live map: off by default, switched on per
// server, with its own address. web/routes/publicMap.js serves it.

const { createPublicLink, SLUG_RE } = require('./publicLink');

// The trailing slash matters: BlueMap's page loads everything relative to it.
const link = createPublicLink({ kind: 'public-map', noun: 'map', pathFor: (slug) => `/live-map/${slug}/` });

module.exports = {
  getPublicMap: link.get,
  setPublicMap: link.set,
  findBySlug: link.findBySlug,
  SLUG_RE,
};
