// Everything lib/dataTable.js decides, without a page: reading values, sorting,
// searching, filtering, saved layouts, the address of a list the server pages,
// and CSV. No DOM and no imports, so test/ui-table-model.test.js runs this same
// file in Node.
//
// A cell is { key, text, values, search, day }: what its column sorts by (null
// for blank), its text, its separate values when it holds several, extra words
// the search finds, and for a date its day (YYYY-MM-DD) in the panel's time zone.

export const PAGE_SIZES = [25, 50, 100, 250];
export const DEFAULT_SIZE = 50;
export const MIN_WIDTH = 64;
export const MAX_WIDTH = 1200;
const MAX_SORTS = 3;

// ---- Reading values ----------------------------------------------------------

/**
 * "1,234.5 cores" -> 1234.5; null when there is no number at the start.
 * People also write 1,5 for one and a half, and 1.234,5 for what the panel
 * writes as 1,234.5: a separator that can't group thousands is a decimal one.
 */
export function parseNumber(text) {
  const m = /^\s*([-+]?)((?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)?(?:[.,]\d+)*)(e[-+]?\d+)?/i.exec(String(text ?? ''));
  if (!m || !m[2]) return null;
  let digits = m[2].replace(/[ \u00a0\u202f]/g, '');
  const commas = digits.split(',').length - 1;
  const dots = digits.split('.').length - 1;
  if (commas && dots) {
    // Both: the one that comes last is the decimal one.
    const comma = digits.lastIndexOf(',') > digits.lastIndexOf('.');
    digits = comma ? digits.replaceAll('.', '').replace(',', '.') : digits.replaceAll(',', '');
  } else if (commas) {
    digits = /^(?!0)\d{1,3}(,\d{3})+$/.test(digits) ? digits.replaceAll(',', '') : digits.replace(',', '.');
  } else if (dots > 1 && /^\d{1,3}(\.\d{3})+$/.test(digits)) digits = digits.replaceAll('.', '');
  const n = Number.parseFloat(`${m[1]}${digits}${m[3] || ''}`);
  return Number.isFinite(n) ? n : null;
}

const UNITS = { b: 0, k: 1, m: 2, g: 3, t: 4 };

/** "1.5 GB" -> bytes. A bare number counts in `bare` units: bytes in a cell, MB in a filter. */
export function parseSize(text, bare = 'b') {
  const m = /^\s*([\d.,]+)\s*([kmgt]?)i?(b?)/i.exec(String(text ?? ''));
  const n = m && parseNumber(m[1]);
  if (n === null || n === undefined) return null;
  const unit = m[2] || (m[3] ? 'b' : bare);
  return n * 1024 ** UNITS[unit.toLowerCase()];
}

/** Epoch ms from the formats the panel shows: SQLite's UTC, ISO, Minecraft's "… +0000", epoch ms. */
export function parseDate(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (/^\d{10,}$/.test(text)) return Number(text);
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(Z|[+-]\d{2}:?\d{2})?$/.exec(text);
  const zone = m && (m[3] || 'Z').replace(/^([+-]\d{2})(\d{2})$/, '$1:$2');
  const ms = m ? Date.parse(`${m[1]}T${m[2]}${zone}`) : /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(text) : NaN;
  return Number.isNaN(ms) ? null : ms;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** 1.9 < 1.20 < 1.21-rc1 < 1.21 < 1.21.4; what follows a + only breaks a tie. */
export function compareVersions(a, b) {
  const parts = (v) => {
    const [core, build = ''] = String(v)
      .trim()
      .replace(/^v(?=\d)/i, '')
      .split('+');
    return { core: core.toLowerCase().match(/\d+|[a-z]+/g) || [], build };
  };
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.core.length, y.core.length); i++) {
    const p = x.core[i];
    const q = y.core[i];
    if (p === q) continue;
    // A word is a pre-release: it comes before the end of the version and before a number.
    const rank = (t) => (t === undefined ? 1 : /^\d/.test(t) ? 2 : 0);
    if (rank(p) !== rank(q)) return rank(p) - rank(q);
    const d = rank(p) === 2 ? Number(p) - Number(q) : collator.compare(p, q);
    if (d) return d;
  }
  return collator.compare(x.build, y.build);
}

/** What a column of `type` sorts a raw value by; null counts as blank. */
export function sortKey(type, raw) {
  const text = String(raw ?? '').trim();
  if (!text || text === '-') return null;
  if (type === 'number') return parseNumber(text);
  if (type === 'size') return parseSize(text);
  if (type === 'date') return parseDate(text);
  return text;
}

/**
 * What a cell says, with a space between its parts ("Fox" and "Bedrock" in two
 * spans aren't "FoxBedrock"). The words on a button are what it does, not data.
 * @param {{ childNodes: Iterable<any> }} node
 */
export function wordsOf(node) {
  let words = '';
  let sameWord = false; // a <wbr> only says where a line may end
  const walk = (from) => {
    for (const child of from.childNodes) {
      if (child.nodeType === 3) {
        words += (sameWord ? '' : ' ') + child.data;
        sameWord = false;
      } else if (child.nodeName === 'WBR') sameWord = true;
      else if (child.nodeType === 1 && !NOT_DATA.has(child.nodeName)) walk(child);
    }
  };
  walk(node);
  return words.replace(/\s+/g, ' ').trim();
}
export const NOT_DATA = new Set(['BUTTON', 'TEMPLATE', 'SCRIPT', 'STYLE']);

// ---- Sorting -----------------------------------------------------------------

/**
 * The next sort after a click on a column: its first direction, the other one,
 * then off. `add` keeps the columns already sorted by and works on this one.
 */
export function nextSort(sort, key, { add = false, first = 'asc' } = {}) {
  const now = sort.find((s) => s.key === key);
  const second = first === 'asc' ? 'desc' : 'asc';
  const dir = !now ? first : now.dir === first ? second : null;
  if (!add) return dir ? [{ key, dir }] : [];
  if (!now) return [...sort, { key, dir }].slice(-MAX_SORTS);
  return dir ? sort.map((s) => (s.key === key ? { key, dir } : s)) : sort.filter((s) => s.key !== key);
}

/**
 * Sort rows ({ cells, i }) by [{ key, dir }]. Blank cells stay last in both
 * directions, and rows that tie keep the order they came in.
 */
export function sortRows(rows, sort, columns) {
  const steps = sort
    .map(({ key, dir }) => ({ at: columns.findIndex((c) => c.key === key), sign: dir === 'desc' ? -1 : 1 }))
    .filter((s) => s.at !== -1)
    .map((s) => ({ ...s, type: columns[s.at].type }));
  return [...rows].sort((a, b) => {
    // Folders before files, whatever they are sorted by.
    if ((a.rank || 0) !== (b.rank || 0)) return (a.rank || 0) - (b.rank || 0);
    for (const { at, sign, type } of steps) {
      const x = a.cells[at].key;
      const y = b.cells[at].key;
      if (x === null || y === null) {
        if (x === y) continue;
        return x === null ? 1 : -1;
      }
      const d =
        typeof x === 'number' && typeof y === 'number'
          ? x - y
          : type === 'version'
            ? compareVersions(x, y)
            : collator.compare(x, y);
      if (d) return d * sign;
    }
    return a.i - b.i;
  });
}

// ---- Searching ---------------------------------------------------------------

/** Lower case without accents, one character at a time, so a match maps back to the text it is in. */
function fold(text) {
  let out = '';
  const from = []; // index in `text` of every character of `out`
  for (let i = 0; i < text.length; i++) {
    const plain = text[i]
      .normalize('NFD')
      .replace(/\p{M}+/gu, '')
      .toLowerCase();
    for (const c of plain) {
      out += c;
      from.push(i);
    }
  }
  from.push(text.length);
  return { out, from };
}

export const foldText = (text) => fold(String(text ?? '')).out;

/** The words of a search; "quoted words" stay together. */
export function searchTerms(query) {
  return [...String(query ?? '').matchAll(/"([^"]+)"?|(\S+)/g)]
    .map((m) => foldText(m[1] ?? m[2]).trim())
    .filter(Boolean);
}

/** Every word has to be somewhere in the row. */
export const rowHasTerms = (haystack, terms) => terms.every((t) => haystack.includes(t));

/** Where the words are in a text, as [start, end) pairs in order, overlaps joined. */
export function matchRanges(text, terms) {
  const { out, from } = fold(text);
  const hits = [];
  for (const term of terms) {
    for (let i = out.indexOf(term); i !== -1; i = out.indexOf(term, i + term.length)) {
      hits.push([from[i], from[i + term.length - 1] + 1]);
    }
  }
  hits.sort((a, b) => a[0] - b[0]);
  const joined = [];
  for (const [start, end] of hits) {
    const last = joined.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else joined.push([start, end]);
  }
  return joined;
}

// ---- Filtering ---------------------------------------------------------------

export const BLANK = '';
export const cellValues = (cell) => cell.values || [cell.text === '-' ? BLANK : cell.text];

/** The kind of filter that fits a column: 'choice', 'range', 'text' or null. */
export function filterKind(column, cells) {
  if (column.filter === 'none' || column.type === 'none') return null;
  if (column.filter) return column.filter;
  if (['number', 'size', 'date'].includes(column.type)) return 'range';
  const seen = new Set();
  for (const cell of cells) {
    for (const v of cellValues(cell)) seen.add(v);
    if (seen.size > 24) return 'text';
  }
  return seen.size > 1 && seen.size <= Math.max(2, cells.length / 2) ? 'choice' : 'text';
}

/** A filter with nothing left in it is no filter. */
export function isActiveFilter(f) {
  if (!f) return false;
  if (f.kind === 'choice') return f.values.length > 0;
  if (f.kind === 'text') return f.text.trim() !== '';
  return Boolean(f.from || f.to);
}

/** Does a cell pass? From and to are both included; a size without a unit counts in MB; dates compare by day. */
export function passesFilter(cell, filter, type) {
  if (!isActiveFilter(filter)) return true;
  if (filter.kind === 'choice') return cellValues(cell).some((v) => filter.values.includes(v));
  if (filter.kind === 'text') return foldText(cell.text).includes(foldText(filter.text.trim()));
  if (cell.key === null) return false;
  if (type === 'date') return (!filter.from || cell.day >= filter.from) && (!filter.to || cell.day <= filter.to);
  const read = (v) => (type === 'size' ? parseSize(v, 'm') : parseNumber(v));
  const from = read(filter.from);
  const to = read(filter.to);
  return (from === null || cell.key >= from) && (to === null || cell.key <= to);
}

/** The rows that match the search and every filter, except the one of column `skip` (for its own counts). */
export function filterRows(rows, { terms = [], filters = {} }, columns, skip = null) {
  const active = columns
    .map((c, at) => ({ at, type: c.type, filter: c.key === skip ? null : filters[c.key] }))
    .filter((f) => isActiveFilter(f.filter));
  if (!active.length && !terms.length) return rows;
  return rows.filter(
    (row) => active.every((f) => passesFilter(row.cells[f.at], f.filter, f.type)) && rowHasTerms(row.search, terms)
  );
}

/**
 * How many rows hold each value of a column. A value only other rows hold is
 * there with 0, and so is a `picked` one that no row holds any more: a filter
 * that is on has to stay in sight.
 */
export function countValues(allRows, rows, at, picked = []) {
  const counts = new Map(picked.map((v) => [v, 0]));
  for (const row of allRows) for (const v of cellValues(row.cells[at])) counts.set(v, 0);
  for (const row of rows) for (const v of new Set(cellValues(row.cells[at]))) counts.set(v, counts.get(v) + 1);
  return counts;
}

/** The item to go to when `gone` leaves the list: the next one in `before` that stays, or the last one before it. */
export function neighbour(before, gone, stays) {
  const at = before.indexOf(gone);
  if (at === -1) return null;
  return before.slice(at + 1).find(stays) || before.slice(0, at).findLast(stays) || null;
}

// ---- Pages -------------------------------------------------------------------

/** The page really shown, and its rows as [start, end). */
export function pageWindow(total, page, size) {
  const pages = Math.max(1, Math.ceil(total / size));
  const now = Math.min(Math.max(1, Math.trunc(page) || 1), pages);
  return { page: now, pages, start: (now - 1) * size, end: Math.min(now * size, total) };
}

// ---- The layout a browser remembers --------------------------------------------

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Move a column to a place among the others (0 = first). Locked columns keep theirs. */
export function moveColumn(order, key, to, locked = []) {
  if (locked.includes(key)) return order;
  const rest = order.filter((k) => k !== key);
  const free = rest.map((k, i) => i).filter((i) => !locked.includes(rest[i]));
  const low = free.length ? free[0] : 0;
  const high = free.length ? free.at(-1) + 1 : 0;
  rest.splice(Math.max(low, Math.min(high, to)), 0, key);
  return rest;
}

/**
 * A saved layout made safe for the columns the table has today. Whatever is
 * unknown, broken or from another version is dropped; a column that is new goes
 * where the server put it, after its neighbour.
 * @param {unknown} saved
 * @param {{ key: string, locked?: boolean, hidden?: boolean, type: string }[]} columns in the server's order
 */
export function cleanLayout(saved, columns) {
  const raw = isObject(saved) ? saved : {};
  const keys = columns.map((c) => c.key);
  const known = (k) => typeof k === 'string' && keys.includes(k);
  const list = (v) => (Array.isArray(v) ? [...new Set(v.filter(known))] : null);
  const locked = columns.filter((c) => c.locked).map((c) => c.key);

  let order = keys;
  const wanted = list(raw.order);
  if (wanted?.length) {
    order = wanted.filter((k) => !locked.includes(k));
    // Put every other column back beside the one it follows on the server's page.
    keys.forEach((k, i) => {
      if (order.includes(k)) return;
      if (locked.includes(k)) order.splice(Math.min(i, order.length), 0, k);
      else order.splice(i ? order.indexOf(keys[i - 1]) + 1 : 0, 0, k);
    });
  }

  const seen = list(raw.seen) || []; // the columns that were there when it was saved
  const off = list(raw.hidden);
  const hidden = columns
    .filter((c) => !c.locked && c.type !== 'none')
    .filter((c) => (off && seen.includes(c.key) ? off.includes(c.key) : Boolean(c.hidden)))
    .map((c) => c.key);

  const widths = {};
  for (const [k, w] of Object.entries(isObject(raw.widths) ? raw.widths : {})) {
    if (known(k) && Number.isFinite(w)) widths[k] = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(w)));
  }

  const sort = Array.isArray(raw.sort)
    ? raw.sort
        .filter((s) => isObject(s) && known(s.key) && (s.dir === 'asc' || s.dir === 'desc'))
        .filter((s) => columns.find((c) => c.key === s.key).type !== 'none')
        .map((s) => ({ key: s.key, dir: s.dir }))
        .filter((s, i, all) => all.findIndex((o) => o.key === s.key) === i)
        .slice(0, MAX_SORTS)
    : null;
  return { order, hidden, widths, sort, size: PAGE_SIZES.includes(raw.size) ? raw.size : null };
}

/** Did somebody hide or show a column? One the server sends hidden is how the table starts. */
export const columnsChosen = (hidden, columns) =>
  columns.some((c) => hidden.includes(c.key) !== Boolean(c.hidden && !c.locked));

/** The same care for the search, filters and page kept over a reload. */
export function cleanView(saved, columns) {
  const raw = isObject(saved) ? saved : {};
  const filters = {};
  for (const [k, f] of Object.entries(isObject(raw.filters) ? raw.filters : {})) {
    const column = columns.find((c) => c.key === k);
    if (!column || column.type === 'none' || !isObject(f)) continue;
    const text = (v) => (typeof v === 'string' ? v.slice(0, 200) : '');
    let clean = null;
    if (f.kind === 'choice' && Array.isArray(f.values)) {
      clean = { kind: 'choice', values: f.values.filter((v) => typeof v === 'string').slice(0, 200) };
    } else if (f.kind === 'text') clean = { kind: 'text', text: text(f.text) };
    else if (f.kind === 'range') clean = { kind: 'range', from: text(f.from), to: text(f.to) };
    if (isActiveFilter(clean)) filters[k] = clean;
  }
  return {
    q: typeof raw.q === 'string' ? raw.q.slice(0, 200) : '',
    filters,
    page: Number.isInteger(raw.page) && raw.page > 0 ? raw.page : 1,
  };
}

// ---- A list the server pages: the state is in the address ------------------------
//
//   ?q=words&sort=-when,name&page=2&size=50&f.type=started|stopped&f.size=10MB..2GB&f.name=~fox
//
// A minus sorts downwards. A choice lists its values with |, a range has .. between its
// two ends (either may be empty), a text filter starts with ~. In a value, % | . ~ are
// percent-encoded once more, so a value may hold any character.

const wrap = (v) => v.replace(/[%|.~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
/** Several names in one text, "Survival|Creative", as src/utils/choiceList.js writes them; a name may hold a bar. */
export const joinChoices = (names) => names.map(wrap).join('|');
export const splitChoices = (text) => text.split('|').filter(Boolean).map(unwrap);
const unwrap = (v) => {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
};

/** The address of a state, over the parameters that belong to something else on the page. */
export function writeAddress(params, { q = '', sort = [], filters = {}, page = 1, size = null }) {
  const out = new URLSearchParams(params);
  for (const k of [...out.keys()]) if (['q', 'sort', 'page', 'size'].includes(k) || k.startsWith('f.')) out.delete(k);
  if (q.trim()) out.set('q', q.trim());
  if (sort.length) out.set('sort', sort.map((s) => (s.dir === 'desc' ? '-' : '') + s.key).join(','));
  for (const [k, f] of Object.entries(filters)) {
    if (!isActiveFilter(f)) continue;
    if (f.kind === 'choice') out.set(`f.${k}`, joinChoices(f.values));
    else if (f.kind === 'text') out.set(`f.${k}`, `~${wrap(f.text.trim())}`);
    else out.set(`f.${k}`, `${wrap(f.from || '')}..${wrap(f.to || '')}`);
  }
  if (page > 1) out.set('page', String(page));
  if (size) out.set('size', String(size));
  return out;
}

/** The state in an address. Columns the table doesn't have are ignored. */
export function readAddress(params, columns) {
  const known = (k) => columns.some((c) => c.key === k && c.type !== 'none');
  const filters = {};
  for (const [name, value] of params) {
    const key = name.startsWith('f.') ? name.slice(2) : '';
    if (!known(key) || !value) continue;
    const range = /^(.*?)\.\.(.*)$/s.exec(value);
    if (value.startsWith('~')) filters[key] = { kind: 'text', text: unwrap(value.slice(1)) };
    else if (range) filters[key] = { kind: 'range', from: unwrap(range[1]), to: unwrap(range[2]) };
    else filters[key] = { kind: 'choice', values: value.split('|').map(unwrap) };
  }
  const sort = (params.get('sort') || '')
    .split(',')
    .map((s) => (s.startsWith('-') ? { key: s.slice(1), dir: 'desc' } : { key: s, dir: 'asc' }))
    .filter((s) => known(s.key));
  const view = cleanView({ q: params.get('q') || '', filters, page: Number(params.get('page')) }, columns);
  return { ...view, sort };
}

// ---- CSV ---------------------------------------------------------------------

/**
 * One CSV field. A text that a spreadsheet would run as a formula (it starts
 * with = + - @, their full-width forms, a tab or a line break) gets an
 * apostrophe in front, which spreadsheets read as "this is text". Player names,
 * ban reasons and file names come from outside, so this matters here.
 */
export function csvField(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  let text = String(value ?? '');
  if (/^[\s\u200b\ufeff]*[=+\-@\uff1d\uff0b\uff0d\uff20]|^[\t\r\n]/.test(text) && !/^[-+]?\d+(\.\d+)?$/.test(text)) {
    text = `'${text}`;
  }
  return /[",;\r\n\t]|^\s|\s$/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** What a CSV says for a cell: a date and a number as such, and its words when it holds none ("Permanent"). */
export function csvValue(cell, type) {
  if (cell.values || cell.worded) return cell.text;
  if (cell.key === null) return cell.text === '-' ? '' : cell.text;
  if (type === 'date') return new Date(cell.key).toISOString();
  return type === 'size' || type === 'number' ? cell.key : cell.text;
}

/** Rows of values as a CSV file: a byte order mark (so Excel reads UTF-8) and CRLF line ends. */
export function toCsv(rows) {
  return `\ufeff${rows.map((row) => row.map(csvField).join(',')).join('\r\n')}\r\n`;
}
