'use strict';

// What of a server card changes while the dashboard is open: its place in two of the
// orders (a lower number comes first), and its power buttons. The page is rendered with
// these and /api/servers/live keeps sending them.

// What needs a look comes first, then what runs.
const STATUS_RANK = {
  crashed: 0,
  stalled: 1,
  unhealthy: 2,
  'over-quota': 3,
  running: 4,
  starting: 5,
  updating: 6,
  sleeping: 7,
  stopped: 8,
};

/** @param {string} status */
const statusRank = (status) => STATUS_RANK[status] ?? 9;

/** The one started last comes first, one that never ran last. @param {string | null} at last_started_at */
const startedOrder = (at) => -(Date.parse(`${String(at).replace(' ', 'T')}Z`) || 0);

const UP = new Set(['running', 'starting', 'unhealthy', 'stalled']);

/** Which power buttons a row shows: 'up' Restart and Stop, 'asleep' Start and Stop, 'down' Start. @param {string} status */
const powerOf = (status) => (UP.has(status) ? 'up' : status === 'sleeping' ? 'asleep' : 'down');

module.exports = { statusRank, startedOrder, powerOf };
