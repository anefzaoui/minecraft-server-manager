'use strict';

// The Activity page's address, as public/js/lib/tableModel.js writes it, read on
// the server: ?q=fox&sort=-when&page=2&size=50&f.type=Backup Created|Sign-In
// &f.server=Survival&f.who=~fox&f.when=2026-01-01..2026-01-31. Every part is
// checked against the lists here; what isn't known is ignored. The export reads
// the same address, so it saves what the page lists.

const db = require('../db');
const { eventLabel } = require('./labels');

const PAGE_SIZES = [25, 50, 100, 250]; // PAGE_SIZES in tableModel.js
const DEFAULT_SIZE = 50;
const PANEL = 'Panel';
const NAMES_AT_MOST = 200;

/** A server's name as a filter choice. The bar separates choices in the page, so a name can't hold one. */
const choiceName = (name) => String(name).replace(/\|/g, '/');

const unwrap = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/** A choice as tableModel.js writes it into the address. */
const encodeChoice = (name) =>
  String(name).replace(/[%|.~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);

/** One address part as a string; a repeated one (an old browser's plain form) as a list. */
const listOf = (value) =>
  (Array.isArray(value) ? value : [value])
    .filter((v) => typeof v === 'string' && v)
    .flatMap((v) => v.slice(0, 4000).split('|'))
    .map(unwrap)
    .slice(0, NAMES_AT_MOST);
const oneOf = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** The moment a day (YYYY-MM-DD) starts in a time zone, as the database writes it; null for no such day. */
function dayStart(day, timeZone, addDays = 0) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + addDays);
  if (addDays === 0 && new Date(wall).toISOString().slice(0, 10) !== day) return null;
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  const offsetAt = (ms) => {
    const p = Object.fromEntries(format.formatToParts(ms).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms;
  };
  // Twice, for the days on which the clocks change.
  const guess = wall - offsetAt(wall);
  return new Date(wall - offsetAt(guess)).toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * @param {Record<string, any>} query  req.query
 * @param {{ servers: { id: string, name: string }[], types: string[], timeZone: string }} known
 *   the servers and event types this user may see
 */
function readActivityQuery(query, { servers, types, timeZone }) {
  const { escapeLike } = require('./index');
  const where = [];
  const params = [];
  const inList = (column, values) => {
    where.push(`${column} IN (SELECT value FROM json_each(?))`);
    params.push(JSON.stringify(values));
  };

  const q = oneOf(query.q, 200);
  // Every word has to be somewhere in the row, as in the panel's other tables.
  for (const m of [...q.matchAll(/"([^"]+)"?|(\S+)/g)].slice(0, 12)) {
    const like = `%${escapeLike(m[1] ?? m[2])}%`;
    const lower = (m[1] ?? m[2]).toLowerCase();
    const worded = types.filter((t) => eventLabel(t).toLowerCase().includes(lower));
    where.push(
      `(summary LIKE ? ESCAPE '\\' OR actor LIKE ? ESCAPE '\\' OR type LIKE ? ESCAPE '\\'
        OR type IN (SELECT value FROM json_each(?)) OR server_id IN (SELECT value FROM json_each(?)))`
    );
    const named = servers.filter((s) => s.name.toLowerCase().includes(lower)).map((s) => s.id);
    params.push(like, like, like, JSON.stringify(worded), JSON.stringify(named));
  }

  const wantedTypes = listOf(query['f.type']);
  if (wantedTypes.length) {
    inList(
      'type',
      types.filter((t) => wantedTypes.includes(eventLabel(t)))
    );
  }

  const wantedServers = listOf(query['f.server']);
  if (wantedServers.length) {
    const ids = servers.filter((s) => wantedServers.includes(choiceName(s.name))).map((s) => s.id);
    const panel = wantedServers.includes(PANEL) ? 'server_id IS NULL OR ' : '';
    where.push(`(${panel}server_id IN (SELECT value FROM json_each(?)))`);
    params.push(JSON.stringify(ids));
  }

  const who = unwrap(oneOf(query['f.who'], 300).replace(/^~/, '')).trim();
  if (who) {
    where.push("actor LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLike(who)}%`);
  }

  const [from = '', to = ''] = oneOf(query['f.when'], 40).split('..');
  const since = from && dayStart(from, timeZone);
  const until = to && dayStart(to, timeZone) && dayStart(to, timeZone, 1);
  if (since) {
    where.push('created_at >= ?');
    params.push(since);
  }
  if (until) {
    where.push('created_at < ?');
    params.push(until);
  }

  // The words people see are sorted by, not the stored ones.
  const columns = {
    when: ['id', []],
    type: [
      '(SELECT value FROM json_each(?) WHERE key = events.type) COLLATE NOCASE',
      [JSON.stringify(Object.fromEntries(types.map((t) => [t, eventLabel(t)])))],
    ],
    server: ['(SELECT display_name FROM servers WHERE id = events.server_id) COLLATE NOCASE', []],
    who: ['actor COLLATE NOCASE', []],
  };
  const sort = [];
  for (const part of oneOf(query.sort, 100).split(',')) {
    const key = part.replace(/^-/, '');
    if (Object.hasOwn(columns, key) && !sort.some((s) => s.key === key)) {
      sort.push({ key, dir: part.startsWith('-') ? 'desc' : 'asc' });
    }
  }
  if (!sort.length) sort.push({ key: 'when', dir: 'desc' });
  const order = sort.map((s) => `${columns[s.key][0]} ${s.dir === 'desc' ? 'DESC' : 'ASC'}`);
  if (!sort.some((s) => s.key === 'when')) order.push('id DESC');
  const orderParams = sort.flatMap((s) => columns[s.key][1]);

  const size = PAGE_SIZES.includes(Number(query.size)) ? Number(query.size) : DEFAULT_SIZE;
  return {
    q,
    where,
    params,
    orderBy: order.join(', '),
    orderParams,
    sort,
    size,
    page: Math.max(1, Math.min(1e6, parseInt(query.page, 10) || 1)),
    filtered: where.length > 0,
  };
}

/** The address with some parts changed; empty ones are left out. */
function activityAddress(query, changes = {}) {
  const out = new URLSearchParams();
  for (const [key, value] of Object.entries({ ...query, ...changes })) {
    if (!/^(q|sort|page|size|f\.(type|server|who|when))$/.test(key)) continue;
    for (const v of Array.isArray(value) ? value : [value]) if (v) out.append(key, String(v));
  }
  return out.toString();
}

/** What the filters offer this user: their servers, and the event types they may see. */
function activityChoices(user) {
  const permissions = require('../services/permissions');
  const { knownTypes } = require('./index');
  const hidden = permissions.hiddenEventTypes(user);
  const visible = user.role === 'admin' ? null : permissions.visibleServerIds(user);
  return {
    servers: db
      .all('SELECT id, display_name AS name FROM servers WHERE deleted_at IS NULL ORDER BY display_name COLLATE NOCASE')
      .filter((s) => !visible || [...visible].includes(s.id)),
    types: knownTypes().filter((t) => !hidden.includes(t)),
  };
}

module.exports = { readActivityQuery, activityAddress, activityChoices, choiceName, encodeChoice, dayStart, PANEL };
