// The panel's data table: sort, search, filter, arrange and export any
// server-rendered .table-base. Mark the table and describe its columns; app.js
// loads this file where a page has one, and without JavaScript the table stays
// the full, plain table the server sent.
//
//   <table class="table-base table-stack" data-table="players" data-table-noun="player|players">
//     <th data-col="name" data-locked>Player</th>
//     <th data-col="seen" data-type="date" data-first="desc">Last Seen</th>
//     <th data-col="roles" data-quick>Roles</th>
//     <th data-type="none">Actions</th>
//
// <th>  data-col     the column's name in saved layouts and addresses (keep it stable)
//       data-type    text (default) | number | size | date | version | none (buttons, ticks)
//       data-filter  choice | range | text | none (default: what fits the values)
//       data-quick   its choices are also one-click chips above the table
//       data-first   desc: the first click sorts downwards
//       data-sort    asc | desc: how the server sorted it, or the first sort
//       data-locked  can't be moved or hidden;  data-hidden: hidden until asked for
//       A column with nothing in any row stays out of the way until something is in it.
// <td>  data-value   what it sorts by, when that isn't its text (bytes, a number, a rank)
//       data-text    its words for filters, search and CSV, when the cell holds more than that
//       data-values  several values, "Whitelisted|Operator" (names through choiceList or joinChoices);  data-search: more words to find it by
//       A date column reads data-ts / data-ts-ago by itself.
// <tr>  data-rank    0, 1, …: rows with a lower one come first whatever the sort (folders before files)
//       data-pin     a row that isn't data and always stays on top ("..")
// A tick or button inside a sortable <th> carries data-th-tool, so it stays out of the sort button.
//
// Rows may come, go and change at any time; the table notices. A page's own
// filter can hide rows with the `hidden` class. Page scripts:
//
//   const table = enhanceTable(el)    the controller (the same one every time)
//   table.matching()                  the <tr>s that match, on every page of the table (builds them all)
//   table.sum('size')                 what those add up to, without building them
//   table.shown()                     the <tr>s on screen;  table.reveal(tr) goes to one
//   table.setSearch(q)  table.setFilter('status', { kind: 'choice', values: ['Online'] })
//   el 'msm:table' event              after every change, detail { matching, total }
//
// A list of thousands: the server renders the first rows and sends the rest as
// JSON, and a row is built when it first comes on screen. The page's script says
// how, before app.js gets to the table:
//
//   enhanceTable(el, { items, cells, build })
//     cells(item)   { status: { value, text, values, search }, … } by data-col, as on a <td>;
//                   shown: what the cell will say, when that isn't its value ("2d ago")
//     build(item)   its <tr>, cells in the order of the header
//
// A short list whose rows never change (the kinds of storage) takes data-table-bar="none":
// its headers sort, without a search box above them.
//
// A list the server pages itself adds data-table-server, data-total, data-page
// and data-size: then every change goes to the address (see writeAddress in
// tableModel.js) and only columns with data-server-sort / data-server-filter
// offer it.

import * as model from './tableModel.js';
import { formatDate, panelTimezone } from './datetime.js';
import { escapeHtml } from './format.js';
import { iconSvg } from './icons.js';
import { openModal } from './modal.js';
import { focusables } from './overlay.js';
import { openPopover } from './popover.js';
import { enhanceSelect, syncSelectTrigger } from './select.js';
import { toast } from './toast.js';

const BAR_FROM_ROWS = 8; // fewer rows are read faster than searched (input.css keeps the bar's room by the same number)
const phone = window.matchMedia('(width < 40rem)');
const tables = new WeakMap(); // <table> -> controller
const byName = new Map();

const h = (tag, className = '', html = '') => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (html) el.innerHTML = html;
  if (tag === 'input' || tag === 'select') el.dataset.noGuard = ''; // finding a row changes nothing that could be saved
  return el;
};
const button = (className, html, attrs = {}) => {
  const el = h('button', className, html);
  el.type = 'button';
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};

const kbd = (name) => `<kbd>${name}</kbd>`;
const nameOf = (el) => el.dataset.tip || el.getAttribute('aria-label') || el.textContent.trim();

let dayFormat = null;
/** The day of a moment in the panel's time zone, as YYYY-MM-DD. */
function dayOf(ms) {
  dayFormat ||= new Intl.DateTimeFormat('en-CA', {
    timeZone: panelTimezone(),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return dayFormat.format(ms);
}

/** What a column makes of a cell: a <td>, or what `cells` gave for a row that isn't built yet. */
function readCell(cell, column) {
  if (!cell || column.type === 'none') return { key: null, text: '', values: null, more: '' };
  const td = cell instanceof Element ? cell : null;
  const { value, text, values, search, shown } = td ? td.dataset : cell;
  const several = values === undefined ? null : model.splitChoices(values);
  const words = text ?? (several ? several.join(', ') : td ? model.wordsOf(td) : String(shown ?? value ?? ''));
  let raw = value ?? words;
  if (td && column.type === 'date' && value === undefined) {
    const stamp = td.matches('[data-ts], [data-ts-ago]') ? td : td.querySelector('[data-ts], [data-ts-ago]');
    if (stamp) raw = stamp.dataset.ts || stamp.dataset.tsAgo;
  }
  const key = model.sortKey(column.type, raw);
  return {
    key,
    text: words,
    values: several && (several.length ? several : [model.BLANK]),
    worded: text !== undefined, // its words say more than its value, so a CSV gets them
    more: search || '',
    get day() {
      return key === null ? '' : dayOf(key);
    },
  };
}

/** Where a letter of a text is that lies in several nodes: the node and the place in it. */
function placeIn(nodes, at) {
  for (const node of nodes) {
    if (at <= node.data.length) return [node, at];
    at -= node.data.length;
  }
  return [nodes.at(-1), nodes.at(-1).data.length];
}

/** One data row. Its cells are read when something first asks for them. */
class Row {
  /** @param {{ tr?: HTMLTableRowElement, item?: object }} from its <tr>, or what one is built from */
  constructor(table, { tr = null, item = null }, i) {
    this.table = table;
    this.tr = tr; // null until it is built
    this.item = item;
    this.i = i; // the server's order
    this.rank = Number(tr?.dataset.rank ?? item?.rank) || 0;
    this.off = !tr;
    this.stamp = 0; // the layout its cells were last arranged for
    this.tds = tr && [...tr.cells]; // by column, in the server's order
  }

  get el() {
    if (!this.tr) {
      this.tr = this.table.more.build(this.item);
      this.tds = [...this.tr.cells];
      this.tr.toggleAttribute('data-dt-off', this.off);
      this.table.index?.set(this.tr, this);
    }
    return this.tr;
  }

  get cells() {
    if (!this.read) {
      const from = this.tr ? null : this.table.more.cells(this.item);
      this.read = this.table.columns.map((c, at) => readCell(from ? from[c.key] : this.tds[at], c));
    }
    return this.read;
  }

  get search() {
    this.words ||= model.foldText(this.cells.map((c) => `${c.text} ${c.more}`).join('\n'));
    return this.words;
  }

  changed() {
    this.read = null;
    this.words = null;
  }

  /** A script replaced cells: the ones still here keep their column, new ones fill the free ones in order. */
  remap() {
    const now = [...this.el.cells];
    const fresh = now.filter((td) => !this.tds.includes(td));
    if (!fresh.length) return;
    this.tds = this.tds.map((td) => (now.includes(td) ? td : fresh.shift()));
    this.stamp = 0;
  }
}

const store = (kind) => ({
  get(key) {
    try {
      return JSON.parse(window[kind].getItem(key));
    } catch {
      return null; // blocked, or not ours
    }
  },
  set(key, value) {
    try {
      if (value === null) window[kind].removeItem(key);
      else window[kind].setItem(key, JSON.stringify(value));
    } catch {
      /* a full or blocked store only means nothing is remembered */
    }
  },
});
const layouts = store('localStorage');
const views = store('sessionStorage');

class DataTable {
  constructor(table, more) {
    this.table = table;
    this.more = more;
    this.name = table.dataset.table || table.id || 'table';
    [this.one, this.many] = (table.dataset.tableNoun || 'row|rows').split('|');
    this.server = table.dataset.tableServer !== undefined;
    this.body = table.tBodies[0];
    this.ths = [...table.tHead.rows[0].cells];
    this.columns = this.ths.map((th, i) => this.readColumn(th, i));
    this.layoutKey = `msm-table:${this.name}`;
    this.viewKey = `msm-table-view:${this.name}:${location.pathname}${location.search}`; // a folder's search isn't the next one's
    this.stamp = 1;
    this.panel = null;
    this.blank = new Set(); // columns with nothing in any row
    this.lookForBlank = true;

    this.rows = [];
    this.notes = []; // rows that aren't data, such as "Loading…" across all columns
    this.pins = [...this.body.rows].filter((el) => el.dataset.pin !== undefined);
    for (const el of this.body.rows) this.addRow(el);
    for (const item of more?.items || []) this.place({ item });
    // The column of buttons stays in view when the table is wider than its box.
    this.endAt = this.columns.at(-1).type === 'none' ? this.columns.length - 1 : -1;

    this.serverSort = this.columns.filter((c) => c.sort).map((c) => ({ key: c.key, dir: c.sort }));
    this.loadState();
    this.buildFrame();
    this.buildHead();
    this.observer = new MutationObserver((records) => this.onChange(records));
    this.layoutChanged({ save: false });
    this.apply({ resort: true, say: false });
    this.watchWidth();
    table.dataset.dtState = 'ready';
  }

  readColumn(th, i) {
    const label = th.textContent.trim();
    const d = th.dataset;
    const type = d.type || (!label || /^actions$/i.test(label) ? 'none' : 'text');
    const slug = label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    return {
      key: d.col || slug || `column-${i + 1}`,
      label: label || `Column ${i + 1}`,
      type,
      filter: this.server && d.serverFilter === undefined ? 'none' : d.filter,
      sortable: type !== 'none' && (!this.server || d.serverSort !== undefined),
      quick: d.quick !== undefined,
      first: d.first || 'asc',
      sort: d.sort || null,
      locked: d.locked !== undefined || type === 'none',
      hidden: d.hidden !== undefined,
    };
  }

  // ---- Rows ------------------------------------------------------------------

  addRow(el, atStart = false) {
    if (this.pins.includes(el)) return;
    if (el.cells.length !== this.columns.length) {
      this.notes.push(el);
      return;
    }
    this.place({ tr: el }, atStart);
  }

  place(from, atStart = false) {
    const ends = this.rows.length ? [this.lowest, this.highest] : [0, -1];
    const i = atStart ? ends[0] - 1 : ends[1] + 1;
    this.lowest = Math.min(ends[0], i);
    this.highest = Math.max(ends[1], i);
    this.rows.push(new Row(this, from, i));
  }

  rowOf(node) {
    const el = (node.nodeType === 1 ? node : node.parentElement)?.closest('tr');
    this.index ||= new Map(this.rows.filter((r) => r.tr).map((r) => [r.tr, r]));
    return el ? this.index.get(el) : undefined;
  }

  onChange(records) {
    let arrived = false;
    let changed = false;
    for (const record of records) {
      if (record.target === this.body) {
        for (const el of record.removedNodes) {
          if (el.nodeName !== 'TR' || el.parentNode === this.body) continue;
          this.rows = this.rows.filter((r) => r.tr !== el);
          this.notes = this.notes.filter((n) => n !== el);
          this.index = null;
          arrived = true;
        }
        for (const el of record.addedNodes) {
          if (el.nodeName !== 'TR' || el.parentNode !== this.body || this.rowOf(el) || this.notes.includes(el))
            continue;
          this.addRow(el, record.previousSibling === null);
          this.index = null;
          arrived = true;
        }
      } else {
        const row = this.rowOf(record.target);
        if (!row) continue;
        if (record.target === row.tr && record.type === 'childList') row.remap();
        row.changed();
        changed = true;
      }
    }
    if (!arrived && !changed) return;
    this.lookForBlank = true;
    this.resortSoon ||= arrived;
    if (this.soon) return;
    this.soon = requestAnimationFrame(() => {
      this.soon = 0;
      const resort = this.resortSoon;
      this.resortSoon = false;
      // A row that only changed keeps its place until someone sorts again: it
      // must not jump away from under the mouse that just pressed its button.
      this.apply({ resort, say: false });
    });
  }

  // ---- What is remembered ------------------------------------------------------

  loadState() {
    this.layout = model.cleanLayout(layouts.get(this.layoutKey), this.columns);
    const [visit] = performance.getEntriesByType('navigation');
    const back = visit && visit.type !== 'navigate';
    if (this.server) {
      const at = model.readAddress(new URLSearchParams(location.search), this.columns);
      this.state = { ...at, sort: at.sort.length ? at.sort : this.serverSort };
      return;
    }
    // Search, filters and page live through a reload (many actions end in one)
    // and Back, but a fresh visit starts with the whole list.
    const view = model.cleanView(back ? views.get(this.viewKey) : null, this.columns);
    this.state = { ...view, sort: this.layout.sort || this.serverSort };
  }

  saveLayout() {
    const { order, hidden, widths, size, sort } = this.layout;
    const plain =
      order.every((k, i) => k === this.columns[i].key) &&
      !Object.keys(widths).length &&
      !size &&
      !sort &&
      !model.columnsChosen(hidden, this.columns);
    const seen = this.columns.map((c) => c.key);
    layouts.set(this.layoutKey, plain ? null : { order, hidden, seen, widths, size, sort });
  }

  saveView() {
    const { q, filters, page } = this.state;
    const plain = !q && page === 1 && !Object.keys(filters).length;
    views.set(this.viewKey, plain ? null : { q, filters, page });
  }

  get size() {
    if (this.server) return Number(this.table.dataset.size) || model.DEFAULT_SIZE;
    return this.layout.size || model.DEFAULT_SIZE;
  }

  // ---- Changes ---------------------------------------------------------------

  /** Change the search, sort, filters or page. Anything but a page change goes back to page one. */
  change(patch, { resort = false } = {}) {
    Object.assign(this.state, { page: 1 }, patch);
    if (this.server) {
      const params = model.writeAddress(new URLSearchParams(location.search), {
        ...this.state,
        size: this.askedSize || new URLSearchParams(location.search).get('size'),
      });
      const query = params.toString();
      this.table.setAttribute('aria-busy', 'true');
      location.assign(location.pathname + (query ? `?${query}` : ''));
      return;
    }
    this.apply({ resort });
  }

  sortBy(key, add = false) {
    const column = this.columns.find((c) => c.key === key);
    const sort = model.nextSort(this.state.sort, key, { add, first: column.first });
    this.layout.sort = sort.length || this.serverSort.length ? sort : null;
    if (!this.server) this.saveLayout();
    this.change({ sort }, { resort: true });
  }

  setSearch(q) {
    this.change({ q });
    if (this.searchBox && this.searchBox.value !== q) this.searchBox.value = q;
  }

  setFilter(key, filter) {
    const filters = { ...this.state.filters };
    if (model.isActiveFilter(filter)) filters[key] = filter;
    else delete filters[key];
    this.change({ filters });
  }

  toggleChoice(key, value) {
    const now = this.state.filters[key]?.values || [];
    const values = now.includes(value) ? now.filter((v) => v !== value) : [...now, value];
    this.setFilter(key, { kind: 'choice', values });
  }

  clear() {
    if (this.searchBox) this.searchBox.value = '';
    this.change({ q: '', filters: {} });
  }

  // ---- Working out and drawing ---------------------------------------------------

  apply({ resort = false, say = true } = {}) {
    // Rows a script changed a moment ago, before the observer got to say so.
    if (this.observer) this.onChange(this.observer.takeRecords());
    this.findBlank();
    const { state, columns } = this;
    if (resort || !this.sorted) {
      this.sorted = model.sortRows(this.rows, this.server ? [] : state.sort, columns);
    }
    this.terms = model.searchTerms(state.q);
    const open = this.sorted.filter((r) => !r.tr?.classList.contains('hidden'));
    this.found = this.server ? open : model.filterRows(open, { terms: this.terms, filters: state.filters }, columns);
    this.total = this.server ? Number(this.table.dataset.total) || open.length : this.rows.length;
    const pager = this.server
      ? model.pageWindow(this.total, Number(this.table.dataset.page) || 1, this.size)
      : model.pageWindow(this.found.length, state.page, this.size);
    state.page = pager.page;
    this.pager = pager;

    this.observer.disconnect();
    this.drawRows(this.server ? this.found : this.found.slice(pager.start, pager.end));
    this.drawBar();
    this.drawFoot();
    this.drawHead();
    this.mark();
    this.observe();

    if (!this.server) this.saveView();
    this.panel?.sync();
    if (say) this.announce();
    this.table.dispatchEvent(
      new CustomEvent('msm:table', { detail: { matching: this.found.length, total: this.total } })
    );
  }

  observe() {
    this.observer.observe(this.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'data-value', 'data-values', 'data-text', 'data-search', 'data-ts', 'data-ts-ago'],
    });
  }

  drawRows(rows) {
    const active = this.body.contains(document.activeElement) ? document.activeElement : null;
    const before = this.onScreen || [];
    const on = new Set(rows);
    for (const row of this.rows) {
      const off = !on.has(row);
      if (row.off === off) continue;
      row.off = off;
      row.tr?.toggleAttribute('data-dt-off', off);
    }
    for (const note of this.notes) note.toggleAttribute('data-dt-off', this.rows.length > 0);
    // The rows on screen go first, in order; only the ones out of place move.
    let at = this.pins.length ? this.pins.at(-1).nextElementSibling : this.body.firstElementChild;
    for (const row of rows) {
      if (row.el === at) at = at.nextElementSibling;
      else this.body.insertBefore(row.el, at);
      if (row.stamp !== this.stamp) {
        this.arrange(row.el, row.tds);
        row.stamp = this.stamp;
      }
    }
    this.onScreen = rows;
    this.keepFocus(active, before);
    // A list the server pages has no rows at all when its search finds nothing.
    const asked = this.server && Boolean(this.state.q || Object.keys(this.state.filters).length);
    const none = !this.found.length && (this.rows.length > 0 || asked);
    this.empty.classList.toggle('hidden', !none);
    if (none) {
      const words = this.state.q.trim();
      this.empty.firstElementChild.textContent = words
        ? `No ${this.many} match "${words}"${Object.keys(this.state.filters).length ? ' with these filters' : ''}.`
        : `No ${this.many} match these filters.`;
    }
    this.table.classList.toggle('dt-none', none && !this.pins.length);
  }

  /** Remember which control of which row has the focus, for when that row goes. */
  watchFocus() {
    this.body.addEventListener('focusin', ({ target }) => {
      const row = this.rowOf(target);
      const at = row ? row.tds.indexOf(target.closest('td')) : -1;
      if (at === -1) return;
      const peers = focusables(row.tds[at]);
      this.focused = { row, el: target, at, nth: peers.indexOf(target), of: peers.length, name: nameOf(target) };
    });
    this.body.addEventListener('focusout', (e) => {
      if (e.relatedTarget) this.focused = null; // it went somewhere else
    });
    document.addEventListener('pointerdown', (e) => !this.body.contains(e.target) && (this.focused = null), true);
  }

  /** A row that moves keeps the focus. One that goes hands it to the same control of the next row, to the search, or to the table. */
  keepFocus(active, before) {
    const { focused } = this;
    const nowhere = document.activeElement === document.body || document.activeElement === active;
    if (!focused || !nowhere) return;
    const { row, el, at, nth, of, name } = focused;
    if (this.onScreen.includes(row) && el.isConnected && el.getClientRects().length) {
      if (active && document.activeElement !== active) active.focus({ preventScroll: true });
      return;
    }
    const next = this.onScreen.includes(row) ? row : model.neighbour(before, row, (r) => this.onScreen.includes(r));
    let to = window.matchMedia('(pointer: coarse)').matches ? null : this.searchBox; // no keyboard over the page for that
    if (next) {
      const peers = focusables(next.tds[at]);
      to = peers.find((p) => nameOf(p) === name) || (peers.length === of && peers[nth]) || peers[0];
      to ||= focusables(next.el)[0];
    }
    to?.focus({ preventScroll: true });
    if (document.activeElement !== document.body) return;
    this.table.tabIndex = -1;
    this.table.focus({ preventScroll: true });
  }

  /** Which columns have nothing in any row. Only this page's rows of a list the server pages are known, so all stay. */
  findBlank() {
    if (!this.lookForBlank) return;
    this.lookForBlank = false;
    const empty = (row, at) => {
      const { text } = row.cells[at];
      return (text === '' || text === '-') && !row.tds?.[at]?.querySelector('a, button, input, select, img, svg');
    };
    const blank = this.columns.filter(
      (c, at) =>
        !this.server && c.type !== 'none' && !c.locked && this.rows.length && this.rows.every((row) => empty(row, at))
    );
    if (blank.length === this.blank.size && blank.every((c) => this.blank.has(c.key))) return;
    this.blank = new Set(blank.map((c) => c.key));
    this.layoutChanged({ save: false });
  }

  /** Is this column off the screen, by choice or because it is empty? */
  isHidden(key) {
    return this.layout.hidden.includes(key) || this.blank.has(key);
  }

  /** Put a row's cells in the order of the layout and hide the ones switched off. */
  arrange(tr, cells) {
    this.layout.order.forEach((key, pos) => {
      const at = this.columns.findIndex((c) => c.key === key);
      const cell = cells[at];
      if (!cell) return;
      cell.toggleAttribute('data-dt-hide', this.isHidden(key));
      if (at === this.endAt) cell.dataset.dtEnd = '';
      if (tr.cells[pos] !== cell) tr.insertBefore(cell, tr.cells[pos] || null);
    });
  }

  layoutChanged({ save = true } = {}) {
    this.stamp += 1;
    this.arrange(this.table.tHead.rows[0], this.ths);
    this.applyWidths();
    if (save) this.saveLayout();
  }

  // ---- The frame around the table -------------------------------------------------

  buildFrame() {
    const { table } = this;
    const wrap = table.parentElement;
    this.wrap = wrap;
    this.scroll = h('div', 'dt-scroll');
    table.before(this.scroll);
    this.scroll.append(table);
    wrap.classList.remove('overflow-x-auto');
    wrap.classList.add('dt');

    this.bar = h('div', 'dt-bar');
    const main = h('div', 'dt-main');
    const searchable = !this.server || table.dataset.tableServer.split(' ').includes('search');
    if (searchable) {
      const box = h('div', 'dt-search', iconSvg('search'));
      this.searchBox = h('input', 'input');
      this.searchBox.type = 'text';
      this.searchBox.value = this.state.q;
      this.searchBox.placeholder = `Search ${this.many}…`;
      this.searchBox.setAttribute('aria-label', `Search ${this.many}`);
      this.searchBox.setAttribute('enterkeyhint', 'search');
      this.searchBox.autocomplete = 'off';
      this.searchBox.spellcheck = false;
      this.clearSearch = button('affix-btn', iconSvg('x'), { 'aria-label': 'Clear the search' });
      this.clearSearch.addEventListener('click', () => {
        this.setSearch('');
        this.searchBox.focus();
      });
      box.append(this.searchBox, this.clearSearch);
      main.append(box);
      this.wireSearch();
    }
    this.count = h('span', 'dt-count');
    const tools = h('div', 'dt-tools');
    const tool = (kind, icon, label, tip, cls = '') => {
      const el = button(
        `btn btn-sm ${cls}`,
        `${iconSvg(icon, 'size-3.5')}<span class="dt-tool-label">${label}</span>`,
        {
          'data-dt-open': kind,
          'data-tip': tip,
          'aria-haspopup': 'dialog',
          'aria-expanded': 'false',
        }
      );
      el.addEventListener('click', () => (this.panel ? this.panel.close() : this.openPanel(kind, el)));
      tools.append(el);
      return el;
    };
    const canFilter = this.columns.some((c) => c.type !== 'none' && c.filter !== 'none');
    if (canFilter)
      this.filterButton = tool('filters', 'filter', 'Filters', 'Show only some of the rows.', 'max-sm:hidden');
    tool('columns', 'columns', 'Columns', 'Pick, move, and reset the columns.', 'max-sm:hidden');
    this.allButton = tool(
      'all',
      'filter',
      'Sort and Filter',
      'Sort, filter, and pick what each row shows.',
      'sm:hidden'
    );
    if (!this.server && table.dataset.tableExport !== 'none') {
      const el = button('btn btn-sm', `${iconSvg('download', 'size-3.5')}<span class="sr-only">Export as CSV</span>`, {
        'data-table-csv': this.name,
        'data-tip': `Save the ${this.many} listed here as a CSV file.`,
      });
      tools.append(el);
    }
    const own = (this.own = document.querySelector(`[data-table-tools="${CSS.escape(this.name)}"]`));
    if (own) {
      own.classList.remove('hidden');
      tools.append(own);
    }
    main.append(this.count, tools);

    this.quick = h('div', 'dt-quick');
    this.chips = h('div', 'dt-chips');
    for (const box of [this.quick, this.chips]) box.addEventListener('click', (e) => this.onChip(e));
    this.bar.append(main, this.quick, this.chips);
    this.scroll.before(this.bar);

    this.empty = h('div', 'dt-empty hidden', '<p></p>');
    const reset = button('btn btn-sm', 'Clear Search and Filters');
    reset.addEventListener('click', () => {
      this.clear();
      this.searchBox?.focus({ preventScroll: true });
    });
    this.empty.append(reset);
    this.foot = h('div', 'dt-foot');
    this.live = h('p', 'sr-only');
    this.live.setAttribute('role', 'status');
    this.scroll.after(this.empty, this.foot, this.live);
    this.buildFoot();

    this.body.addEventListener('click', (e) => this.onTick(e));
    this.watchFocus();
  }

  wireSearch() {
    const box = this.searchBox;
    let wait;
    box.addEventListener('input', () => {
      clearTimeout(wait);
      if (this.server) return; // Enter sends it
      // Thousands of rows: once per pause, not once per letter.
      wait = setTimeout(() => this.change({ q: box.value }), this.rows.length > 1500 ? 90 : 0);
    });
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        clearTimeout(wait);
        this.change({ q: box.value });
      } else if (e.key === 'Escape' && box.value) {
        e.preventDefault(); // empties the box before it closes anything around it
        this.setSearch('');
      }
    });
  }

  buildFoot() {
    this.range = h('span', 'tabular-nums');
    const pages = h('div', 'flex items-center gap-1');
    this.previous = button('btn btn-ghost btn-sm', iconSvg('chevronLeft'), { 'aria-label': 'Previous page' });
    this.next = button('btn btn-ghost btn-sm', iconSvg('chevronRight'), { 'aria-label': 'Next page' });
    this.pageText = h('span', 'whitespace-nowrap tabular-nums');
    this.previous.addEventListener('click', () => this.goTo(this.pager.page - 1));
    this.next.addEventListener('click', () => this.goTo(this.pager.page + 1));
    pages.append(this.previous, this.pageText, this.next);
    this.sizes = h('select', 'input dt-size');
    this.sizes.dataset.label = 'Rows on a page';
    const known = model.PAGE_SIZES.includes(this.size) ? model.PAGE_SIZES : [this.size, ...model.PAGE_SIZES];
    for (const n of known) this.sizes.add(new Option(`${n} per Page`, String(n), false, n === this.size));
    this.sizes.addEventListener('change', () => {
      const size = Number(this.sizes.value);
      if (this.server) this.askedSize = size;
      else {
        this.layout.size = size;
        this.saveLayout();
      }
      this.change({ page: 1 });
    });
    this.foot.append(this.range, this.sizes, pages);
    enhanceSelect(this.sizes);
  }

  goTo(page) {
    this.change({ page });
    if (this.server) return;
    if (this.wrap.getBoundingClientRect().top < 0) this.wrap.scrollIntoView({ block: 'start' });
    if (this.scroll.scrollTop) this.scroll.scrollTop = 0;
  }

  drawBar() {
    const { state } = this;
    const tuned = Boolean(
      state.q || Object.keys(state.filters).length || model.columnsChosen(this.layout.hidden, this.columns)
    );
    const long = this.rows.length >= BAR_FROM_ROWS && this.table.dataset.tableBar !== 'none';
    this.bar.classList.toggle('hidden', !(this.server || this.own || tuned || long));
    this.clearSearch?.classList.toggle('hidden', !state.q);

    const found = this.server ? this.total : this.found.length;
    const noun = this.total === 1 ? this.one : this.many;
    const text =
      found === this.total
        ? `${found.toLocaleString()} ${noun}`
        : `${found.toLocaleString()} of ${this.total.toLocaleString()} ${noun}`;
    this.count.textContent = text;

    // One-click choices with their counts.
    const quick = this.server ? [] : this.columns.map((c, at) => ({ ...c, at })).filter((c) => c.quick);
    const chips = [];
    for (const c of quick) {
      const rows = model.filterRows(this.rows, { terms: this.terms, filters: state.filters }, this.columns, c.key);
      const picked = state.filters[c.key]?.values || [];
      const counts = this.sortedCounts(c, rows, picked);
      if (counts.length < 2 && !picked.length) continue; // one value for all is no choice
      for (const [value, n] of counts) {
        if (value === model.BLANK) continue;
        chips.push({ key: c.key, value, n, on: picked.includes(value) });
      }
    }
    this.syncChips(this.quick, chips, (c) => ({
      id: `${c.key}|${c.value}`,
      html: `${escapeHtml(c.value)} <span class="tabular-nums text-ink-soft">${c.n.toLocaleString()}</span>`,
      pressed: c.on,
    }));

    // What is filtered by, each with its way out. A quick chip already shows itself.
    const filters = Object.entries(state.filters).filter(([key]) => !quick.some((c) => c.key === key));
    const active = filters.map(([key, f]) => ({ key, text: `${this.labelOf(key)}: ${this.wordsOf(key, f)}` }));
    this.syncChips(this.chips, active, (c) => ({
      id: `${c.key}|`,
      html: `<span class="max-w-60 truncate">${escapeHtml(c.text)}</span>${iconSvg('x', 'size-3')}`,
      label: `Remove the filter ${c.text}`,
    }));
    const n = Object.keys(state.filters).length;
    for (const el of [this.filterButton, this.allButton]) {
      if (!el) continue;
      let badge = el.querySelector('.dt-badge');
      if (!n) badge?.remove();
      else {
        if (!badge) el.append((badge = h('span', 'dt-badge')));
        badge.textContent = String(n);
      }
    }
  }

  /** Keep a row of chips in step without rebuilding it, so the one with the focus stays. */
  syncChips(box, chips, describe) {
    const old = new Map([...box.children].map((el) => [el.dataset.chip, el]));
    chips.forEach((chip, i) => {
      const { id, html, pressed, label } = describe(chip);
      let el = old.get(id);
      old.delete(id);
      if (!el) {
        el = button('chip', '', { 'data-chip': id });
        el.dataset.key = chip.key;
        if (chip.value !== undefined) el.dataset.value = chip.value;
      }
      if (el.dataset.html !== html) {
        el.innerHTML = html;
        el.dataset.html = html;
      }
      if (pressed !== undefined) el.setAttribute('aria-pressed', String(pressed));
      if (label) el.setAttribute('aria-label', label);
      if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null);
    });
    for (const el of old.values()) el.remove();
  }

  onChip(e) {
    const chip = e.target.closest('[data-chip]');
    if (!chip) return;
    const { key, value } = chip.dataset;
    if (value !== undefined) this.toggleChoice(key, value);
    else {
      this.setFilter(key, null);
      (this.chips.querySelector('.chip') || this.searchBox)?.focus({ preventScroll: true });
    }
  }

  labelOf(key) {
    return this.columns.find((c) => c.key === key)?.label || key;
  }

  wordsOf(key, f) {
    if (f.kind === 'choice') return f.values.map((v) => v || 'None').join(', ');
    if (f.kind === 'text') return `"${f.text.trim()}"`;
    const { type } = this.columns.find((c) => c.key === key);
    const show = (v) => {
      if (type === 'date') return formatDate(`${v}T12:00:00Z`, { timeZone: 'UTC' }) || v;
      return type === 'size' && /^[\d.,\s]+$/.test(v) ? `${v} MB` : v;
    };
    if (f.from && f.to) return `${show(f.from)} to ${show(f.to)}`;
    return f.from ? `from ${show(f.from)}` : `up to ${show(f.to)}`;
  }

  /** A choice column's values with their counts, in the column's own order (its data-value), blanks last. */
  sortedCounts(column, rows, picked = []) {
    const at = column.at ?? this.columns.findIndex((c) => c.key === column.key);
    const rank = new Map();
    for (const row of this.rows) {
      const cell = row.cells[at];
      if (!cell.values && !rank.has(cell.text)) rank.set(cell.text, cell.key);
    }
    return [...model.countValues(this.rows, rows, at, picked)].sort(([a], [b]) => {
      if (!a || !b) return a ? -1 : 1;
      const x = rank.get(a);
      const y = rank.get(b);
      if (typeof x === 'number' && typeof y === 'number') return x - y;
      return column.type === 'version' ? model.compareVersions(b, a) : a.localeCompare(b, undefined, { numeric: true });
    });
  }

  drawFoot() {
    const { page, pages, start, end } = this.pager;
    const found = this.server ? this.total : this.found.length;
    this.foot.classList.toggle('hidden', found <= model.PAGE_SIZES[0]);
    this.range.textContent = `${(start + 1).toLocaleString()} to ${end.toLocaleString()} of ${found.toLocaleString()}`;
    this.pageText.textContent = `Page ${page} of ${pages}`;
    const focused = document.activeElement;
    this.previous.disabled = page <= 1;
    this.next.disabled = page >= pages;
    // The button that just reached the end hands its focus to the other one.
    if (focused === this.next && this.next.disabled) this.previous.focus({ preventScroll: true });
    if (focused === this.previous && this.previous.disabled) this.next.focus({ preventScroll: true });
    if (this.sizes.value !== String(this.size)) {
      this.sizes.value = String(this.size);
      syncSelectTrigger(this.sizes);
    }
  }

  /** Say the result once, after things have settled, never per letter. */
  announce() {
    clearTimeout(this.saying);
    this.saying = setTimeout(() => {
      const { sort } = this.state;
      const by = sort
        .map((s) => `${this.labelOf(s.key)}, ${s.dir === 'asc' ? 'ascending' : 'descending'}`)
        .join(', then ');
      const page = this.pager.pages > 1 ? ` Page ${this.pager.page} of ${this.pager.pages}.` : '';
      this.live.textContent = `${this.count.textContent}.${by ? ` Sorted by ${by}.` : ''}${page}`;
    }, 500);
  }

  // ---- The header: sort, move, resize -------------------------------------------

  buildHead() {
    const topbar = document.querySelector('header.sticky');
    if (topbar) document.documentElement.style.setProperty('--dt-top', `${topbar.offsetHeight}px`);
    this.ths.forEach((th, i) => {
      const column = this.columns[i];
      th.scope = 'col';
      if (column.type === 'none') return;
      const head = h('div', 'dt-th');
      const name = column.sortable ? button('dt-sort', '') : h('span', 'dt-sort');
      const tools = [...th.querySelectorAll(':scope > [data-th-tool]')];
      name.append(...[...th.childNodes].filter((node) => !tools.includes(node)));
      if (column.sortable) {
        name.append(h('span', 'dt-arrow', iconSvg('chevronUp', 'size-3.5')));
        name.addEventListener('click', (e) => {
          if (!this.justDragged) this.sortBy(column.key, e.shiftKey);
        });
      }
      name.addEventListener('keydown', (e) => this.onHeadKey(e, column));
      head.append(...tools, name);
      if (column.filter !== 'none') {
        // For the mouse; the keyboard has the Filters button.
        const funnel = button('dt-funnel', iconSvg('filter', 'size-3.5'), {
          'aria-label': `Filter by ${column.label}`,
          tabindex: '-1',
        });
        funnel.addEventListener('click', () => this.openPanel('filters', funnel, column.key));
        head.append(funnel);
      }
      const grip = h('span', 'dt-grip');
      grip.setAttribute('aria-hidden', 'true');
      grip.addEventListener('pointerdown', (e) => this.startResize(e, column));
      grip.addEventListener('dblclick', () => this.setWidth(column.key, null));
      th.append(head, grip);
      head.addEventListener('pointerdown', (e) => this.startDrag(e, column, th));
    });
  }

  drawHead() {
    const { sort } = this.state;
    this.ths.forEach((th, i) => {
      const { key, type } = this.columns[i];
      if (type === 'none') return;
      const at = sort.findIndex((s) => s.key === key);
      // One header carries aria-sort; the further ones say so in the live text.
      if (at === 0) th.setAttribute('aria-sort', sort[0].dir === 'asc' ? 'ascending' : 'descending');
      else th.removeAttribute('aria-sort');
      if (at === -1) delete th.dataset.sorted;
      else th.dataset.sorted = sort[at].dir;
      const arrow = th.querySelector('.dt-arrow');
      if (arrow) arrow.dataset.nth = at !== -1 && sort.length > 1 ? String(at + 1) : '';
      th.toggleAttribute('data-filtered', Boolean(this.state.filters[key]));
    });
  }

  onHeadKey(e, column) {
    const dir = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!dir || !e.shiftKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    if (e.altKey) {
      const th = this.ths[this.columns.indexOf(column)];
      this.setWidth(column.key, th.offsetWidth + dir * 16);
    } else {
      this.move(column.key, this.placeOf(column.key) + dir);
      e.currentTarget.focus();
    }
  }

  /** Where a column stands among the ones that can be seen. */
  placeOf(key) {
    return this.layout.order.indexOf(key);
  }

  move(key, to) {
    const { order, hidden } = this.layout;
    const dir = Math.sign(to - order.indexOf(key));
    // Step over hidden columns: a move has to be one the eye can see.
    while (dir && hidden.includes(order[to])) to += dir;
    const locked = this.columns.filter((c) => c.locked).map((c) => c.key);
    const next = model.moveColumn(order, key, to, locked);
    if (next.join() === order.join()) return;
    this.layout.order = next;
    this.layoutChanged();
    this.apply({ say: false });
    const seen = next.filter((k) => !hidden.includes(k));
    clearTimeout(this.saying);
    this.live.textContent = `${this.labelOf(key)} is now column ${seen.indexOf(key) + 1} of ${seen.length}.`;
  }

  startDrag(e, column, th) {
    if (e.button || e.pointerType === 'touch' || e.target.closest('.dt-funnel, [data-th-tool]') || column.locked)
      return;
    const startX = e.clientX;
    let ghost = null;
    let line = null;
    let to = null;
    const seen = () => this.ths.filter((t) => t.offsetWidth).sort((a, b) => a.offsetLeft - b.offsetLeft);
    const onMove = (ev) => {
      if (!ghost) {
        if (Math.abs(ev.clientX - startX) < 6) return;
        ghost = h('div', 'dt-ghost', escapeHtml(column.label));
        line = h('div', 'dt-drop');
        document.body.append(ghost);
        this.scroll.append(line);
        th.dataset.dragging = '';
      }
      ghost.style.transform = `translate(${ev.clientX + 10}px, ${ev.clientY + 8}px)`;
      const cells = seen();
      let next = cells.findIndex((t) => {
        const r = t.getBoundingClientRect();
        return ev.clientX < r.left + r.width / 2;
      });
      if (next === -1) next = cells.length;
      const free = (t) => t && !this.columns[this.ths.indexOf(t)].locked;
      while (next < cells.length && !free(cells[next]) && !free(cells[next - 1])) next += 1;
      while (next > 0 && !free(cells[next]) && !free(cells[next - 1])) next -= 1;
      to = cells[next] || null; // the column it goes in front of
      const box = this.scroll.getBoundingClientRect();
      const x = to ? to.getBoundingClientRect().left : cells.at(-1).getBoundingClientRect().right;
      line.style.transform = `translateX(${Math.round(x - box.left + this.scroll.scrollLeft)}px)`;
    };
    const stop = (ev) => {
      if (ev.type === 'keydown' && ev.key !== 'Escape') return;
      for (const [type, fn] of listeners) document.removeEventListener(type, fn, true);
      if (!ghost) return;
      ev.preventDefault();
      ev.stopPropagation();
      ghost.remove();
      line.remove();
      delete th.dataset.dragging;
      this.justDragged = true; // the click that ends a drag doesn't sort
      setTimeout(() => {
        this.justDragged = false;
      }, 0);
      if (ev.type !== 'pointerup' || to === th) return;
      const rest = this.layout.order.filter((k) => k !== column.key);
      this.move(column.key, to ? rest.indexOf(this.columns[this.ths.indexOf(to)].key) : rest.length);
    };
    const listeners = [
      ['pointermove', onMove],
      ['pointerup', stop],
      ['pointercancel', stop],
      ['keydown', stop],
    ];
    for (const [type, fn] of listeners) document.addEventListener(type, fn, true);
  }

  startResize(e, column) {
    if (e.button) return;
    e.preventDefault();
    e.stopPropagation();
    const grip = e.currentTarget;
    const th = this.ths[this.columns.indexOf(column)];
    const from = th.offsetWidth - e.clientX;
    grip.setPointerCapture(e.pointerId);
    grip.dataset.active = '';
    let frame = 0;
    const onMove = (ev) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => this.setWidth(column.key, from + ev.clientX, { save: false }));
    };
    const stop = () => {
      delete grip.dataset.active;
      grip.removeEventListener('pointermove', onMove);
      this.saveLayout();
    };
    grip.addEventListener('pointermove', onMove);
    grip.addEventListener('lostpointercapture', stop, { once: true });
  }

  /** Give a column a width in px; null lets every column size itself again. */
  setWidth(key, width, { save = true } = {}) {
    if (width === null) this.layout.widths = {};
    else {
      if (!Object.keys(this.layout.widths).length) {
        // From here on the table keeps the widths it has, so only this column changes.
        this.ths.forEach((th, i) => {
          if (th.offsetWidth) this.layout.widths[this.columns[i].key] = th.offsetWidth;
        });
      }
      this.layout.widths[key] = Math.round(Math.max(model.MIN_WIDTH, Math.min(model.MAX_WIDTH, width)));
    }
    this.applyWidths();
    if (save) this.saveLayout();
  }

  applyWidths() {
    const { widths } = this.layout;
    const fixed = Object.keys(widths).length > 0;
    this.table.classList.toggle('dt-fixed', fixed);
    let sum = 0;
    this.ths.forEach((th, i) => {
      const { key } = this.columns[i];
      const w = fixed ? widths[key] || 140 : 0;
      th.style.width = w ? `${w}px` : '';
      if (!this.isHidden(key)) sum += w;
    });
    this.table.style.minWidth = sum && !phone.matches ? `${sum}px` : '';
  }

  /**
   * A table that fits keeps its header under the top bar while the page
   * scrolls. One that is wider scrolls in its own box, header and all.
   */
  watchWidth() {
    const check = () => {
      if (!this.scroll.clientWidth) return;
      this.scroll.classList.toggle('dt-wide', !phone.matches && this.table.offsetWidth > this.scroll.offsetWidth + 1);
    };
    new ResizeObserver(check).observe(this.scroll);
    new ResizeObserver(check).observe(this.table);
    phone.addEventListener('change', () => {
      this.applyWidths();
      this.panel?.close();
    });
    check();
  }

  // ---- Marked matches ---------------------------------------------------------------

  mark() {
    if (!('highlights' in CSS)) return;
    this.marks?.forEach((range) => highlight().delete(range));
    this.marks = [];
    if (!this.terms.length) return;
    for (const row of this.onScreen) {
      this.columns.forEach((c, at) => {
        const td = row.tds[at];
        if (c.type === 'none' || !td || td.dataset.values !== undefined || this.isHidden(c.key)) return;
        const walker = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
        const texts = []; // the text nodes of one word each: a <wbr> only says where a line may end
        while (walker.nextNode()) {
          const node = walker.currentNode;
          if (node.parentElement.closest('button')) continue; // not searched either
          if (node.previousSibling?.nodeName === 'WBR') texts.at(-1).push(node);
          else texts.push([node]);
        }
        for (const nodes of texts) {
          for (const [start, end] of model.matchRanges(nodes.map((n) => n.data).join(''), this.terms)) {
            const range = new Range();
            range.setStart(...placeIn(nodes, start));
            range.setEnd(...placeIn(nodes, end));
            this.marks.push(range);
            highlight().add(range);
          }
        }
      });
    }
  }

  // ---- Panels: filters, columns, and on a phone everything in one sheet ----------------

  openPanel(kind, trigger, focusKey = null) {
    const content = h('div', 'dt-panel');
    const parts = [];
    if (kind === 'all') parts.push(this.sortPart());
    if (kind !== 'columns') parts.push(...this.filterParts());
    if (kind !== 'filters') parts.push(this.columnPart());
    content.append(...parts.map((p) => p.el));
    const panel = {
      sync: () => {
        for (const p of parts) p.sync?.();
      },
      close: () => surface.close(),
    };
    const onClose = () => {
      this.panel = null;
      trigger.setAttribute('aria-expanded', 'false');
    };
    let surface;
    if (phone.matches) {
      const label = () => {
        const n = this.server ? this.total : this.found.length;
        return `Show ${n.toLocaleString()} ${n === 1 ? this.one : this.many}`.replace(/\b[a-z]/g, (c) =>
          c.toUpperCase()
        );
      };
      surface = openModal({
        title: 'Sort and Filter',
        content,
        size: 'sm',
        guard: false,
        onClose,
        actions: [
          {
            label: 'Clear Filters',
            kind: 'ghost',
            onClick: () => {
              this.clear();
              return false;
            },
          },
          { label: label(), kind: 'primary' },
        ],
      });
      const done = surface.el.querySelector('.btn-primary');
      const inner = panel.sync;
      panel.sync = () => {
        inner();
        done.textContent = label();
      };
    } else {
      if (kind === 'filters') {
        const all = h('div', 'dt-panel-foot');
        const clear = button('btn btn-ghost btn-sm', 'Clear Filters');
        clear.addEventListener('click', () => this.change({ filters: {} }));
        all.append(clear);
        content.append(all);
        parts.push({ sync: () => clear.toggleAttribute('disabled', !Object.keys(this.state.filters).length) });
      }
      surface = openPopover(trigger, {
        content,
        className: 'dt-popover',
        label: kind === 'filters' ? 'Filters' : 'Columns',
        align: trigger.matches('.dt-funnel') ? 'start' : 'end',
        onClose,
      });
      trigger.setAttribute('aria-expanded', 'true');
    }
    this.panel = panel;
    panel.sync();
    const part = focusKey && parts.find((p) => p.key === focusKey);
    if (part) part.el.scrollIntoView({ block: 'nearest' });
    const touch = window.matchMedia('(pointer: coarse)').matches;
    const first = (part?.el || content).querySelector('input, button:not([disabled])');
    (touch ? surface.el : first || surface.el).focus({ preventScroll: true });
  }

  section(title) {
    const el = h('fieldset', 'dt-section');
    const legend = h('legend', 'eyebrow');
    legend.textContent = title;
    el.append(legend);
    return el;
  }

  sortPart() {
    const el = this.section('Sort By');
    const box = h('div', 'flex flex-wrap gap-1.5');
    const chips = this.columns
      .filter((c) => c.sortable)
      .map((c) => {
        const chip = button('chip', `<span></span><span class="dt-arrow">${iconSvg('chevronUp', 'size-3.5')}</span>`);
        chip.firstElementChild.textContent = c.label;
        chip.addEventListener('click', () => this.sortBy(c.key));
        box.append(chip);
        return [c, chip];
      });
    el.append(box);
    return {
      el,
      sync: () => {
        for (const [c, chip] of chips) {
          const now = this.state.sort.find((s) => s.key === c.key);
          chip.setAttribute('aria-pressed', String(Boolean(now)));
          if (now) chip.dataset.sorted = now.dir;
          else delete chip.dataset.sorted;
          const how = now ? (now.dir === 'asc' ? ', ascending' : ', descending') : '';
          chip.setAttribute('aria-label', `Sort by ${c.label}${how}`);
        }
      },
    };
  }

  filterParts() {
    const parts = [];
    for (const key of this.layout.order) {
      const at = this.columns.findIndex((c) => c.key === key);
      const column = { ...this.columns[at], at };
      const kind = model.filterKind(
        column,
        this.rows.map((r) => r.cells[at])
      );
      if (!kind) continue;
      const part = { choice: this.choicePart, range: this.rangePart, text: this.textPart }[kind].call(this, column);
      parts.push({ ...part, key });
    }
    return parts;
  }

  choicePart(column) {
    const el = this.section(column.label);
    const list = h('div', 'dt-choices');
    let find = null;
    const rows = new Map(); // value -> its row in the list
    const choices = this.server
      ? this.serverChoices(column).length
      : new Set(this.rows.flatMap((r) => model.cellValues(r.cells[column.at]))).size;
    if (choices > 10) {
      find = h('input', 'input mb-1.5');
      find.placeholder = 'Search…';
      find.setAttribute('aria-label', `Search the values of ${column.label}`);
      find.addEventListener('input', () => {
        const q = model.foldText(find.value.trim());
        for (const [value, row] of rows) row.classList.toggle('hidden', !model.foldText(value || 'None').includes(q));
      });
      el.append(find);
    }
    el.append(list);
    list.addEventListener('change', (e) => this.toggleChoice(column.key, e.target.value));
    return {
      el,
      sync: () => {
        const left = model.filterRows(
          this.rows,
          { terms: this.terms, filters: this.state.filters },
          this.columns,
          column.key
        );
        const picked = this.state.filters[column.key]?.values || [];
        const counts = this.server ? this.serverChoices(column) : this.sortedCounts(column, left, picked);
        const values = new Set(counts.map(([value]) => value));
        for (const [value, row] of rows) {
          if (values.has(value)) continue;
          row.remove(); // the last row that held it changed
          rows.delete(value);
        }
        for (const [value, n] of counts) {
          let row = rows.get(value);
          if (!row) {
            row = h('label', 'dt-choice', '<input type="checkbox" class="msm-check"><span></span><span></span>');
            row.children[0].value = value;
            row.children[1].textContent = value || 'None';
            rows.set(value, row);
            list.append(row);
          }
          row.children[0].checked = picked.includes(value);
          row.children[2].textContent = n === null ? '' : n.toLocaleString();
          row.classList.toggle('opacity-50', n === 0 && !picked.includes(value));
        }
      },
    };
  }

  /** What a server-paged list can be filtered by: the header's data-choices, "a|b|c". */
  serverChoices(column) {
    return model.splitChoices(this.ths[column.at].dataset.choices || '').map((v) => [v, null]);
  }

  /** Send a field's value when it settles: at once in the page, on Enter or leaving it to a server. */
  onSettled(input, run) {
    let wait;
    if (!this.server) {
      input.addEventListener('input', () => {
        clearTimeout(wait);
        wait = setTimeout(run, 150);
      });
    }
    input.addEventListener('change', () => {
      clearTimeout(wait);
      run();
    });
  }

  rangePart(column) {
    const el = this.section(column.label);
    const box = h('div', 'grid grid-cols-2 gap-2');
    const fields = ['from', 'to'].map((end) => {
      const label = h('label', 'text-xs text-ink-faint', end === 'from' ? 'From' : 'To');
      const input = h('input', 'input mt-1');
      input.type = column.type === 'date' ? 'date' : 'text';
      if (column.type !== 'date') input.inputMode = column.type === 'size' ? 'text' : 'decimal';
      if (column.type === 'size') input.placeholder = end === 'from' ? '10 MB' : '2 GB';
      input.autocomplete = 'off';
      label.append(input);
      box.append(label);
      return input;
    });
    const run = () => this.setFilter(column.key, { kind: 'range', from: fields[0].value, to: fields[1].value });
    for (const input of fields) this.onSettled(input, run);
    el.append(box);
    if (column.type === 'date') {
      const presets = h('div', 'mt-2 flex flex-wrap gap-1.5');
      for (const [label, days] of [
        ['Today', 0],
        ['Last 7 Days', 6],
        ['Last 30 Days', 29],
      ]) {
        const chip = button('chip', label);
        chip.addEventListener('click', () => {
          fields[0].value = dayOf(Date.now() - days * 864e5);
          fields[1].value = '';
          run();
        });
        presets.append(chip);
      }
      el.append(presets);
    }
    return {
      el,
      sync: () => {
        const now = this.state.filters[column.key] || {};
        for (const [i, end] of ['from', 'to'].entries()) {
          if (document.activeElement !== fields[i]) fields[i].value = now[end] || '';
        }
      },
    };
  }

  textPart(column) {
    const el = this.section(column.label);
    const input = h('input', 'input');
    input.placeholder = 'Contains…';
    input.setAttribute('aria-label', `${column.label} contains`);
    input.autocomplete = 'off';
    input.spellcheck = false;
    this.onSettled(input, () => this.setFilter(column.key, { kind: 'text', text: input.value }));
    el.append(input);
    return {
      el,
      sync: () => {
        if (document.activeElement !== input) input.value = this.state.filters[column.key]?.text || '';
      },
    };
  }

  columnPart() {
    const el = this.section('Columns');
    const list = h('ul', 'dt-columns');
    const items = new Map();
    for (const c of this.columns) {
      if (c.type === 'none') continue;
      const li = h(
        'li',
        'dt-column',
        `${iconSvg('grip', 'dt-handle size-4')}<label class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-1">
          <input type="checkbox" class="msm-check"><span class="truncate"></span><span class="hidden text-xs text-ink-faint">(Empty)</span></label>`
      );
      li.dataset.key = c.key;
      li.classList.toggle('is-locked', c.locked);
      const box = li.querySelector('input');
      box.disabled = c.locked;
      li.querySelector('span').textContent = c.label;
      box.addEventListener('change', () => this.show(c.key, box.checked));
      const up = button('icon-btn', iconSvg('chevronUp'), { 'aria-label': `Move ${c.label} earlier` });
      const down = button('icon-btn', iconSvg('chevronDown'), { 'aria-label': `Move ${c.label} later` });
      for (const [btn, dir] of [
        [up, -1],
        [down, 1],
      ]) {
        btn.addEventListener('click', () => {
          this.move(c.key, this.placeOf(c.key) + dir);
          (btn.disabled ? (btn === up ? down : up) : btn).focus({ preventScroll: true });
        });
      }
      li.append(up, down);
      li.querySelector('.dt-handle').addEventListener('pointerdown', (e) => this.startListDrag(e, li, list));
      items.set(c.key, { li, box, up, down, locked: c.locked });
      list.append(li);
    }
    el.append(list);
    if (!phone.matches) {
      el.append(
        h(
          'dl',
          'dt-keys',
          `<dt>Move</dt><dd>Drag a heading, or ${kbd('Shift')} ${kbd('←')} ${kbd('→')} on it.</dd>
          <dt>Resize</dt><dd>Drag its edge, or ${kbd('Alt')} ${kbd('Shift')} ${kbd('←')} ${kbd('→')}.</dd>
          <dt>Sort by More</dt><dd>${kbd('Shift')} and a click.</dd>`
        )
      );
    }
    const reset = button('btn btn-ghost btn-sm mt-2', 'Reset the Table');
    reset.addEventListener('click', () => this.reset());
    el.append(reset);
    return {
      el,
      sync: () => {
        const order = this.layout.order.filter((k) => items.has(k));
        order.forEach((k, i) => {
          const { li, box, up, down, locked } = items.get(k);
          if (list.children[i] !== li) list.insertBefore(li, list.children[i] || null);
          box.checked = !this.layout.hidden.includes(k);
          li.querySelector('span:last-of-type').classList.toggle('hidden', !this.blank.has(k)); // why it isn't there though ticked
          up.disabled = locked || i === 0 || items.get(order[i - 1]).locked;
          down.disabled = locked || i === order.length - 1 || items.get(order[i + 1]).locked;
        });
      },
    };
  }

  startListDrag(e, li, list) {
    if (e.button || li.classList.contains('is-locked')) return;
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    li.dataset.dragging = '';
    const onMove = (ev) => {
      const over = [...list.children].find((o) => {
        const r = o.getBoundingClientRect();
        return ev.clientY >= r.top && ev.clientY < r.bottom;
      });
      if (!over || over === li || over.classList.contains('is-locked')) return;
      this.move(li.dataset.key, this.placeOf(over.dataset.key));
      handle.setPointerCapture(ev.pointerId); // moving the row in the page lets go of it
    };
    handle.addEventListener('pointermove', onMove);
    const stop = () => {
      delete li.dataset.dragging;
      handle.removeEventListener('pointermove', onMove);
      for (const type of ['pointerup', 'pointercancel']) handle.removeEventListener(type, stop);
    };
    for (const type of ['pointerup', 'pointercancel']) handle.addEventListener(type, stop);
  }

  show(key, on) {
    const { hidden } = this.layout;
    this.layout.hidden = on ? hidden.filter((k) => k !== key) : [...hidden, key];
    this.layoutChanged();
    this.apply({ say: false });
    this.live.textContent = `${this.labelOf(key)} is ${on ? 'shown' : 'hidden'}.`;
  }

  /** The table as the server sent it: columns, widths, sort, page size, search and filters. */
  reset() {
    layouts.set(this.layoutKey, null);
    this.layout = model.cleanLayout(null, this.columns);
    this.layoutChanged({ save: false });
    if (this.searchBox) this.searchBox.value = '';
    this.change({ q: '', filters: {}, sort: this.serverSort }, { resort: true });
  }

  // ---- For pages ---------------------------------------------------------------------

  /** Shift and a tick takes every row between it and the last one along. */
  onTick(e) {
    const TICK = 'td > input[type="checkbox"], td > label > input[type="checkbox"]';
    if (!e.target.matches?.(TICK) || this.ticking) return;
    const to = this.onScreen.findIndex((r) => r.el === e.target.closest('tr'));
    const from = this.onScreen.indexOf(this.lastTicked);
    this.lastTicked = this.onScreen[to];
    if (!e.shiftKey || from === -1 || from === to) return;
    const on = e.target.checked;
    const range = this.onScreen.slice(Math.min(from, to), Math.max(from, to) + 1);
    // Once the page has dealt with this click: it hears one click per box, as if made by hand.
    setTimeout(() => {
      this.ticking = true;
      for (const row of range) {
        const box = row.el.querySelector(TICK);
        if (box && !box.disabled && box.checked !== on) box.click();
      }
      this.ticking = false;
    }, 0);
  }

  matching() {
    return this.found.map((r) => r.el);
  }

  /** What the matching rows add up to in a column of numbers or sizes. Builds none of them. */
  sum(key) {
    const at = this.columns.findIndex((c) => c.key === key);
    return this.found.reduce((n, r) => n + (Number(r.cells[at].key) || 0), 0);
  }

  shown() {
    return this.onScreen.map((r) => r.el);
  }

  /** Go to the page a row is on, clearing the search when that hides it. */
  reveal(tr) {
    if (!this.found.some((r) => r.tr === tr)) this.clear();
    const at = this.found.findIndex((r) => r.tr === tr);
    if (at === -1) return;
    this.change({ page: Math.floor(at / this.size) + 1 });
    tr.scrollIntoView({ block: 'center' });
  }

  /** The rows that match, with the columns on screen in their order, as a CSV file. */
  csv() {
    const { order, hidden } = this.layout;
    const picked = order
      .filter((k) => !hidden.includes(k))
      .map((k) => this.columns.findIndex((c) => c.key === k))
      .filter((at) => this.columns[at].type !== 'none');
    const heads = picked.map((at) => this.columns[at].label + (this.columns[at].type === 'size' ? ' (bytes)' : ''));
    const lines = this.found.map((r) => picked.map((at) => model.csvValue(r.cells[at], this.columns[at].type)));
    return model.toCsv([heads, ...lines]);
  }

  exportCsv() {
    const url = URL.createObjectURL(new Blob([this.csv()], { type: 'text/csv;charset=utf-8' }));
    const a = h('a');
    a.href = url;
    a.download = `${this.name}-${dayOf(Date.now())}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    const n = this.found.length;
    toast(`Saved ${n.toLocaleString()} ${n === 1 ? this.one : this.many} as a CSV file.`);
  }
}

let shared = null;
/** One highlight for every table on the page: it colours text without touching the page's own elements. */
function highlight() {
  if (!shared) {
    shared = new Highlight();
    CSS.highlights.set('dt-match', shared);
  }
  return shared;
}

/**
 * Turn a marked table into a data table. Calling it again gives the same controller.
 * @param {HTMLTableElement} table
 * @param {{ items: object[], cells: (item: any) => object, build: (item: any) => HTMLTableRowElement }} [more]
 *   the rows the server sent as data (see the top of this file)
 */
export function enhanceTable(table, more) {
  let controller = tables.get(table);
  if (controller) return controller;
  if (!table.tHead?.rows[0] || !table.tBodies[0]) {
    table.dataset.dtState = 'plain';
    return null;
  }
  try {
    controller = new DataTable(table, more);
  } catch (err) {
    table.dataset.dtState = 'plain'; // every row stays readable
    throw err;
  }
  tables.set(table, controller);
  byName.set(controller.name, controller);
  return controller;
}

// Any button (also one in a "⋯" menu) can save a table: data-table-csv="players".
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-table-csv]');
  if (btn) byName.get(btn.dataset.tableCsv)?.exportCsv();
});
