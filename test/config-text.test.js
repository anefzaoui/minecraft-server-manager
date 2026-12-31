'use strict';

require('./helpers/env');
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const browserModule = require('./helpers/browserModule');

let parseConfig;
let changeValues;
let keepLineEnds;
before(async () => {
  ({ parseConfig, changeValues, keepLineEnds } = await browserModule('configText'));
});

const lines = (...all) => all.join('\r\n');

// A file per format, full of what a rewrite would lose. CRLF, and no last line end.
const JSON_FILE = lines(
  '\ufeff{',
  '    "seed": 1234567890123456789,',
  '  "ratio": 1.0, "small": 1e-7,',
  '    "nothing": null,',
  '    "motd": "line one\\nline two",',
  '    "sign": "\\u00a7aHi \\/ \\"you\\"",',
  '    "raw": "§b",',
  '    "list": [1, 2.50, {"seed": 7}],',
  '    "lines": [',
  '        1',
  '    ],',
  '    "empty": {},',
  '    "a": { "on": true, "seed": 5, "deep": { "seed": 6 } },',
  '    "seed": 2,',
  '    "last":\t"x"',
  '}'
);
const JSON5_FILE = lines(
  '// top',
  '{',
  "  name: 'it\\'s', // what it is called",
  '  /* How many',
  '   * at once. */',
  '  "count": +5,',
  '  hex: 0xFF, big: Infinity, half: .5,',
  '  on: false,',
  '  // a trailing comma, too',
  '}',
  ''
);
const TOML_FILE = lines(
  '# top comment',
  'seed = 1234567890123456789',
  'ratio = 1.50   # note',
  'plus = +5',
  'many = 1_000',
  'odd = True',
  'color = "#ff0000" # a color',
  "path = 'C:\\temp'",
  'tab = "a\\tb"',
  'when = 1979-05-27 07:32:00Z',
  'mods = ["a", "b"]',
  'rows = [',
  '  "x = 1", # why',
  ']',
  'text = """',
  'seed = 9',
  '"""',
  '',
  '[client."a.b"]',
  '\tseed = 3',
  '  point = { x = 1, y = 2 }',
  'deep.er.on = true',
  '[[rule]]',
  'seed = 4',
  '[[rule]]',
  'seed = 5'
);
const PROPERTIES_FILE = lines(
  '#Fri Jan 01',
  '! also a comment',
  'motd=\\u00a7aHi\\: a\\=b # not a comment; nor this',
  'port = 025565',
  'speed:1.50',
  'on=TRUE',
  'spaced key',
  'empty=',
  'long=one, \\',
  '    two=2',
  'mixin.ai=false',
  'mixin.ai=true',
  'path=C\\:\\\\mods',
  'last=1'
);
const FORGE_FILE = lines(
  '# Configuration file',
  '',
  '##########',
  '# general',
  '##########',
  '',
  'general {',
  '    # Big trees. [default: true]',
  '    B:"Big Trees"=true',
  '    D:chance=0.50',
  '    S:color=#ff0000',
  '    S:list <',
  '        a=1',
  '        }',
  '     >',
  '',
  '    "in side" {',
  '        I:chance=5',
  '    }',
  '}',
  ''
);
const INI_FILE = lines(
  '; top',
  '[Main]',
  'on = Yes',
  'Dark = True ; at night',
  'count=5   # how many',
  'color = #fff',
  'name = "a b"  ',
  '[Other]',
  'count: 6'
);
const CONF_FILE = lines(
  'server {',
  '  port = 80',
  '  hosts = [',
  '    "a:1",',
  '    ["b=2"]',
  '  ]',
  '  name: "x"',
  '}'
);

/** Change one value and compare every byte before and after it. */
function changed(file, extension, name, value, nth = 0) {
  const parsed = parseConfig(file, extension);
  const at = parsed.fields.map((f, i) => (f.key === name ? i : -1)).filter((i) => i !== -1)[nth];
  assert.notEqual(at, undefined, `${name} is a setting`);
  const { start, end } = parsed.fields[at];
  const { text, errors } = changeValues(parsed, new Map([[at, value]]));
  if (errors) return { error: errors.get(at) };
  assert.equal(text.slice(0, start), file.slice(0, start), 'what stands before it');
  assert.equal(text.slice(text.length - (file.length - end)), file.slice(end), 'what stands behind it');
  return text.slice(start, text.length - (file.length - end));
}

/** key -> kind and value, in the order of the file. */
const seen = (file, extension) =>
  parseConfig(file, extension).fields.map((f) => `${f.group}|${f.key}|${f.kind}|${f.value}`);

const FILES = () => [
  [JSON_FILE, '.json'],
  [JSON5_FILE, '.json5'],
  [TOML_FILE, '.toml'],
  [PROPERTIES_FILE, '.properties'],
  [FORGE_FILE, '.cfg'],
  [INI_FILE, '.ini'],
  [CONF_FILE, '.conf'],
];

test('no change gives the same text, and every value can be written back as it was', () => {
  for (const [file, extension] of FILES()) {
    const parsed = parseConfig(file, extension);
    assert.ok(parsed, `${extension} has a form`);
    assert.equal(changeValues(parsed, new Map()).text, file);
    for (const { raw, start, end } of parsed.fields) assert.equal(file.slice(start, end), raw);
  }
});

test('JSON: one value changes, everything else keeps its bytes', () => {
  assert.deepEqual(seen(JSON_FILE, '.json'), [
    'General|seed|number|1234567890123456789',
    'General|ratio|number|1.0',
    'General|small|number|1e-7',
    'General|nothing|literal|null',
    'General|motd|text|line one\nline two',
    'General|sign|text|§aHi / "you"',
    'General|raw|text|§b',
    'General|list|literal|[1, 2.50, {"seed": 7}]',
    `General|lines|locked|${lines('[', '        1', '    ]')}`,
    'General|empty|literal|{}',
    'a|on|boolean|true',
    'a|seed|number|5',
    'a › deep|seed|number|6',
    'General|seed|number|2',
    'General|last|text|x',
  ]);
  const json = (name, value, nth) => changed(JSON_FILE, '.json', name, value, nth);
  assert.equal(json('seed', '9876543210987654321'), '9876543210987654321');
  assert.equal(json('seed', '8', 1), '8');
  assert.equal(json('seed', '8', 3), '8', 'the second one of the same name');
  assert.equal(json('ratio', '2'), '2.0', 'stays a number with a point');
  assert.equal(json('ratio', '.5'), '0.5');
  assert.equal(json('seed', '007'), '7');
  assert.deepEqual(json('seed', ''), { error: 'Enter a number.' });
  assert.equal(json('nothing', '"x"'), '"x"');
  assert.equal(json('motd', 'a\nb\tc\\ "d"'), '"a\\nb\\tc\\\\ \\"d\\""');
  assert.equal(json('sign', '§b😀'), '"\\u00a7b\\ud83d\\ude00"', 'signs stay escaped where they were');
  assert.equal(json('raw', '§cé'), '"§cé"');
  assert.equal(json('on', false), 'false');
  assert.equal(json('list', '[3]'), '[3]');
  assert.match(json('list', '[3').error, /way the file does/);
  assert.match(json('list', '{}').error, /way the file does/);
  assert.match(json('list', "['a']").error, /plain JSON/, 'JSON5 does not get into a JSON file');
  assert.match(json('lines', '[2]').error, /in Raw/);
});

test('JSON with comments, bare names and last commas', () => {
  const { fields } = parseConfig(JSON5_FILE, '.json5');
  assert.deepEqual(
    fields.map((f) => [f.key, f.kind, f.value, f.description]),
    [
      ['name', 'text', "it's", 'what it is called'],
      ['count', 'literal', '+5', 'How many at once.'],
      ['hex', 'literal', '0xFF', ''],
      ['big', 'literal', 'Infinity', ''],
      ['half', 'literal', '.5', ''],
      ['on', 'boolean', false, ''],
    ]
  );
  assert.equal(changed(JSON5_FILE, '.json5', 'name', 'that\'s "it"'), `'that\\'s "it"'`);
  assert.equal(changed(JSON5_FILE, '.json5', 'count', '6'), '6');
  assert.equal(changed(JSON5_FILE, '.json5', 'on', true), 'true');
});

test('TOML: types, tables and quotes', () => {
  assert.deepEqual(seen(TOML_FILE, '.toml'), [
    'General|seed|number|1234567890123456789',
    'General|ratio|number|1.50',
    'General|plus|literal|+5',
    'General|many|literal|1_000',
    'General|odd|locked|True',
    'General|color|text|#ff0000',
    'General|path|text|C:\\temp',
    'General|tab|text|a\tb',
    'General|when|literal|1979-05-27 07:32:00Z',
    'General|mods|literal|["a", "b"]',
    `General|rows|locked|${lines('[', '  "x = 1", # why', ']')}`,
    `General|text|locked|${lines('"""', 'seed = 9', '"""')}`,
    'client.a.b|seed|number|3',
    'client.a.b|point|literal|{ x = 1, y = 2 }',
    'client.a.b.deep.er|on|boolean|true',
    'rule 1|seed|number|4',
    'rule 2|seed|number|5',
  ]);
  const toml = (name, value, nth) => changed(TOML_FILE, '.toml', name, value, nth);
  assert.equal(toml('seed', '1', 3), '1', 'the second table of the same name');
  assert.equal(toml('ratio', '3'), '3.0');
  assert.equal(toml('color', 'a "b" \\ # c'), '"a \\"b\\" \\\\ # c"');
  assert.equal(toml('path', 'D:\\new'), "'D:\\new'");
  assert.equal(toml('path', "D:\\it's"), '"D:\\\\it\'s"', 'a single quote needs the other kind of text');
  assert.equal(toml('mods', '["c"]'), '["c"]');
  assert.match(toml('mods', '["c"').error, /way the file does/);
  assert.match(toml('mods', '["c"] # x').error, /way the file does/);
  assert.equal(toml('plus', '6'), '6');
  assert.match(toml('plus', 'six').error, /way the file does/);
  assert.equal(parseConfig('a = \n[b]\nc = 1\n', '.toml'), null, 'a file with a mistake opens in Raw');
});

test('.properties: read and written the way Java does', () => {
  assert.deepEqual(seen(PROPERTIES_FILE, '.properties'), [
    'General|motd|text|§aHi: a=b # not a comment; nor this',
    'General|port|text|025565',
    'General|speed|number|1.50',
    'General|on|boolean|true',
    'General|spaced|text|key',
    'General|empty|text|',
    `General|long|locked|${lines('one, \\', '    two=2')}`,
    'mixin|ai|boolean|false',
    'mixin|ai|boolean|true',
    'General|path|text|C:\\mods',
    'General|last|number|1',
  ]);
  const props = (name, value, nth) => changed(PROPERTIES_FILE, '.properties', name, value, nth);
  assert.equal(props('motd', ' §b: x\nü'), '\\ \\u00a7b\\: x\\n\\u00fc');
  assert.equal(props('path', 'D:\\a\\'), 'D\\:\\\\a\\\\', 'a backslash at the end does not swallow the next line');
  assert.equal(props('on', false), 'FALSE');
  assert.equal(props('ai', false, 1), 'false');
  assert.equal(props('empty', 'x = 1'), 'x = 1');
  assert.equal(props('spaced', '=x'), '\\=x', 'or it would be the sign behind the name');
  assert.equal(props('speed', '2'), '2');
  assert.equal(changed('a=ü\nb=x', '.properties', 'b', 'ö'), 'ö', 'a file that has such letters keeps having them');
});

test('.cfg of Forge, .ini and .conf', () => {
  assert.deepEqual(seen(FORGE_FILE, '.cfg'), [
    'general|Big Trees|boolean|true',
    'general|chance|number|0.50',
    'general|color|text|#ff0000',
    'general|list|locked|<…>',
    'general.in side|chance|number|5',
  ]);
  assert.equal(parseConfig(FORGE_FILE, '.cfg').fields[0].description, 'Big trees. [default: true]');
  assert.equal(changed(FORGE_FILE, '.cfg', 'chance', '6', 1), '6');
  assert.equal(changed(FORGE_FILE, '.cfg', 'Big Trees', false), 'false');
  assert.deepEqual(seen(INI_FILE, '.ini'), [
    'Main|on|text|Yes',
    'Main|Dark|boolean|true',
    'Main|count|number|5',
    'Main|color|text|#fff',
    'Main|name|text|"a b"',
    'Other|count|number|6',
  ]);
  assert.equal(changed(INI_FILE, '.ini', 'Dark', false), 'False');
  assert.equal(changed(INI_FILE, '.ini', 'count', '7'), '7');
  assert.equal(changed(INI_FILE, '.ini', 'name', '"c"'), '"c"');
  assert.deepEqual(seen(CONF_FILE, '.conf'), [
    'server|port|number|80',
    'server|hosts|locked|[',
    'server|name|text|"x"',
  ]);
  assert.equal(parseConfig('a { b = 1 }\n', '.conf'), null);
  assert.equal(parseConfig('a {\n b = 1\n', '.conf'), null);
});

test('TOML: a value that no reader takes is refused, however deep it stands', () => {
  const file = 'list = ["a"]\npoint = { a = 1 }\nday = 1979-05-27\nat = 07:32:00\n';
  const toml = (name, value) => changed(file, '.toml', name, value);
  for (const [name, value] of [
    ['list', '["a", foo]'],
    ['list', '[01]'],
    ['list', '[[1], [[foo]]]'],
    ['list', '[{ a = foo }]'],
    ['list', '["\\q"]'],
    ['list', '["\\ud800"]'],
    ['list', '[0x]'],
    ['list', '[1__0]'],
    ['list', '[1,\u00a02]'],
    ['point', '{ a = 1, }'],
    ['point', '{ a = 1, a = 2 }'],
    ['point', '{ a = 1, a.b = 2 }'],
    ['point', '{ a = [1979-13-01] }'],
    ['day', '1979-99-99'],
    ['day', '2023-02-29'],
    ['day', '1979-05-27T25:00:00'],
    ['day', '1979-05-27T07:32:00+99:00'],
    ['at', '07:61:00'],
    ['at', '07:32:00Z'],
  ])
    assert.match(toml(name, value).error ?? value, /the way the file does/, value);
  for (const [name, value] of [
    ['list', '["b", 0x1F, [1.5, -inf], { a = [1,] }, 1_000,]'],
    ['point', '{ a.b = 1, a.c = "\\U0001F600", "x y" = true }'],
    ['day', '2024-02-29T23:59:59.5-07:00'],
    ['at', '08:00:00.25'],
  ])
    assert.equal(toml(name, value), value);
  assert.equal(parseConfig('list = ["a", foo]\n', '.toml').fields[0].kind, 'locked', 'and shown when it stands there');
});

test('.json and .jsonc take the notation the file has, not all of JSON5', () => {
  const plain = '{\n  "list": ["a"],\n  "none": null\n}\n';
  const rich = '{\n  // c\n  "list": ["a",],\n  "none": null,\n  "hex": 0x1F\n}\n';
  const only = '{\n  // c\n  "list": ["a"],\n  "none": null\n}\n';
  for (const extension of ['.json', '.jsonc']) {
    for (const file of [plain, rich, only])
      for (const [name, value] of [
        ['list', "['b']"],
        ['list', '[0x2F]'],
        ['list', '[+1]'],
        ['list', '[.5]'],
        ['list', '[{a: 1}]'],
        ['list', '["\\x41"]'],
        ['none', '0x2F'],
        ['none', "'b'"],
      ])
        assert.match(changed(file, extension, name, value).error ?? value, /plain JSON/, value);
    assert.match(changed(plain, extension, 'list', '["b",]').error, /plain JSON/);
    assert.match(changed(plain, extension, 'list', '[1 /* one */]').error, /plain JSON/);
    assert.match(changed(only, extension, 'list', '["b",]').error, /plain JSON/);
    assert.equal(changed(only, extension, 'list', '[1 /* one */]'), '[1 /* one */]');
    assert.equal(changed(rich, extension, 'list', '["b",]'), '["b",]');
    assert.equal(changed(rich, extension, 'hex', '0x2F'), '0x2F', 'the value was written so before');
  }
  assert.equal(changed(plain, '.json5', 'list', "['b', 0x2F,]"), "['b', 0x2F,]");
});

test('.ini, .cfg and .conf: the comment behind a value is not part of it, and stays', () => {
  const file = lines(
    'mode = fast # fast or slow',
    'name = a#b ; c',
    'text = "x # y"  # z',
    'color = #fff',
    'none = # nothing yet',
    'odd = "x # y',
    'last = 1'
  );
  for (const extension of ['.ini', '.cfg']) {
    assert.deepEqual(
      parseConfig(file, extension).fields.map((f) => [f.key, f.kind, f.value, f.description]),
      [
        ['mode', 'text', 'fast', 'fast or slow'],
        ['name', 'text', 'a#b', 'c'],
        ['text', 'text', '"x # y"', 'z'],
        ['color', 'text', '#fff', ''],
        ['none', 'text', '', 'nothing yet'],
        ['odd', 'locked', '"x # y', ''],
        ['last', 'number', '1', ''],
      ]
    );
    const parsed = parseConfig(file, extension);
    const { text } = changeValues(
      parsed,
      new Map([
        [0, 'slow'],
        [4, 'x'],
      ])
    );
    assert.equal(text, file.replace('fast #', 'slow #').replace('none = #', 'none =x #'));
    assert.equal(changed(file, extension, 'mode', ''), '');
    assert.match(changed(file, extension, 'mode', 'a # b').error, /in Raw/, 'would end at the #');
    assert.match(changed(file, extension, 'mode', '#a').error, /in Raw/, 'would be a comment');
    assert.equal(changed(file, extension, 'color', '#000'), '#000');
  }
  assert.equal(parseConfig('a = x // y\n', '.conf').fields[0].value, 'x');
  const forge = parseConfig(
    'g {\n    S:"a:b" <\n        x=1\n     >\n    S:motd=Hi # all\n    I:n=5 # five\n    S:open=[\n}\n',
    '.cfg'
  ).fields;
  assert.deepEqual(
    forge.map((f) => f.value),
    ['<…>', 'Hi # all', '5', '['],
    'Forge reads a text to the end of its line'
  );
});

test('.conf: a text with signs that mean something there gets quotes', () => {
  const file = 'motd = hello # c\nurl = "http://x"\nlist = [1, 2]\nmix = ${a}/b\n';
  const conf = (name, value) => changed(file, '.conf', name, value);
  assert.equal(conf('motd', 'two words'), 'two words');
  for (const value of [
    'red #1',
    'a // b',
    '$x',
    'a "b" c',
    '{',
    'a}',
    '[x',
    'x]',
    'a, b',
    'a+b',
    'a:b',
    'a=b',
    ' a',
    'null',
    'C:\\mods',
    '',
  ])
    assert.equal(conf('motd', value), JSON.stringify(value));
  assert.equal(conf('url', '"http://y"'), '"http://y"', 'typed with its quotes');
  assert.match(conf('url', '"http://y').error, /Use Raw/);
  assert.match(conf('url', '"C:\\mods"').error, /Use Raw/);
  assert.deepEqual(seen(file, '.conf').slice(2), ['General|list|locked|[1, 2]', 'General|mix|locked|${a}/b']);
});

test('a number too large for an input is shown as it stands', () => {
  for (const [file, extension] of [
    ['{"a": 1e400, "b": 1}', '.json'],
    ['a = 1e400\nb = 1\n', '.toml'],
    ['a=1e400\nb=1\n', '.ini'],
    ['a=1e400\nb=1\n', '.properties'],
  ]) {
    const [a] = parseConfig(file, extension).fields;
    assert.notEqual(a.kind, 'number');
    assert.equal(a.value, '1e400');
    assert.equal(changed(file, extension, 'b', '2'), '2');
    assert.deepEqual(changed(file, extension, 'b', '1e400'), { error: 'Enter a number.' });
  }
});

test('several changes at once, and one that cannot be written stops them all', () => {
  const file = 'a=1\nb=2\nc=x\n';
  const parsed = parseConfig(file, '.ini');
  const all = (...pairs) => changeValues(parsed, new Map(pairs));
  assert.equal(all([2, 'long word'], [0, '10']).text, 'a=10\nb=2\nc=long word\n');
  const { text, errors } = all([0, '10'], [1, 'two']);
  assert.equal(text, undefined);
  assert.deepEqual([...errors], [[1, 'Enter a number.']]);
});

test('a file without settings, or of another kind, has no form', () => {
  for (const [text, extension] of [
    ['[1, 2]', '.json'],
    ['{}', '.json'],
    ['{"a": 1', '.json'],
    ['{"a": 1} x', '.json'],
    ['{"a": "\\u43a\\n9"}', '.json'],
    [`${'['.repeat(5000)}`, '.json'],
    [`{"a":${'['.repeat(5000)}${']'.repeat(5000)}}`, '.json'],
    ['', '.toml'],
    ['a: 1\n', '.yml'],
    ['<a>1</a>', '.xml'],
  ])
    assert.equal(parseConfig(text, extension), null, text.slice(0, 20));
});

test('Raw gives every line its own end back', () => {
  const inArea = (text) => text.replace(/\r\n|\r/g, '\n');
  for (const [file] of FILES()) assert.equal(keepLineEnds(file, inArea(file)), file);
  assert.equal(keepLineEnds('a\r\nb\r\nc', 'a\nnew\nb\nc\n'), 'a\r\nnew\r\nb\r\nc\r\n');
  const mixed = 'a\r\nb\n\nc\r\nd\ne\r\n';
  assert.equal(keepLineEnds(mixed, inArea(mixed)), mixed);
  assert.equal(keepLineEnds(mixed, 'A\nb\n\nc\nd\nE\n'), 'A\r\nb\n\nc\r\nd\nE\r\n');
  assert.equal(keepLineEnds('a\r\nb\nc\r\n', 'a\nB\nc\n'), 'a\r\nB\nc\r\n', 'an edited line too');
  assert.equal(keepLineEnds('a\nb', 'a\nb\nc'), 'a\nb\nc');
  assert.equal(keepLineEnds('', 'a\nb'), 'a\nb');
});
