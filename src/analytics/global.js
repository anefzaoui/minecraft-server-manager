'use strict';

// Global (cross-server) analytics: read-only queries over player_sessions,
// scoped to the servers a user may see (live, plus soft-deleted servers whose
// stats_kept flag is 1). All SQL for /api/analytics lives here; the route only
// parses input and shapes responses.

const db = require('../db');
const httpError = require('../utils/httpError');
const permissions = require('../services/permissions');
const settings = require('../services/settings');
const { playerKey } = require('./identity');

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const QUARTER_MS = 900_000;
const MAX_BUCKETS = 1000;
const RANGES = ['24h', '7d', '30d', '90d', 'all'];
const RANGE_MS = { '24h': DAY_MS, '7d': 7 * DAY_MS, '30d': 30 * DAY_MS, '90d': 90 * DAY_MS };
const BUCKET_MS = { '24h': 15 * 60_000, '7d': HOUR_MS, '30d': 6 * HOUR_MS, '90d': DAY_MS };

// Must match identity.playerKey.
const KEY_SQL = "COALESCE(lower(player_uuid), 'name:' || lower(player))";

// A list goes in as one JSON value: the statement cache is keyed by the SQL text,
// so a different number of servers must not make a different statement.
const IN_SCOPE = 'server_id IN (SELECT value FROM json_each(?))';
const uuidOfKey = (key) => (key.startsWith('name:') ? null : key);
const round3 = (n) => Math.round(n * 1000) / 1000;
// One collator: localeCompare() with options builds a new one for every comparison.
const nameOrder = new Intl.Collator(undefined, { sensitivity: 'base' });
const byName = (a, b) => nameOrder.compare(a.name, b.name);

/** Minimum start timestamp across sessions without spread-arg stack overflow. */
function minStartOf(sessions, fallback) {
  if (!sessions.length) return fallback;
  let min = sessions[0].start;
  for (let i = 1; i < sessions.length; i++) {
    if (sessions[i].start < min) min = sessions[i].start;
  }
  return min;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)

/**
 * The clock of an IANA time zone, fast enough to walk years of sessions. The
 * UTC offset is asked from Intl once per UTC day; only a day whose offset
 * changes (daylight saving) is looked at per quarter hour, which also fits the
 * zones that are 30 or 45 minutes off. Called with a UTC time it returns the
 * local { day, hour, dayKey }: day 0 = Monday, dayKey 'YYYY-MM-DD'.
 * @param {string} timeZone
 */
function makeLocalizer(timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  const ask = (t) => {
    /** @type {Record<string, number>} */
    const p = {};
    for (const part of fmt.formatToParts(t)) if (part.type !== 'literal') p[part.type] = Number(part.value);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - t;
  };
  /** @type {Map<number, number>} offset at the start of a UTC day */
  const dayOffsets = new Map();
  /** @type {Map<number, number>} offset at the start of a quarter hour, on days it changes */
  const quarterOffsets = new Map();
  /** @type {Map<number, string>} */
  const dayKeys = new Map();
  const memo = (map, idx, size) => {
    let off = map.get(idx);
    if (off === undefined) map.set(idx, (off = ask(idx * size)));
    return off;
  };
  const changes = (utcDay) => memo(dayOffsets, utcDay, DAY_MS) !== memo(dayOffsets, utcDay + 1, DAY_MS);
  const offsetAt = (ms) => {
    const utcDay = Math.floor(ms / DAY_MS);
    if (changes(utcDay)) return memo(quarterOffsets, Math.floor(ms / QUARTER_MS), QUARTER_MS);
    return memo(dayOffsets, utcDay, DAY_MS);
  };
  // The next time a local hour or day (`size`) ends, or the offset may change.
  const nextCut = (ms, size) => {
    const utcDay = Math.floor(ms / DAY_MS);
    const local = ms + offsetAt(ms);
    const sizeEnd = ms + size - (((local % size) + size) % size);
    const offsetEnd = changes(utcDay) ? (Math.floor(ms / QUARTER_MS) + 1) * QUARTER_MS : (utcDay + 1) * DAY_MS;
    return Math.min(sizeEnd, offsetEnd);
  };
  const dayIndex = (ms) => Math.floor((ms + offsetAt(ms)) / DAY_MS);
  const dayKeyOf = (dayIdx) => {
    let k = dayKeys.get(dayIdx);
    if (k === undefined) dayKeys.set(dayIdx, (k = new Date(dayIdx * DAY_MS).toISOString().slice(0, 10)));
    return k;
  };
  /** UTC time a local day begins (the first quarter hour that belongs to it). */
  const dayStart = (dayIdx) => {
    let lo = (dayIdx * DAY_MS - 15 * HOUR_MS) / QUARTER_MS;
    let hi = (dayIdx * DAY_MS + 15 * HOUR_MS) / QUARTER_MS;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (dayIndex(mid * QUARTER_MS) >= dayIdx) hi = mid;
      else lo = mid;
    }
    return hi * QUARTER_MS;
  };
  /** Weekday-hour slot, day * 24 + hour. */
  const slotAt = (ms) => {
    const local = ms + offsetAt(ms);
    const dayIdx = Math.floor(local / DAY_MS);
    return ((((dayIdx + 3) % 7) + 7) % 7) * 24 + Math.floor((local - dayIdx * DAY_MS) / HOUR_MS);
  };
  const localize = (ms) => {
    const slot = slotAt(ms);
    return { day: Math.floor(slot / 24), hour: slot % 24, dayKey: dayKeyOf(dayIndex(ms)) };
  };
  return Object.assign(localize, { nextCut, dayIndex, dayKeyOf, dayStart, slotAt });
}

/** @typedef {ReturnType<typeof makeLocalizer>} Localizer */

/**
 * Seconds inside each of the 7x24 local weekday-hour slots, clipped to [from, to].
 * @param {{ start: number, end: number }[]} intervals
 * @param {number} from
 * @param {number} to
 * @param {Localizer} localize
 * @returns {number[]} 168 entries, index day * 24 + hour
 */
function slotSecondsFor(intervals, from, to, localize) {
  const out = new Array(168).fill(0);
  for (let i = 0; i < intervals.length; i++) {
    const b = Math.min(intervals[i].end, to);
    for (let t = Math.max(intervals[i].start, from); t < b;) {
      const cut = Math.min(b, localize.nextCut(t, HOUR_MS));
      out[localize.slotAt(t)] += (cut - t) / 1000;
      t = cut;
    }
  }
  return out;
}

/**
 * Split [a, b) at every local midnight and add each part to its day.
 * @param {number} a
 * @param {number} b
 * @param {Localizer} localize
 * @param {(dayKey: string, ms: number) => void} add
 */
function addLocalDayMs(a, b, localize, add) {
  for (let t = a; t < b;) {
    const cut = Math.min(b, localize.nextCut(t, DAY_MS));
    add(localize.dayKeyOf(localize.dayIndex(t)), cut - t);
    t = cut;
  }
}

/**
 * Normalize player-seconds per slot by how long each weekday-hour occurs in the window.
 * @param {number[]} playerSecs 168 entries
 * @param {number[]} slotSecs 168 entries
 */
function normalizeActivity(playerSecs, slotSecs) {
  const cells = [];
  let max = 0;
  let peakCell = null;
  for (let d = 0; d < 7; d++) {
    const row = [];
    for (let h = 0; h < 24; h++) {
      const i = d * 24 + h;
      const v = slotSecs[i] > 0 ? round3(playerSecs[i] / slotSecs[i]) : 0;
      row.push(v);
      if (v > max) {
        max = v;
        peakCell = { day: d, hour: h, value: v };
      }
    }
    cells.push(row);
  }
  const hours = [];
  for (let h = 0; h < 24; h++) {
    let ps = 0;
    let ss = 0;
    for (let d = 0; d < 7; d++) {
      ps += playerSecs[d * 24 + h];
      ss += slotSecs[d * 24 + h];
    }
    hours.push(ss > 0 ? round3(ps / ss) : 0);
  }
  return { cells, max, peakCell, hours };
}

/**
 * Pack [start, end] ms intervals into a sorted Float64Array of events where
 * `t * 2 + 1` is a start and `t * 2` is an end. Ends sort before starts at the
 * same instant so back-to-back sessions don't overlap, and native Float64Array
 * sort avoids allocating 2*N JS arrays. Safe up to year 142,000 (2^52 ms).
 * @param {{ start: number, end: number }[]} intervals
 * @param {number | null} [clipFrom]
 * @param {number | null} [clipTo]
 * @returns {Float64Array}
 */
function packEvents(intervals, clipFrom = null, clipTo = null) {
  const ev = new Float64Array(intervals.length * 2);
  let n = 0;
  for (let i = 0; i < intervals.length; i++) {
    const iv = intervals[i];
    const s = clipFrom !== null && iv.start < clipFrom ? clipFrom : iv.start;
    const e = clipTo !== null && iv.end > clipTo ? clipTo : iv.end;
    if (e < s) continue;
    ev[n++] = s * 2 + 1;
    ev[n++] = e * 2;
  }
  const used = n === ev.length ? ev : ev.subarray(0, n);
  used.sort();
  return used;
}

/**
 * Peak concurrency of [start, end] ms intervals.
 * @param {{ start: number, end: number }[]} intervals
 * @param {number | null} [clipFrom]
 * @param {number | null} [clipTo]
 * @returns {{ peak: number, peakAt: number|null }}
 */
function sweepPeak(intervals, clipFrom = null, clipTo = null) {
  if (!intervals.length) return { peak: 0, peakAt: null };
  const ev = packEvents(intervals, clipFrom, clipTo);
  let cur = 0;
  let peak = 0;
  let peakAt = null;
  for (let i = 0; i < ev.length; i++) {
    const v = ev[i];
    const isStart = v % 2 === 1;
    cur += isStart ? 1 : -1;
    if (cur > peak) {
      peak = cur;
      peakAt = (v - (isStart ? 1 : 0)) / 2;
    }
  }
  return { peak, peakAt };
}

/**
 * Maximum concurrent intervals between each pair of neighbouring edges.
 * @param {{ start: number, end: number }[]} intervals
 * @param {number[]} edges ascending, one more than there are buckets
 * @param {number | null} [clipTo]
 * @returns {number[]}
 */
function peaksBetween(intervals, edges, clipTo = null) {
  const ev = packEvents(intervals, edges[0], clipTo);
  const out = new Array(edges.length - 1);
  let cur = 0;
  let e = 0;
  for (let b = 0; b < out.length; b++) {
    const bsKey = edges[b] * 2 + 1; // both ends (edge * 2) and starts (edge * 2 + 1) at the edge itself
    while (e < ev.length && ev[e] <= bsKey) {
      cur += ev[e++] % 2 === 1 ? 1 : -1;
    }
    let max = cur;
    const beKey = edges[b + 1] * 2;
    while (e < ev.length && ev[e] < beKey) {
      cur += ev[e++] % 2 === 1 ? 1 : -1;
      if (cur > max) max = cur;
    }
    out[b] = max;
  }
  return out;
}

/** peaksBetween() over `count` buckets of the same length. */
function bucketMax(intervals, start, bucketMs, count, clipTo = null) {
  return peaksBetween(
    intervals,
    Array.from({ length: count + 1 }, (_, i) => start + i * bucketMs),
    clipTo
  );
}

/**
 * Bucket edges from the one `from` falls in up to at least `now`. Buckets of a
 * day or more begin at local midnight, so a day with daylight saving is 23 or
 * 25 hours long instead of moving every later day by an hour.
 * @param {number} from
 * @param {number} now
 * @param {number} bucketMs
 * @param {Localizer} localize
 * @returns {number[]}
 */
function bucketEdges(from, now, bucketMs, localize) {
  const edges = [];
  if (bucketMs < DAY_MS) {
    for (let t = Math.floor(from / bucketMs) * bucketMs; ; t += bucketMs) {
      edges.push(t);
      if (t >= now && edges.length > 1) return edges;
    }
  }
  for (let day = localize.dayIndex(from); ; day += Math.round(bucketMs / DAY_MS)) {
    edges.push(localize.dayStart(day));
    if (edges[edges.length - 1] >= now && edges.length > 1) return edges;
  }
}

/**
 * Pick the bucket size for a range, grown so the bucket count stays near MAX_BUCKETS.
 * @param {string} range
 * @param {number} spanMs window length (used for 'all')
 */
function chooseBucketMs(range, spanMs) {
  let ms = BUCKET_MS[range] || (spanMs <= 400 * DAY_MS ? DAY_MS : 7 * DAY_MS);
  if (spanMs / ms > MAX_BUCKETS) ms = Math.ceil(spanMs / MAX_BUCKETS / ms) * ms;
  return ms;
}

// ---------------------------------------------------------------------------
// Scope (reuses servers + permissions.visibleServerIds, matching History)

/**
 * @typedef {{ id: string, name: string, icon: string|null, accent: string|null, type: string|null, deleted: boolean, deletedAt?: string }} ServerMeta
 */

/**
 * The servers a user may see analytics for: live servers plus (when `deleted`
 * is true) soft-deleted servers whose `stats_kept` flag is set.
 * @param {{ id: string, role: string }} user
 * @param {{ servers?: string[], deleted?: boolean }} [opts]
 * @returns {{ ids: string[], meta: Map<string, ServerMeta> }}
 */
function scope(user, { servers, deleted = false } = {}) {
  /** @type {Map<string, ServerMeta>} */
  const meta = new Map();
  const visible = permissions.visibleServerIds(user);
  const sql = deleted
    ? 'SELECT id, display_name, icon, accent, type, deleted_at FROM servers WHERE deleted_at IS NULL OR stats_kept = 1 ORDER BY display_name COLLATE NOCASE'
    : 'SELECT id, display_name, icon, accent, type, deleted_at FROM servers WHERE deleted_at IS NULL ORDER BY display_name COLLATE NOCASE';
  for (const r of db.all(sql)) {
    if (!visible.has(r.id)) continue;
    const isDeleted = Boolean(r.deleted_at);
    meta.set(r.id, {
      id: r.id,
      name: r.display_name,
      icon: r.icon,
      accent: r.accent,
      type: r.type,
      deleted: isDeleted,
      ...(isDeleted ? { deletedAt: r.deleted_at } : {}),
    });
  }
  if (servers && servers.length) {
    const wanted = new Set(servers);
    for (const id of [...meta.keys()]) if (!wanted.has(id)) meta.delete(id);
  }
  return { ids: [...meta.keys()], meta };
}

/** Meta for one server the user may see (live, or deleted with kept stats), else null. */
function visibleMeta(user, id) {
  const r = db.get(
    'SELECT id, display_name, icon, accent, type, deleted_at, stats_kept FROM servers WHERE id = ? AND (deleted_at IS NULL OR stats_kept = 1)',
    id
  );
  if (!r || !permissions.visibleServerIds(user).has(id)) return null;
  const isDeleted = Boolean(r.deleted_at);
  return {
    id,
    name: r.display_name,
    icon: r.icon,
    accent: r.accent,
    type: r.type,
    deleted: isDeleted,
    ...(isDeleted ? { deletedAt: r.deleted_at } : {}),
  };
}

/** True for live servers the user may view and deleted ones with kept stats they may still see. */
function canSeeServer(user, id) {
  return visibleMeta(user, id) !== null;
}

// ---------------------------------------------------------------------------
// Data access

/** Window start in ms (null = all time) for a range. */
function rangeFrom(range, now) {
  return RANGE_MS[range] ? now - RANGE_MS[range] : null;
}

function normRange(range) {
  return RANGES.includes(range) ? range : '30d';
}

/** Sargable WHERE fragment + bound value for a player key (uses idx_sessions_uuid / idx_sessions_name_nouuid). */
function keyFilter(key) {
  if (!key) return { sql: '', params: [] };
  if (key.startsWith('name:')) return { sql: ' AND player_uuid IS NULL AND lower(player) = ?', params: [key.slice(5)] };
  return { sql: ' AND player_uuid = ?', params: [key] };
}

/**
 * Sessions overlapping [fromMs, now] with parsed bounds (open sessions end at now).
 * Uses a UNION ALL when bounded so SQLite can range-scan idx_sessions_server_ended
 * instead of falling back to a full scan on `(ended_at IS NULL OR ended_at >= ?)`.
 * A `+` keeps SQLite off an index that would be slower: started_at <= now is true
 * for every session, and reading them all is quicker in table order.
 * @returns {{ serverId: string, key: string, uuid: string|null, name: string, start: number, end: number, startedAt: string, open: boolean }[]}
 */
function loadSessions(ids, fromMs, now, key) {
  if (!ids.length) return [];
  const scopeJson = JSON.stringify(ids);
  const nowIso = new Date(now).toISOString();
  const kf = keyFilter(key);
  let rows;
  if (fromMs === null) {
    const everything = !key && ids.length > 1 ? '+' : '';
    rows = db.all(
      `SELECT server_id, player, player_uuid, started_at, ended_at FROM player_sessions
        WHERE ${everything}${IN_SCOPE} AND +started_at <= ?${kf.sql}`,
      scopeJson,
      nowIso,
      ...kf.params
    );
  } else {
    const fromIso = new Date(fromMs).toISOString();
    rows = db.all(
      `SELECT server_id, player, player_uuid, started_at, ended_at FROM player_sessions
        WHERE ${IN_SCOPE} AND ended_at >= ? AND +started_at <= ?${kf.sql}
       UNION ALL
       SELECT server_id, player, player_uuid, started_at, ended_at FROM player_sessions
        WHERE ${IN_SCOPE} AND ended_at IS NULL AND +started_at <= ?${kf.sql}`,
      scopeJson,
      fromIso,
      nowIso,
      ...kf.params,
      scopeJson,
      nowIso,
      ...kf.params
    );
  }
  const out = new Array(rows.length);
  let n = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const start = Date.parse(r.started_at);
    const end = r.ended_at ? Date.parse(r.ended_at) : now;
    if (Number.isNaN(start) || Number.isNaN(end) || end < start) continue;
    const k = playerKey(r.player_uuid, r.player);
    out[n++] = {
      serverId: r.server_id,
      key: k,
      uuid: uuidOfKey(k),
      name: r.player,
      start,
      end,
      startedAt: r.started_at,
      open: !r.ended_at,
    };
  }
  if (n !== out.length) out.length = n;
  return out;
}

/**
 * Aggregate per (server, player) play time and session counts from an already-
 * loaded sessions array, clipped to [from, now]. `last` and `online` hold for
 * all time too: whoever played in the window played their latest session in it.
 * @returns {{ serverId: string, key: string, uuid: string|null, name: string, nameAt: string, secs: number, sessions: number, last: number, online: boolean }[]}
 */
function aggregatePlayStats(sessions, from, now) {
  /** @type {Map<string, Map<string, any>>} */
  const servers = new Map();
  const out = [];
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    let players = servers.get(s.serverId);
    if (!players) servers.set(s.serverId, (players = new Map()));
    let e = players.get(s.key);
    if (!e) {
      e = {
        serverId: s.serverId,
        key: s.key,
        uuid: s.uuid,
        name: s.name,
        nameAt: s.startedAt,
        ms: 0,
        secs: 0,
        sessions: 0,
        last: 0,
        online: false,
      };
      players.set(s.key, e);
      out.push(e);
    }
    const ms = Math.min(s.end, now) - (from !== null && s.start < from ? from : s.start);
    if (ms > 0) e.ms += ms;
    if (from === null || s.start >= from) e.sessions += 1;
    if (s.end > e.last) e.last = s.end;
    if (s.open) e.online = true;
    if (s.startedAt >= e.nameAt) {
      e.name = s.name;
      e.nameAt = s.startedAt;
    }
  }
  for (const e of out) e.secs = Math.round(e.ms / 1000);
  return out.filter((e) => e.ms > 0 || e.sessions > 0);
}

/** All-time first/last activity per (server, player). Map key `${serverId}\0${key}`. */
function seenStats(ids, now, key) {
  const out = new Map();
  if (!ids.length) return out;
  const kf = keyFilter(key);
  for (const r of db.all(
    `SELECT server_id, ${KEY_SQL} AS k, MIN(started_at) AS first_at, MAX(COALESCE(ended_at, ?)) AS last_at,
            MAX(ended_at IS NULL) AS open
       FROM player_sessions
      WHERE ${IN_SCOPE}${kf.sql}
      GROUP BY server_id, k`,
    new Date(now).toISOString(),
    JSON.stringify(ids),
    ...kf.params
  )) {
    out.set(`${r.server_id}\0${r.k}`, {
      serverId: r.server_id,
      key: r.k,
      firstSeen: r.first_at,
      lastSeen: r.last_at,
      online: Boolean(r.open),
    });
  }
  return out;
}

/** Per-server last-active time and online flag (avoids per-player GROUP BY). */
function serverSeenStats(ids, now) {
  const out = new Map();
  if (!ids.length) return out;
  const nowIso = new Date(now).toISOString();
  for (const id of ids) {
    const open = db.get('SELECT 1 AS x FROM player_sessions WHERE server_id = ? AND ended_at IS NULL LIMIT 1', id);
    if (open) {
      out.set(id, { lastSeen: nowIso, online: true });
      continue;
    }
    const last = db.get(
      'SELECT ended_at FROM player_sessions WHERE server_id = ? AND ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 1',
      id
    );
    if (last) out.set(id, { lastSeen: last.ended_at, online: false });
  }
  return out;
}

/** Collapse per-server entries to one record per player, newest name wins. */
function groupByPlayer(entries) {
  const byKey = new Map();
  for (const e of entries) {
    let p = byKey.get(e.key);
    if (!p) {
      p = { key: e.key, uuid: e.uuid, name: e.name, nameAt: '', playSeconds: 0, sessions: 0, last: 0, online: false };
      p.serverIds = new Set();
      byKey.set(e.key, p);
    }
    p.playSeconds += e.secs;
    p.sessions += e.sessions;
    p.serverIds.add(e.serverId);
    p.last = Math.max(p.last, e.last);
    p.online = p.online || e.online;
    if (e.nameAt >= p.nameAt) {
      p.name = e.name;
      p.nameAt = e.nameAt;
    }
  }
  return byKey;
}

// ---------------------------------------------------------------------------
// Internal builders sharing a pre-loaded sessions array

function buildSummary(ids, meta, sessions, from, now) {
  if (!ids.length) {
    return {
      playSeconds: 0,
      uniquePlayers: 0,
      sessions: 0,
      peakOnline: 0,
      peakAt: null,
      busiestServer: null,
      serverCount: 0,
    };
  }
  const entries = aggregatePlayStats(sessions, from, now);
  const perServer = new Map();
  const players = new Set();
  let playSeconds = 0;
  let sessionCount = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    playSeconds += e.secs;
    sessionCount += e.sessions;
    players.add(e.key);
    perServer.set(e.serverId, (perServer.get(e.serverId) || 0) + e.secs);
  }
  let busiest = null;
  for (const [id, secs] of perServer) {
    if (secs > 0 && (!busiest || secs > busiest.playSeconds)) {
      busiest = { id, name: meta.get(id).name, playSeconds: secs };
    }
  }
  const { peak, peakAt } = sweepPeak(sessions, from, now);
  return {
    playSeconds,
    uniquePlayers: players.size,
    sessions: sessionCount,
    peakOnline: peak,
    peakAt: peakAt === null ? null : new Date(peakAt).toISOString(),
    busiestServer: busiest,
    serverCount: ids.length,
    _entries: entries,
  };
}

function buildOnlineSeries(ids, meta, sessions, range, from, now, split, timezone = settings.getTimezone()) {
  const effectiveFrom = from === null ? minStartOf(sessions, now - DAY_MS) : from;
  const bucketMs = chooseBucketMs(range, Math.max(1, now - effectiveFrom));
  const edges = bucketEdges(effectiveFrom, now, bucketMs, makeLocalizer(timezone));
  const start = edges[0];
  const buckets = edges.slice(0, -1).map((t) => new Date(t).toISOString());
  let series;
  if (split) {
    const by = new Map(ids.map((id) => [id, []]));
    for (let i = 0; i < sessions.length; i++) by.get(sessions[i].serverId).push(sessions[i]);
    series = ids.map((id) => ({
      serverId: id,
      name: meta.get(id).name,
      values: peaksBetween(by.get(id), edges, now),
    }));
  } else {
    series = [{ serverId: null, name: 'All servers', values: peaksBetween(sessions, edges, now) }];
  }
  return { bucketMs, start: new Date(start).toISOString(), buckets, series };
}

function buildHours(sessions, from, now, timezone) {
  const effectiveFrom = from === null ? minStartOf(sessions, now) : from;
  const localize = makeLocalizer(timezone);
  const playerSecs = slotSecondsFor(sessions, effectiveFrom, now, localize);
  const slotSecs = slotSecondsFor([{ start: effectiveFrom, end: now }], effectiveFrom, now, localize);
  return { timezone, weekStartsOn: 'monday', ...normalizeActivity(playerSecs, slotSecs) };
}

// ---------------------------------------------------------------------------
// Public queries

/**
 * Combined Overview payload in one session query: summary tiles, online series,
 * weekday-hour heatmap, per-server playtime bars, and top 10 players.
 * @param {{ id: string, role: string }} user
 * @param {{ servers?: string[], deleted?: boolean, range?: string, split?: boolean }} [opts]
 */
function overview(user, opts = {}) {
  const range = normRange(opts.range);
  const { ids, meta } = scope(user, opts);
  const now = Date.now();
  const from = rangeFrom(range, now);
  const sessions = loadSessions(ids, from, now);
  const timezone = settings.getTimezone();

  const sum = buildSummary(ids, meta, sessions, from, now);
  const entries = sum._entries || [];
  delete sum._entries;

  const online = buildOnlineSeries(ids, meta, sessions, range, from, now, Boolean(opts.split), timezone);
  const hours = buildHours(sessions, from, now, timezone);

  // Play Time by Server (sorted desc, including idle servers).
  const byServerMap = new Map(ids.map((id) => [id, { ...meta.get(id), playSeconds: 0, players: 0, sessions: 0 }]));
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const r = byServerMap.get(e.serverId);
    r.playSeconds += e.secs;
    r.sessions += e.sessions;
    r.players += 1;
  }
  const servers = [...byServerMap.values()].sort((a, b) => b.playSeconds - a.playSeconds || byName(a, b));

  // Top 10 players by play time.
  const topPlayers = [...groupByPlayer(entries).values()]
    .sort((a, b) => b.playSeconds - a.playSeconds || byName(a, b))
    .slice(0, 10)
    .map((p) => ({
      key: p.key,
      uuid: p.uuid,
      name: p.name,
      playSeconds: p.playSeconds,
      sessions: p.sessions,
      servers: [...p.serverIds].map((id) => ({ id, deleted: meta.get(id).deleted })),
    }));

  return { summary: sum, online, hours, servers, topPlayers };
}

/**
 * @param {{ id: string, role: string }} user
 * @param {{ servers?: string[], deleted?: boolean, range?: string }} [opts]
 */
function summary(user, opts = {}) {
  const range = normRange(opts.range);
  const { ids, meta } = scope(user, opts);
  const now = Date.now();
  const from = rangeFrom(range, now);
  const sessions = loadSessions(ids, from, now);
  const sum = buildSummary(ids, meta, sessions, from, now);
  delete sum._entries;
  return sum;
}

/**
 * Concurrent-players time series.
 * @returns {{ bucketMs: number, start: string, buckets: string[], series: { serverId: string|null, name: string, values: number[] }[] }}
 */
function onlineSeries(user, opts = {}) {
  const range = normRange(opts.range);
  const { ids, meta } = scope(user, opts);
  const now = Date.now();
  const from = rangeFrom(range, now);
  const sessions = loadSessions(ids, from, now);
  return buildOnlineSeries(ids, meta, sessions, range, from, now, Boolean(opts.split));
}

/** One row per in-scope server (including idle ones). */
function serverRows(user, opts = {}) {
  const range = normRange(opts.range);
  const { ids, meta } = scope(user, opts);
  if (!ids.length) return [];
  const now = Date.now();
  const from = rangeFrom(range, now);
  const sessions = loadSessions(ids, from, now);
  const rows = new Map(
    ids.map((id) => [
      id,
      {
        ...meta.get(id),
        playSeconds: 0,
        players: 0,
        sessions: 0,
        peakOnline: 0,
        lastActive: null,
        online: false,
      },
    ])
  );
  for (const e of aggregatePlayStats(sessions, from, now)) {
    const r = rows.get(e.serverId);
    r.playSeconds += e.secs;
    r.sessions += e.sessions;
    r.players += 1;
  }
  const byServer = new Map(ids.map((id) => [id, []]));
  for (let i = 0; i < sessions.length; i++) byServer.get(sessions[i].serverId).push(sessions[i]);
  for (const [id, list] of byServer) rows.get(id).peakOnline = sweepPeak(list, from, now).peak;
  for (const [id, s] of serverSeenStats(ids, now)) {
    const r = rows.get(id);
    r.lastActive = s.lastSeen;
    if (s.online) r.online = true;
  }
  const list = [...rows.values()];
  const sorters = {
    playtime: (a, b) => b.playSeconds - a.playSeconds || byName(a, b),
    players: (a, b) => b.players - a.players || byName(a, b),
    peak: (a, b) => b.peakOnline - a.peakOnline || byName(a, b),
    lastActive: (a, b) => (b.lastActive || '').localeCompare(a.lastActive || '') || byName(a, b),
    name: byName,
  };
  return list.sort(sorters[opts.sort] || sorters.playtime);
}

/** Per-player and per-local-day breakdown of one server. 404 unless the user may see it. */
/** @param {{ range?: string }} [opts] */
function serverDetail(user, id, opts = {}) {
  const r = normRange(opts.range);
  const server = visibleMeta(user, id);
  if (!server) throw httpError(404, 'That server was not found.');
  const now = Date.now();
  const from = rangeFrom(r, now);
  const sessions = loadSessions([id], from, now);
  const players = [...groupByPlayer(aggregatePlayStats(sessions, from, now)).values()]
    .map((p) => ({
      key: p.key,
      uuid: p.uuid,
      name: p.name,
      playSeconds: p.playSeconds,
      sessions: p.sessions,
      lastSeen: new Date(p.last).toISOString(),
      online: p.online,
    }))
    .sort((a, b) => b.playSeconds - a.playSeconds || a.name.localeCompare(b.name));

  // Bucket daily play time in the panel's own time zone.
  const localize = makeLocalizer(settings.getTimezone());
  /** @type {Map<string, number>} */
  const dayMs = new Map();
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    const a = from !== null && s.start < from ? from : s.start;
    const b = s.end > now ? now : s.end;
    addLocalDayMs(a, b, localize, (dayKey, ms) => dayMs.set(dayKey, (dayMs.get(dayKey) || 0) + ms));
  }
  const daily = [...dayMs.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([day, ms]) => ({ day, playSeconds: Math.round(ms / 1000) }));

  return { server, players, daily };
}

// Searching, sorting and "Load More" each ask again for the same players, so the
// last list is kept for a few seconds unless a session started or ended meanwhile.
const PLAYERS_KEPT_MS = 15_000;
let lastPlayers = { id: '', until: 0, list: [] };

function playersInRange(ids, range, now) {
  const scopeJson = JSON.stringify(ids);
  const newest = db.get('SELECT MAX(id) AS id FROM player_sessions').id;
  const open = db.get(`SELECT COUNT(*) AS n FROM player_sessions WHERE ${IN_SCOPE} AND ended_at IS NULL`, scopeJson).n;
  const id = [range, newest, open, scopeJson].join(' ');
  if (lastPlayers.id !== id || now >= lastPlayers.until) {
    const from = rangeFrom(range, now);
    const list = [...groupByPlayer(aggregatePlayStats(loadSessions(ids, from, now), from, now)).values()];
    lastPlayers = { id, until: now + PLAYERS_KEPT_MS, list };
  }
  return lastPlayers.list;
}

/** Paged, searchable player list across the scoped servers. */
function playerRows(user, opts = {}) {
  const range = normRange(opts.range);
  const { ids, meta } = scope(user, opts);
  const limit = Math.min(200, Math.max(1, Math.trunc(Number(opts.limit)) || 50));
  const offset = Math.max(0, Math.trunc(Number(opts.cursor)) || 0);
  if (!ids.length) return { rows: [], total: 0, nextCursor: null };
  const now = Date.now();
  const q = String(opts.q || '')
    .trim()
    .toLowerCase();
  const players = playersInRange(ids, range, now).filter(
    (p) => !q || p.name.toLowerCase().includes(q) || p.key.startsWith(q)
  );
  const sorters = {
    playtime: (a, b) => b.playSeconds - a.playSeconds || byName(a, b),
    lastSeen: (a, b) => b.last - a.last || byName(a, b),
    name: byName,
    serverCount: (a, b) => b.serverIds.size - a.serverIds.size || b.playSeconds - a.playSeconds || byName(a, b),
  };
  players.sort(sorters[opts.sort] || sorters.playtime);
  const page = players.slice(offset, offset + limit).map((p) => ({
    key: p.key,
    uuid: p.uuid,
    name: p.name,
    playSeconds: p.playSeconds,
    sessions: p.sessions,
    lastSeen: new Date(p.last).toISOString(),
    online: p.online,
    firstSeen: [...seenStats([...p.serverIds], now, p.key).values()].map((s) => s.firstSeen).sort()[0] || null,
    servers: [...p.serverIds].map((id) => ({ id, name: meta.get(id).name, deleted: meta.get(id).deleted })),
  }));
  const next = offset + limit;
  return { rows: page, total: players.length, nextCursor: next < players.length ? next : null };
}

/** One player across every server the user may see (deleted ones included). */
/** @param {{ range?: string }} [opts] */
function playerDetail(user, key, opts = {}) {
  const r = normRange(opts.range);
  const { ids, meta } = scope(user, { deleted: true });
  const now = Date.now();
  const seen = seenStats(ids, now, key);
  if (!seen.size) throw httpError(404, 'That player was not found.');
  const from = rangeFrom(r, now);
  const sessions = loadSessions(ids, from, now, key);
  const stats = new Map(aggregatePlayStats(sessions, from, now).map((e) => [e.serverId, e]));
  const servers = [...seen.values()]
    .map((s) => ({
      id: s.serverId,
      name: meta.get(s.serverId).name,
      deleted: meta.get(s.serverId).deleted,
      playSeconds: stats.get(s.serverId)?.secs || 0,
      sessions: stats.get(s.serverId)?.sessions || 0,
      firstSeen: s.firstSeen,
      lastSeen: s.lastSeen,
      online: s.online,
    }))
    .sort((a, b) => b.playSeconds - a.playSeconds || a.name.localeCompare(b.name));
  const kf = keyFilter(key);
  const recent = db.all(
    `SELECT server_id, player, started_at, ended_at FROM player_sessions
      WHERE ${IN_SCOPE}${kf.sql} ORDER BY started_at DESC LIMIT 20`,
    JSON.stringify(ids),
    ...kf.params
  );

  // Stacked per-local-day play time across servers.
  const localize = makeLocalizer(settings.getTimezone());
  /** @type {Map<string, Record<string, number>>} */
  const days = new Map();
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    const a = from !== null && s.start < from ? from : s.start;
    const b = s.end > now ? now : s.end;
    addLocalDayMs(a, b, localize, (dayKey, ms) => {
      let byServer = days.get(dayKey);
      if (!byServer) {
        byServer = {};
        days.set(dayKey, byServer);
      }
      byServer[s.serverId] = (byServer[s.serverId] || 0) + ms;
    });
  }
  const daily = [...days.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([day, byServerMs]) => {
      /** @type {Record<string, number>} */
      const byServer = {};
      for (const [sid, ms] of Object.entries(byServerMs)) byServer[sid] = Math.round(ms / 1000);
      return { day, byServer };
    });

  return {
    player: { key, uuid: uuidOfKey(key), name: recent[0] ? recent[0].player : key.replace(/^name:/, '') },
    servers,
    daily,
    recentSessions: recent.map((s) => ({
      serverId: s.server_id,
      serverName: meta.get(s.server_id).name,
      startedAt: s.started_at,
      endedAt: s.ended_at,
    })),
  };
}

/**
 * Average activity per weekday and hour, in the panel time zone. Computed from
 * sessions (open ones run to now), clipped to the window. Without `player` the
 * value is the average number of players online in that slot; with a player key
 * it is the share (0-1) of that slot they were online. Monday-first.
 * @param {{ id: string, role: string }} user
 * @param {{ servers?: string[], deleted?: boolean, range?: string, player?: string, now?: number }} [opts]
 */
function activityByHour(user, opts = {}) {
  const range = normRange(opts.range);
  const now = opts.now || Date.now();
  const timezone = settings.getTimezone();
  const { ids } = opts.player ? scope(user, { deleted: true }) : scope(user, opts);
  const from = rangeFrom(range, now);
  const sessions = loadSessions(ids, from, now, opts.player);
  return buildHours(sessions, from, now, timezone);
}

module.exports = {
  overview,
  activityByHour,
  makeLocalizer,
  slotSecondsFor,
  normalizeActivity,
  RANGES,
  scope,
  canSeeServer,
  summary,
  onlineSeries,
  serverRows,
  serverDetail,
  playerRows,
  playerDetail,
  sweepPeak,
  bucketMax,
  bucketEdges,
  chooseBucketMs,
};
