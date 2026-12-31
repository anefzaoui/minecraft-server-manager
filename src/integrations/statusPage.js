'use strict';

// Public status page config (MP9). Opt-in per server; the slug is the only
// thing exposed publicly.

const { createPublicLink, SLUG_RE } = require('./publicLink');

const link = createPublicLink({ kind: 'status-page', noun: 'page', pathFor: (slug) => `/status/${slug}` });

module.exports = {
  getStatusPage: link.get,
  setStatusPage: link.set,
  findBySlug: link.findBySlug,
  SLUG_RE,
};
