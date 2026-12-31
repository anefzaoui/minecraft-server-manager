'use strict';

// The decisions behind the panel's data table (public/js/lib/tableModel.js),
// on the browser module itself.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const browserModule = require('./helpers/browserModule');

/** @type {any} */
let m;
test.before(async () => {
  m = await browserModule('tableModel');
});

const COLUMNS = [
  { key: 'name', type: 'text', locked: true },
  { key: 'size', type: 'size' },
  { key: 'when', type: 'date' },
  { key: 'tags', type: 'text' },
  { key: 'actions', type: 'none' },
];
const cell = (type, raw, extra = {}) => ({
  key: m.sortKey(type, raw),
  text: String(raw ?? ''),
  values: null,
  ...extra,
});
const row = (i, name, size, when, tags = []) => {
  const cells = [
    cell('text', name),
    cell('size', size),
    cell('date', when, { day: String(when || '').slice(0, 10) }),
    cell('text', tags.join(' '), { values: tags.length ? tags : [''] }),
    cell('none', ''),
  ];
  return { i, cells, search: m.foldText(cells.map((c) => c.text).join('\n')) };
};
const names = (rows) => rows.map((r) => r.cells[0].text);

test('numbers, sizes and dates are read from what the panel shows', () => {
  assert.equal(m.parseNumber('1,234.5 cores'), 1234.5);
  assert.equal(m.parseNumber('-3'), -3);
  assert.equal(m.parseNumber('none'), null);
  assert.equal(m.parseSize('1.5 GB'), 1.5 * 1024 ** 3);
  assert.equal(m.parseSize('512'), 512);
  assert.equal(m.parseSize('512', 'm'), 512 * 1024 ** 2);
  assert.equal(m.parseSize('512 b', 'm'), 512);
  assert.equal(m.parseSize('-'), null);
  const noon = Date.UTC(2026, 0, 2, 12);
  for (const form of [
    '2026-01-02 12:00:00',
    '2026-01-02T12:00:00Z',
    '2026-01-02 12:00:00 +0000',
    '2026-01-02 14:00:00 +0200',
    String(noon),
  ]) {
    assert.equal(m.parseDate(form), noon, form);
  }
  assert.equal(m.parseDate('forever'), null);
});

test('versions sort by their numbers, a pre-release before its release', () => {
  const sorted = [
    '1.9',
    '1.20',
    '1.21-rc1',
    '1.21',
    '1.21+build.2',
    '1.21.4',
    'v2.0.0-beta.2',
    '2.0.0-beta.10',
    '2.0.0',
  ];
  const mixed = [...sorted].reverse();
  assert.deepEqual(mixed.sort(m.compareVersions), sorted);
});

test('a click sorts, turns the sort around, and takes it off; adding keeps the others', () => {
  let s = m.nextSort([], 'name');
  assert.deepEqual(s, [{ key: 'name', dir: 'asc' }]);
  s = m.nextSort(s, 'name');
  assert.deepEqual(s, [{ key: 'name', dir: 'desc' }]);
  assert.deepEqual(m.nextSort(s, 'name'), []);
  assert.deepEqual(m.nextSort([], 'when', { first: 'desc' }), [{ key: 'when', dir: 'desc' }]);
  const two = m.nextSort(s, 'size', { add: true });
  assert.deepEqual(two, [
    { key: 'name', dir: 'desc' },
    { key: 'size', dir: 'asc' },
  ]);
  assert.deepEqual(m.nextSort(two, 'when'), [{ key: 'when', dir: 'asc' }]);
});

test('rows sort by the real value, blanks last both ways, ties in their first order', () => {
  const rows = [row(0, 'b10', '9 KB'), row(1, 'b2', '1.1 MB'), row(2, 'é', '-'), row(3, 'A', '9 KB')];
  const by = (...sort) =>
    names(
      m.sortRows(
        rows,
        sort.map(([key, dir]) => ({ key, dir })),
        COLUMNS
      )
    );
  assert.deepEqual(by(['name', 'asc']), ['A', 'b2', 'b10', 'é']);
  assert.deepEqual(by(['size', 'asc']), ['b10', 'A', 'b2', 'é']);
  assert.deepEqual(by(['size', 'desc']), ['b2', 'b10', 'A', 'é']);
  assert.deepEqual(by(['size', 'desc'], ['name', 'asc']), ['b2', 'A', 'b10', 'é']);
  assert.deepEqual(by(), ['b10', 'b2', 'é', 'A']);
  assert.deepEqual(by(['gone', 'asc']), ['b10', 'b2', 'é', 'A']);
});

test('folders stay before files whatever the list is sorted by', () => {
  const row = (name, rank, i) => ({ cells: [{ key: name }], rank, i });
  const rows = [row('z.txt', 1, 0), row('b', 0, 1), row('a.txt', 1, 2), row('c', 0, 3)];
  const by = (...sort) => m.sortRows(rows, sort, [{ key: 'name', type: 'text' }]).map((r) => r.cells[0].key);
  assert.deepEqual(by({ key: 'name', dir: 'asc' }), ['b', 'c', 'a.txt', 'z.txt']);
  assert.deepEqual(by({ key: 'name', dir: 'desc' }), ['c', 'b', 'z.txt', 'a.txt']);
  assert.deepEqual(by(), ['b', 'c', 'z.txt', 'a.txt']);
});

test('a search wants every word, ignores case and accents, and keeps quoted words together', () => {
  assert.deepEqual(m.searchTerms('  Fox  "Red Owl" É'), ['fox', 'red owl', 'e']);
  assert.deepEqual(m.searchTerms('"open quote'), ['open quote']);
  const rows = [row(0, 'Red Fox'), row(1, 'Red Owl'), row(2, 'René')];
  const find = (q) => names(m.filterRows(rows, { terms: m.searchTerms(q) }, COLUMNS));
  assert.deepEqual(find('red'), ['Red Fox', 'Red Owl']);
  assert.deepEqual(find('owl red'), ['Red Owl']);
  assert.deepEqual(find('rene'), ['René']);
  assert.deepEqual(find('red x9'), []);
  assert.deepEqual(find(''), ['Red Fox', 'Red Owl', 'René']);
});

test('matches are found where they are in the text, also after an accent', () => {
  assert.deepEqual(m.matchRanges('Red fox, RED', ['red']), [
    [0, 3],
    [9, 12],
  ]);
  assert.deepEqual(m.matchRanges('e\u0301te\u0301 fox', ['fox']), [[6, 9]]);
  assert.deepEqual(m.matchRanges('foxes', ['fox', 'oxe']), [[0, 4]]);
  assert.deepEqual(m.matchRanges('none', ['x']), []);
});

test('the filter fits the column: a few values are a choice, many are text, numbers a range', () => {
  const cells = (list) => list.map((t) => cell('text', t));
  assert.equal(m.filterKind({ type: 'text' }, cells(['a', 'b', 'a', 'b'])), 'choice');
  assert.equal(m.filterKind({ type: 'text' }, cells(['a', 'b', 'c', 'd'])), 'text');
  assert.equal(m.filterKind({ type: 'text' }, cells(['a', 'a'])), 'text');
  assert.equal(m.filterKind({ type: 'size' }, []), 'range');
  assert.equal(m.filterKind({ type: 'text', filter: 'choice' }, []), 'choice');
  assert.equal(m.filterKind({ type: 'date', filter: 'none' }, []), null);
  assert.equal(m.filterKind({ type: 'none' }, []), null);
});

test('filters: several values of a cell, sizes in MB, days, and blanks', () => {
  const rows = [
    row(0, 'a', '5 MB', '2026-01-01 10:00:00', ['op', 'banned']),
    row(1, 'b', '20 MB', '2026-01-05 23:59:00', ['op']),
    row(2, 'c', '-', '', []),
  ];
  const pass = (filters) => names(m.filterRows(rows, { filters }, COLUMNS));
  assert.deepEqual(pass({ tags: { kind: 'choice', values: ['banned'] } }), ['a']);
  assert.deepEqual(pass({ tags: { kind: 'choice', values: ['banned', ''] } }), ['a', 'c']);
  assert.deepEqual(pass({ size: { kind: 'range', from: '10', to: '' } }), ['b']);
  assert.deepEqual(pass({ size: { kind: 'range', from: '', to: '5 MB' } }), ['a']);
  assert.deepEqual(pass({ when: { kind: 'range', from: '2026-01-02', to: '2026-01-05' } }), ['b']);
  assert.deepEqual(pass({ name: { kind: 'text', text: 'B' } }), ['b']);
  assert.deepEqual(pass({ name: { kind: 'text', text: ' ' }, tags: { kind: 'choice', values: [] } }), ['a', 'b', 'c']);
  assert.deepEqual(pass({ tags: { kind: 'choice', values: ['op'] }, size: { kind: 'range', from: '10', to: '' } }), [
    'b',
  ]);
});

test('the counts of a filter come from the rows the other filters leave', () => {
  const rows = [
    row(0, 'a', '5 MB', '', ['op', 'banned']),
    row(1, 'b', '20 MB', '', ['op']),
    row(2, 'c', '1 MB', '', []),
  ];
  const filters = { tags: { kind: 'choice', values: ['op'] }, size: { kind: 'range', from: '10', to: '' } };
  const left = m.filterRows(rows, { filters }, COLUMNS, 'tags');
  assert.deepEqual(
    [...m.countValues(rows, left, 3)],
    [
      ['op', 1],
      ['banned', 0],
      ['', 0],
    ]
  );
});

test('a page that no longer exists becomes the last one', () => {
  assert.deepEqual(m.pageWindow(340, 2, 50), { page: 2, pages: 7, start: 50, end: 100 });
  assert.deepEqual(m.pageWindow(60, 9, 50), { page: 2, pages: 2, start: 50, end: 60 });
  assert.deepEqual(m.pageWindow(0, 3, 50), { page: 1, pages: 1, start: 0, end: 0 });
  assert.equal(m.pageWindow(60, NaN, 50).page, 1);
});

test('a column moves among the others, never past a locked one', () => {
  const order = ['name', 'size', 'when', 'tags', 'actions'];
  const locked = ['name', 'actions'];
  assert.deepEqual(m.moveColumn(order, 'tags', 1, locked), ['name', 'tags', 'size', 'when', 'actions']);
  assert.deepEqual(m.moveColumn(order, 'size', 99, locked), ['name', 'when', 'tags', 'size', 'actions']);
  assert.deepEqual(m.moveColumn(order, 'when', -5, locked), ['name', 'when', 'size', 'tags', 'actions']);
  assert.deepEqual(m.moveColumn(order, 'name', 3, locked), order);
});

test('a saved layout comes back as it was', () => {
  const saved = {
    order: ['name', 'when', 'size', 'tags', 'actions'],
    hidden: ['tags'],
    seen: COLUMNS.map((c) => c.key),
    widths: { size: 120 },
    sort: [{ key: 'when', dir: 'desc' }],
    size: 100,
  };
  const { seen: _seen, ...expected } = saved;
  assert.deepEqual(m.cleanLayout(JSON.parse(JSON.stringify(saved)), COLUMNS), expected);
});

test('broken or old saved layouts never break a table', () => {
  const plain = { order: COLUMNS.map((c) => c.key), hidden: [], widths: {}, sort: null, size: null };
  for (const bad of [
    null,
    undefined,
    7,
    'x',
    [],
    { order: 'name', hidden: {}, widths: [], sort: 'when', size: 'all' },
    { order: [null, {}, 'gone'] },
  ]) {
    assert.deepEqual(m.cleanLayout(bad, COLUMNS), plain, JSON.stringify(bad));
  }
  const odd = m.cleanLayout(
    {
      order: ['tags', 'gone', 'tags', 'name'],
      hidden: ['name', 'actions', 'size', '__proto__'],
      seen: ['name', 'size', 'actions'],
      widths: { size: 5, when: 1e9, tags: 'wide', gone: 80, name: NaN },
      sort: [
        { key: 'size', dir: 'up' },
        { key: 'actions', dir: 'asc' },
        { key: 'when', dir: 'asc' },
        { key: 'when', dir: 'desc' },
        null,
      ],
      size: 51,
    },
    COLUMNS
  );
  assert.deepEqual([...odd.order].sort(), COLUMNS.map((c) => c.key).sort());
  assert.equal(odd.order[0], 'name');
  assert.deepEqual(odd.hidden, ['size']);
  assert.deepEqual(odd.widths, { size: m.MIN_WIDTH, when: m.MAX_WIDTH });
  assert.deepEqual(odd.sort, [{ key: 'when', dir: 'asc' }]);
  assert.equal(odd.size, null);
});

test('a column added after the layout was saved shows up, beside its neighbour', () => {
  const saved = { order: ['name', 'tags', 'size', 'actions'], hidden: [], seen: ['name', 'tags', 'size', 'actions'] };
  const { order, hidden } = m.cleanLayout(saved, COLUMNS);
  assert.deepEqual(order, ['name', 'tags', 'size', 'when', 'actions']);
  assert.deepEqual(hidden, []);
  const later = COLUMNS.map((c) => (c.key === 'when' ? { ...c, hidden: true } : c));
  assert.deepEqual(m.cleanLayout(saved, later).hidden, ['when']);
});

test('a kept search and its filters are cleaned too', () => {
  const view = m.cleanView(
    {
      q: 5,
      page: -2,
      filters: {
        tags: { kind: 'choice', values: ['op', 3] },
        size: { kind: 'range', from: 4, to: '9 MB' },
        name: { kind: 'text', text: '' },
        gone: { kind: 'text', text: 'x' },
        actions: { kind: 'text', text: 'x' },
        when: null,
      },
    },
    COLUMNS
  );
  assert.deepEqual(view, {
    q: '',
    page: 1,
    filters: { tags: { kind: 'choice', values: ['op'] }, size: { kind: 'range', from: '', to: '9 MB' } },
  });
});

test('the address of a server-paged list says everything and reads back the same', () => {
  const state = {
    q: 'red fox',
    sort: [
      { key: 'when', dir: 'desc' },
      { key: 'name', dir: 'asc' },
    ],
    filters: {
      tags: { kind: 'choice', values: ['a|b', '100%', '1..2', '~x', 'ü &='] },
      size: { kind: 'range', from: '1.5 GB', to: '' },
      name: { kind: 'text', text: 'a..b|c' },
    },
    page: 3,
    size: 100,
  };
  const params = m.writeAddress(new URLSearchParams('server=srv_1&page=9&f.old=1&q=before'), state);
  assert.equal(params.get('server'), 'srv_1');
  assert.equal(params.has('f.old'), false);
  assert.equal(params.get('sort'), '-when,name');
  const { size, ...rest } = state;
  assert.deepEqual(m.readAddress(new URLSearchParams(params.toString()), COLUMNS), rest);
  assert.equal(params.get('size'), String(size));
  assert.equal(m.writeAddress(new URLSearchParams('page=2'), {}).toString(), '');
  assert.deepEqual(
    m.readAddress(new URLSearchParams('sort=-gone,actions&f.gone=1&f.actions=1&page=x&f.tags=%E0%A4%A'), COLUMNS).sort,
    []
  );
});

test('CSV never hands a spreadsheet a formula', () => {
  for (const evil of [
    '=1+1',
    '+cmd|calc',
    '-2+3',
    '@SUM(A1)',
    '\t=1',
    '\r=1',
    ' =1',
    '\uff1d1+1',
    '=HYPERLINK("http://x","y")',
  ]) {
    const field = m.csvField(evil);
    assert.match(field, /^"?'/, JSON.stringify(evil));
  }
  assert.equal(m.csvField('-5'), '-5');
  assert.equal(m.csvField(-5), '-5');
  assert.equal(m.csvField('+12.5'), '+12.5');
  assert.equal(m.csvField('plain'), 'plain');
  assert.equal(m.csvField(null), '');
  assert.equal(m.csvField(NaN), '');
});

test('CSV quotes what needs it', () => {
  assert.equal(m.csvField('a,b'), '"a,b"');
  assert.equal(m.csvField('say "hi"'), '"say ""hi"""');
  assert.equal(m.csvField('two\nlines'), '"two\nlines"');
  assert.equal(
    m.toCsv([
      ['Name', 'Size'],
      ['a;b', 5],
    ]),
    '\ufeffName,Size\r\n"a;b",5\r\n'
  );
});

test('a comma is a decimal sign where it cannot group thousands', () => {
  for (const [text, n] of [
    ['1,5', 1.5],
    ['1.5', 1.5],
    ['0,125', 0.125],
    ['1,234', 1234],
    ['1,234,567', 1234567],
    ['1.234,5', 1234.5],
    ['1.234.567', 1234567],
    ['1 234,5', 1234.5],
    ['12,34', 12.34],
    ['.5', 0.5],
    ['-1,5', -1.5],
    ['1e3', 1000],
    ['1.21.4', 1.21],
    [',', null],
  ]) {
    assert.equal(m.parseNumber(text), n, text);
  }
  assert.equal(m.parseSize('1,5 GB'), 1.5 * 1024 ** 3);
  assert.equal(m.parseSize('1,234 KB'), 1234 * 1024);
});

test('a CSV says what a cell says when it holds no date or number', () => {
  const at = Date.UTC(2026, 0, 2);
  const date = (raw) => ({ key: m.sortKey('date', raw), text: raw, values: null });
  assert.equal(m.csvValue(date('Permanent'), 'date'), 'Permanent');
  assert.equal(m.csvValue(date('-'), 'date'), '');
  assert.equal(m.csvValue(date('2026-01-02 00:00:00'), 'date'), new Date(at).toISOString());
  assert.equal(m.csvValue({ key: 2048, text: '2 KB', values: null }, 'size'), 2048);
  assert.equal(m.csvValue({ key: 0, text: 'Online', values: null, worded: true }, 'number'), 'Online');
});

test('a picked value stays among the choices when no row holds it any more', () => {
  const rows = [row(0, 'a', '1', '', ['Read']), row(1, 'b', '1', '', ['Read'])];
  assert.deepEqual([...m.countValues(rows, rows, 3)], [['Read', 2]]);
  assert.deepEqual(
    [...m.countValues(rows, rows, 3, ['Unread', 'Read'])],
    [
      ['Unread', 0],
      ['Read', 2],
    ]
  );
});

test('the focus goes to the next row that stays, or else to the one before', () => {
  const list = ['a', 'b', 'c', 'd'];
  const stays = (kept) => (x) => kept.includes(x);
  assert.equal(m.neighbour(list, 'b', stays(['a', 'c', 'd'])), 'c');
  assert.equal(m.neighbour(list, 'b', stays(['a', 'd'])), 'd');
  assert.equal(m.neighbour(list, 'd', stays(['a', 'b'])), 'b');
  assert.equal(m.neighbour(list, 'b', stays([])), null);
  assert.equal(m.neighbour(list, 'x', stays(['a'])), null);
});

test("a button's words are not a cell's data", () => {
  const text = (data) => ({ nodeType: 3, data });
  const el = (nodeName, ...childNodes) => ({ nodeType: 1, nodeName, childNodes });
  const cell = el('TD', text('\n '), el('SPAN', text('Server started.')), el('BUTTON', el('SPAN', text('View Log'))));
  assert.equal(m.wordsOf(cell), 'Server started.');
  assert.equal(m.wordsOf(el('TD', el('B', text('Fox')), el('I', text('Bedrock')))), 'Fox Bedrock');
  const long = el('TD', text('smp-'), el('WBR'), text('scheduled.zip'), el('SPAN', text('Kept')));
  assert.equal(m.wordsOf(long), 'smp-scheduled.zip Kept', 'a place where the line may end is no space');
});
