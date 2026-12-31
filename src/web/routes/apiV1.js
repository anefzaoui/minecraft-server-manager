'use strict';

// Public, token-authed API. Mounted at /api/v1 in web/app.js BEFORE the session
// and requireAuth - it takes a Bearer token (services/apiTokens.js), never a
// session cookie. Every GET reads the in-memory live cache + DB, exactly like
// GET /api/servers/live and the public /status page; no Docker call per
// request, so anonymous-scale traffic cannot exhaust the daemon.
//
// The only writes are start, stop and restart, for keys an admin gave that
// permission on servers picked one by one. Their rules are in
// services/outsidePower.js, shared with the Discord bot.

const express = require('express');
const { z } = require('zod');
const { makeJsonErrorHandler } = require('../middleware/jsonErrorHandler');
const { bearerAuth, readOrPower } = require('../middleware/apiToken');
const { publicApiIpLimiter, publicApiTokenLimiter } = require('../middleware/rateLimit');
const settings = require('../../services/settings');
const servers = require('../../services/servers');
const db = require('../../db');
const apiTokens = require('../../services/apiTokens');
const liveCache = require('../../services/liveCache');
const outsidePower = require('../../services/outsidePower');
const asyncHandler = require('../middleware/asyncHandler');
const httpError = require('../../utils/httpError');
const { serverStatusView } = require('../../services/publicStatus');
const { renderMetrics } = require('../../utils/promMetrics');

const router = express.Router();

// Disabled => 404 (indistinguishable from "this route does not exist"), so the
// surface leaks nothing about its own existence when an admin has turned it off.
router.use((req, res, next) => {
  if (!settings.isPublicApiEnabled()) return res.status(404).json({ ok: false, error: 'Not found' });
  next();
});
router.use(publicApiIpLimiter); // cheapest guard first: per-IP cap on pre-auth probing
router.use(readOrPower); // 405 on anything but a GET or a power POST, before any token/DB work
router.use(bearerAuth); // 401 unless a live, unrevoked, unexpired token
router.use(publicApiTokenLimiter); // the documented per-token budget

// Live data only changes as fast as the live cache refreshes (seconds), so let a
// client or shared dashboard reuse a 200 briefly instead of spending its rate
// limit on identical polls. `private` + `Vary: Authorization` keep a shared
// cache from serving one token's view to another. Applied to the 200 only: a
// 400/404/429 must never be cached, and the status is not known until the
// response is written, so the header is set at writeHead time.
const LIVE_MAX_AGE_S = 5;
function briefCache(req, res, next) {
  const writeHead = res.writeHead;
  res.writeHead = function patchedWriteHead(...args) {
    if (res.statusCode === 200) {
      res.setHeader('Cache-Control', `private, max-age=${LIVE_MAX_AGE_S}`);
      res.vary('Authorization');
    }
    return writeHead.apply(this, args);
  };
  next();
}

/** @param {import('express').Request} req */
function inScope(req, id) {
  return apiTokens.scopeAllowsServer(req.apiTokenScope, id);
}

router.get('/servers', briefCache, (req, res) => {
  const rows = servers.listServers().filter((s) => inScope(req, s.id));
  const views = rows.map(serverStatusView);
  res.json({
    ok: true,
    total: views.length,
    online: views.filter((v) => v.state === 'running').length,
    sleeping: views.filter((v) => v.state === 'sleeping').length,
    servers: views,
  });
});

// Prometheus scrape target. Same token auth, scope filtering, and rate limit as
// the JSON routes (Prometheus: `authorization: { credentials: <token> }`); reads
// only the in-memory live cache, so a scrape never touches Docker.
router.get('/metrics', briefCache, (req, res) => {
  const rows = servers.listServers().filter((s) => inScope(req, s.id));
  const per = (pick) =>
    rows.map((row) => ({
      labels: { server_id: row.id, name: row.display_name },
      value: pick(row, serverStatusView(row), liveCache.get(row.id)),
    }));
  const MB = 1024 * 1024;
  const body = renderMetrics([
    {
      name: 'msm_servers',
      help: 'Servers visible to this token.',
      samples: [{ value: rows.length }],
    },
    {
      name: 'msm_server_up',
      help: '1 when the server is running, or asleep and waiting for a player. 0 otherwise.',
      samples: per((row, v) => (v.state === 'running' || v.state === 'sleeping' ? 1 : 0)),
    },
    {
      name: 'msm_server_sleeping',
      help: '1 when the server is asleep because nobody plays, 0 otherwise.',
      samples: per((row, v) => (v.state === 'sleeping' ? 1 : 0)),
    },
    {
      name: 'msm_server_cpu_percent',
      help: 'Container CPU use as a percent of one core.',
      samples: per((row, v) => v.cpuPct),
    },
    {
      name: 'msm_server_memory_bytes',
      help: 'Container memory in use.',
      samples: per((row, v) => (v.memoryMb == null ? null : v.memoryMb * MB)),
    },
    {
      name: 'msm_server_memory_limit_bytes',
      help: 'Container memory limit.',
      samples: per((row, v) => (v.memoryLimitMb == null ? null : v.memoryLimitMb * MB)),
    },
    {
      name: 'msm_server_uptime_seconds',
      help: 'Seconds since the server container started.',
      samples: per((row, v) => v.uptimeSeconds),
    },
    {
      name: 'msm_server_players_online',
      help: 'Players currently online.',
      samples: per((row, v) => (v.players ? v.players.online : null)),
    },
    {
      name: 'msm_server_players_max',
      help: 'Player slots.',
      samples: per((row, v) => (v.players ? v.players.max : null)),
    },
    {
      name: 'msm_server_tps',
      help: 'Ticks per second over the last minute, where the server reports it.',
      samples: per((row, v, live) => (live.perf ? live.perf.tps1 : null)),
    },
    {
      name: 'msm_server_mspt',
      help: 'Mean milliseconds per tick, where the server reports it.',
      samples: per((row, v, live) => (live.perf ? live.perf.mspt : null)),
    },
  ]);
  res.type('text/plain; version=0.0.4; charset=utf-8').send(body);
});

const idParam = z.object({
  id: z
    .string()
    .trim()
    .regex(/^srv_[A-Za-z0-9_-]{1,40}$/, 'Invalid server id.'),
});

/**
 * Resolve :id to a server this token may see, or answer 400/404 and return
 * null. Same 404 for "unknown" and "out of scope" - no existence oracle.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
function scopedServer(req, res) {
  const { id } = idParam.parse(req.params); // 400 via makeJsonErrorHandler
  const row = servers.getServer(id);
  if (!row || !inScope(req, id)) {
    res.status(404).json({ ok: false, error: 'Server not found.' });
    return null;
  }
  return row;
}

router.get('/servers/:id', briefCache, (req, res) => {
  const row = scopedServer(req, res);
  if (!row) return;
  res.json({ ok: true, server: serverStatusView(row) });
});

const limitQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

// Who is online right now (from the live cache, no RCON call) plus the most
// recent play sessions. Names only: no UUIDs, IPs, or per-player files.
router.get('/servers/:id/players', briefCache, (req, res) => {
  const row = scopedServer(req, res);
  if (!row) return;
  const { limit } = limitQuery.parse(req.query);
  const live = liveCache.get(row.id).players;
  const sessions = db
    .all(
      'SELECT player, started_at, ended_at FROM player_sessions WHERE server_id = ? ORDER BY started_at DESC LIMIT ?',
      row.id,
      limit
    )
    .map((s) => ({ player: s.player, startedAt: s.started_at, endedAt: s.ended_at, open: !s.ended_at }));
  res.json({
    ok: true,
    online: live ? live.online : null,
    max: live ? live.max : null,
    names: live ? live.names : null,
    sessions,
  });
});

// Backup history, newest first. No file paths or checksums: this is a status
// feed, not a download surface.
router.get('/servers/:id/backups', briefCache, (req, res) => {
  const row = scopedServer(req, res);
  if (!row) return;
  const { limit } = limitQuery.parse(req.query);
  const backups = db
    .all(
      'SELECT id, filename, size_bytes, reason, note, created_at FROM backups WHERE server_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
      row.id,
      limit
    )
    .map((b) => ({
      id: b.id,
      filename: b.filename,
      sizeBytes: b.size_bytes,
      reason: b.reason,
      note: b.note,
      createdAt: `${b.created_at.replace(' ', 'T')}Z`, // SQLite keeps UTC without saying so
    }));
  res.json({ ok: true, backups });
});

// Start, stop and restart. Answers when the action has finished, like the
// panel's own buttons; a stop waits for the world to save. A server the key does
// not cover is a 404, a covered one with a read-only key a 403.
for (const action of outsidePower.ACTION_NAMES) {
  router.post(
    `/servers/:id/${action}`,
    asyncHandler(async (req, res) => {
      const { id } = idParam.parse(req.params);
      const token = req.apiToken;
      try {
        const row = await outsidePower.requestPower({
          action,
          serverId: id,
          actor: `API key "${token.label}"`,
          via: 'with an API key',
          turnKey: `key:${token.id}`,
          covers: (serverId) => inScope(req, serverId),
          assertMayAct: () => {
            if (!apiTokens.mayPower(token, id)) {
              throw httpError(403, 'This key can only read. An admin can let it start, stop, and restart servers.');
            }
          },
          details: { tokenId: token.id },
        });
        res.json({ ok: true, server: serverStatusView(row) });
      } catch (err) {
        if (err.retryAfterSec) res.set('Retry-After', String(err.retryAfterSec));
        throw err;
      }
    })
  );
}

// Terminal 404: the surface is self-contained. Without this an unknown path
// under /api/v1 would fall through into the session-authenticated /api stack.
router.use((req, res) => res.status(404).json({ ok: false, error: 'Not found' }));

router.use(makeJsonErrorHandler('api-v1'));

module.exports = router;
