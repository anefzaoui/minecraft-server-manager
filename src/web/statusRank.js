'use strict';

// How the dashboard sorts by status: what needs a look or is in use comes first.
// The page is rendered with these ranks and /api/servers/live keeps sending them.

const STATUS_RANK = {
  running: 0,
  unhealthy: 1,
  starting: 2,
  stalled: 3,
  updating: 4,
  crashed: 5,
  'over-quota': 6,
  sleeping: 7,
  stopped: 8,
};

/** @param {string} status */
module.exports = (status) => STATUS_RANK[status] ?? 9;
