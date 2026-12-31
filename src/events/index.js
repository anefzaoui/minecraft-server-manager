'use strict';

// Action-history service. Every panel feature routes its notable actions
// through recordEvent() so history can never drift out of sync with behavior.

const fsp = require('node:fs/promises');
const path = require('node:path');
const { nanoid } = require('nanoid');
const db = require('../db');
const { dataPath } = require('../storage/pathGuard');
const logger = require('../logger')('events');

/**
 * Record an event.
 * @param {object} e
 * @param {string|null} [e.serverId]  null for panel-global events
 * @param {string} [e.actor]          username | 'system' | 'scheduler'
 * @param {string} e.type             kebab-case event type ('started', 'config-changed', …)
 * @param {string} e.summary          human-readable one-liner
 * @param {object} [e.details]        structured payload (diffs, versions, sizes…)
 * @param {string} [e.logExcerpt]     raw text to persist alongside the event
 * @returns {number} event id
 */
// The Activity page renders a type filter built from `SELECT DISTINCT type` on
// every load. The set of distinct types is tiny and only grows, so cache it and
// only invalidate when recordEvent() writes a genuinely new one.
let distinctTypes = null;
function knownTypes() {
  if (!distinctTypes) {
    distinctTypes = db.all('SELECT DISTINCT type FROM events ORDER BY type').map((r) => r.type);
  }
  return distinctTypes;
}

function recordEvent({ serverId = null, actor = 'system', type, summary, details = {}, logExcerpt = null }) {
  if (distinctTypes && type && !distinctTypes.includes(type)) distinctTypes = null; // a new type - rebuild on next read
  let excerptRel = null;
  if (logExcerpt) {
    // nanoid suffix: two events of the same type in the same millisecond must
    // not overwrite each other's captured logs.
    excerptRel = path.posix.join('logs', serverId || '_panel', 'events', `${Date.now()}-${type}-${nanoid(4)}.log`);
    const abs = dataPath(excerptRel);
    // Cap captures at 256 KB so a runaway log can't flood the data dir.
    const content = logExcerpt.slice(-256 * 1024);
    // Write the excerpt off the event loop - these can be sizable (256 KB) and
    // recordEvent runs on hot paths (docker watcher, backups). Fire-and-forget:
    // the DB row already records the path, and excerpt reads happen later from
    // the Activity page, so a transient in-flight gap is not user-visible.
    fsp
      .mkdir(path.dirname(abs), { recursive: true })
      .then(() => fsp.writeFile(abs, content))
      .catch((err) =>
        logger.warn('Failed to persist a captured event log excerpt.', { path: excerptRel, err: err.message })
      );
  }
  const result = db.run(
    `INSERT INTO events (server_id, actor, type, summary, details_json, log_excerpt_path)
     VALUES (?, ?, ?, ?, ?, ?)`,
    serverId,
    actor,
    type,
    summary,
    JSON.stringify(details),
    excerptRel
  );
  return Number(result.lastInsertRowid);
}

/**
 * `forUser` scopes the result to what that user may see: panel-global events
 * plus those of servers they can view, minus the admin-only event types. Pass
 * it from every request handler; omit it only for internal callers (the
 * scheduler, the Discord bridge, tests) that act for the panel itself.
 */
function listEvents({
  serverId = null,
  forUser = null,
  type = null,
  typePrefix = null,
  exceptType = null,
  afterId = null,
  limit = 50,
  offset = 0,
} = {}) {
  const where = [];
  const params = [];
  if (serverId) {
    where.push('server_id = ?');
    params.push(serverId);
  }
  addUserScope(where, params, forUser);
  if (type) {
    where.push('type = ?');
    params.push(type);
  }
  if (typePrefix) {
    where.push("type LIKE ? ESCAPE '\\'");
    params.push(`${escapeLike(typePrefix)}%`);
  }
  if (exceptType) {
    where.push('type != ?');
    params.push(exceptType);
  }
  if (afterId !== null) {
    where.push('id > ?');
    params.push(afterId);
  }
  const sql = `SELECT * FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY id DESC LIMIT ? OFFSET ?`;
  const { eventDetailsFor } = require('../services/permissions'); // lazy, see addUserScope
  return db
    .all(sql, ...params, limit, offset)
    .map(hydrate)
    .map((e) => ({ ...e, details: eventDetailsFor(forUser, e.details) }));
}

/**
 * Append the per-user visibility clauses: server visibility, the admin-only
 * event types, and the ones for whoever manages a server's players. Always applied, even when the query is pinned to one server,
 * because that id may come from a query string (activity page, global export)
 * rather than an authorised route. `user` null = no scoping (internal caller).
 * Exported for the one raw query on the activity page.
 */
function addUserScope(where, params, user) {
  if (!user) return;
  // Lazy: services/permissions requires this module for recordEvent().
  const permissions = require('../services/permissions');
  if (user.role !== 'admin') {
    addServerIdsClause(where, params, permissions.visibleServerIds(user));
    const types = permissions.PLAYER_ADDRESS_EVENT_TYPES;
    where.push(`(type NOT IN (${types.map(() => '?').join(',')}) OR server_id IN (SELECT value FROM json_each(?)))`);
    params.push(...types, JSON.stringify([...permissions.serverIdsWith(user, 'players')]));
  }
  addHideTypesClause(where, params, permissions.hiddenEventTypes(user));
}

/** Append `type NOT IN (…)` for event types the caller must not see. */
function addHideTypesClause(where, params, hideTypes) {
  if (!hideTypes || hideTypes.length === 0) return;
  where.push(`type NOT IN (${hideTypes.map(() => '?').join(',')})`);
  params.push(...hideTypes);
}

/** Append `(server_id IS NULL OR server_id IN (…))` for a visibility set. */
function addServerIdsClause(where, params, serverIds) {
  if (serverIds == null) return;
  const ids = [...serverIds];
  if (ids.length === 0) {
    where.push('server_id IS NULL');
    return;
  }
  where.push('(server_id IS NULL OR server_id IN (SELECT value FROM json_each(?)))');
  params.push(JSON.stringify(ids));
}

/**
 * Escape LIKE's wildcards (`%`, `_`) and the escape char itself so user text
 * matches literally. Pair the pattern with `ESCAPE '\\'` in the SQL.
 * @param {string} text
 */
function escapeLike(text) {
  return String(text).replace(/[\\%_]/g, (c) => `\\${c}`);
}

function getEvent(id) {
  const row = db.get('SELECT * FROM events WHERE id = ?', id);
  return row ? hydrate(row) : null;
}

async function readExcerpt(event) {
  if (!event.log_excerpt_path) return null;
  try {
    return await fsp.readFile(dataPath(event.log_excerpt_path), 'utf8');
  } catch {
    return null;
  }
}

function hydrate(row) {
  return { ...row, details: safeParse(row.details_json) };
}

function safeParse(json) {
  try {
    return JSON.parse(json || '{}');
  } catch {
    return {};
  }
}

const EXPORT_LIMIT = 10000;

/**
 * Export events as a downloadable JSON or CSV string. `filter` takes what the
 * Activity page's address asks for (activityQuery.js).
 * @returns {{ filename: string, contentType: string, body: string }}
 */
function exportEvents(serverId, { format = 'json', q = '', type = '', forUser = null, filter = null } = {}) {
  const fmt = format === 'csv' ? 'csv' : 'json';
  const where = [...(filter?.where || [])];
  const params = [...(filter?.params || [])];
  if (serverId) {
    where.push('server_id = ?');
    params.push(serverId);
  }
  addUserScope(where, params, forUser);
  if (type) {
    where.push('type = ?');
    params.push(String(type));
  }
  if (q) {
    // Wildcards in the search text match literally (see escapeLike).
    const like = `%${escapeLike(q)}%`;
    where.push("(summary LIKE ? ESCAPE '\\' OR actor LIKE ? ESCAPE '\\' OR type LIKE ? ESCAPE '\\')");
    params.push(like, like, like);
  }
  const rows = db.all(
    `SELECT id, created_at, server_id, actor, type, summary, details_json FROM events
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`,
    ...params,
    EXPORT_LIMIT
  );
  const stamp = new Date().toISOString().slice(0, 10);
  const filename = `events-${serverId || 'all'}-${stamp}.${fmt}`;
  if (fmt === 'json') {
    const { eventDetailsFor } = require('../services/permissions'); // lazy, see addUserScope
    const body = JSON.stringify(
      rows.map((r) => ({
        ...r,
        details: eventDetailsFor(forUser, safeParse(r.details_json)),
        details_json: undefined,
      })),
      null,
      2
    );
    return { filename, contentType: 'application/json', body };
  }
  // Quote for CSV, and defuse spreadsheet formula injection: a cell an
  // authenticated actor can influence (actor names may start with '-' or '.',
  // server names flow into `summary`) must not be interpreted as a formula when
  // the export is opened in Excel/Sheets. Prefix a leading = + - @ tab or CR
  // with a single quote.
  const esc = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const body = ['id,created_at,server_id,actor,type,summary']
    .concat(rows.map((r) => [r.id, r.created_at, r.server_id || '', r.actor, r.type, r.summary].map(esc).join(',')))
    .join('\r\n');
  return { filename, contentType: 'text/csv', body };
}

// Prune advancement window. One pass against months of history must not
// materialize every row id + excerpt path in memory at once, nor fire thousands
// of fs.rm promises in a single Promise.allSettled, nor hold one giant
// transaction open while those file deletes churn - that was the original
// admin-prune behavior, and it's also how the daily maintenance call would
// behave. Each window deletes its excerpts, deletes its rows, then advances.
const PRUNE_BATCH = 1000;

/** Delete events (and their captured log excerpts) older than `days`. */
async function pruneEvents(days, { actor = 'system' } = {}) {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  let removedEvents = 0;
  let removedExcerpts = 0;
  // Advance by MAX(id) rather than re-querying created_at each batch so a
  // window can't re-read rows the previous DELETE just removed.
  let floor = 0;
  for (;;) {
    const rows = db.all(
      'SELECT id, log_excerpt_path FROM events WHERE created_at < ? AND id > ? ORDER BY id LIMIT ?',
      cutoff,
      floor,
      PRUNE_BATCH
    );
    if (!rows.length) break;
    for (const row of rows) {
      if (row.log_excerpt_path) {
        removedExcerpts += 1;
        // Excerpts are removed off the event loop - a prune can delete
        // thousands of files under data/logs/<id>/events, and awaiting each
        // rm keeps the memory / in-flight-promise count bounded.
        await fsp.rm(dataPath(row.log_excerpt_path), { force: true }).catch(() => {});
      }
    }
    db.run('DELETE FROM events WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(rows.map((r) => r.id)));
    removedEvents += rows.length;
    floor = rows[rows.length - 1].id;
  }
  // A prune can remove the last event of a type, so the cached filter list may
  // now offer a type that matches nothing. Drop it; knownTypes() rebuilds lazily.
  distinctTypes = null;
  if (removedEvents) {
    recordEvent({
      actor,
      type: 'events-pruned',
      summary: `Event history pruned: ${removedEvents} event(s) older than ${days} days removed.`,
    });
  }
  return { removed: removedEvents, excerpts: removedExcerpts };
}

/**
 * Whether someone stopped, killed or started a server since `sinceMs` (ms epoch,
 * second resolution like history itself). Completions count too: a Stop pressed
 * just before `sinceMs` finishes after it. Automatic restarts and scheduled
 * starts that waited ask this, so they never override what a person just did.
 * @param {string} serverId
 * @param {number} sinceMs
 */
function lifecycleActionSince(serverId, sinceMs) {
  return Boolean(
    db.get(
      `SELECT 1 AS x FROM events WHERE server_id = ?
         AND type IN ('stop-requested', 'stopped', 'kill-requested', 'killed', 'started')
         AND created_at >= datetime(?, 'unixepoch')`,
      serverId,
      Math.floor(sinceMs / 1000)
    )
  );
}

/** The newest line of the history: a mark to ask lifecycleActionAfter() about later. */
function lastEventId() {
  return db.get('SELECT COALESCE(MAX(id), 0) AS id FROM events').id;
}

/**
 * Whether somebody (a person, a schedule) asked for a stop, a restart or a start of a
 * server after the history line `eventId`. For an update that stops and starts the
 * server itself: with a mark taken after its own action, its own lines don't count.
 * The automatic restart after a crash doesn't either: nobody asked for that one.
 * @param {string} serverId
 * @param {number} eventId from lastEventId()
 * @param {{ peopleOnly?: boolean }} [opts] peopleOnly: leave out the panel's own schedules too
 */
function lifecycleActionAfter(serverId, eventId, { peopleOnly = false } = {}) {
  return Boolean(
    db.get(
      `SELECT 1 AS x FROM events WHERE server_id = ? AND id > ?
         AND type IN ('stop-requested', 'kill-requested', 'restart-requested', 'started')
         AND actor NOT IN (SELECT value FROM json_each(?))`,
      serverId,
      eventId,
      JSON.stringify(peopleOnly ? ['watcher', 'scheduler', 'system'] : ['watcher'])
    )
  );
}

module.exports = {
  escapeLike,
  recordEvent,
  lifecycleActionSince,
  lastEventId,
  lifecycleActionAfter,
  listEvents,
  addUserScope,
  getEvent,
  readExcerpt,
  exportEvents,
  pruneEvents,
  knownTypes,
};
