'use strict';

// The orders of the server cards that change while the dashboard is open. The page
// is rendered with these numbers and /api/servers/live keeps sending them; a lower
// one comes first.

// What needs a look or is in use comes first.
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
const statusRank = (status) => STATUS_RANK[status] ?? 9;

/** The one started last comes first, one that never ran last. @param {string | null} at last_started_at */
const startedOrder = (at) => -(Date.parse(`${String(at).replace(' ', 'T')}Z`) || 0);

module.exports = { statusRank, startedOrder };
