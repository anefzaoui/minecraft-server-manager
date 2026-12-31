'use strict';

// What somebody outside the panel may see of a server: the shape /api/v1
// answers with and the Discord bot words its replies from. Reads the DB row and
// the in-memory live cache only, never Docker.

const liveCache = require('./liveCache');
const wake = require('./wake');

// Public status vocabulary - a stable v1 contract that insulates callers from
// internal status churn (e.g. 'unhealthy', 'stalled', 'over-quota').
/** @type {Record<string, 'running' | 'starting' | 'stopped' | 'sleeping' | 'crashed'>} */
const STATE_MAP = {
  running: 'running',
  unhealthy: 'running',
  stalled: 'starting',
  starting: 'starting',
  updating: 'starting',
  stopped: 'stopped',
  sleeping: 'sleeping',
  crashed: 'crashed',
  'over-quota': 'stopped',
};

/**
 * Lean, Docker-free public shape. Deliberately NOT serverVM() / publicServer()
 * - those carry env, ports, docker overrides, notes, and the rcon cipher.
 * @param {Record<string, any>} row  a rowToServer() result
 */
function serverStatusView(row) {
  const state = STATE_MAP[row.status] || 'stopped';
  // The cache lets go of a server a moment after it stopped, and an answer to a stop
  // is quicker than that: no uptime or players from the run that just ended.
  const over = state === 'stopped' || state === 'sleeping' || state === 'crashed';
  const live = over ? { stats: null, startedAt: null, players: null } : liveCache.get(row.id);
  return {
    id: row.id,
    name: row.display_name,
    type: row.type,
    state,
    joinWakes: row.status === 'sleeping' && wake.describe(row).joinWakes,
    cpuPct: live.stats ? live.stats.cpuPct : null,
    memoryMb: live.stats ? Math.round((live.stats.memUsedBytes || 0) / 1024 / 1024) : null,
    memoryLimitMb: row.container_memory_mb ?? null,
    uptimeSeconds: live.startedAt
      ? Number.isFinite(Date.parse(live.startedAt))
        ? Math.max(0, Math.floor((Date.now() - Date.parse(live.startedAt)) / 1000))
        : null
      : null,
    players: live.players ? { online: live.players.online, max: live.players.max } : null,
  };
}

module.exports = { serverStatusView };
