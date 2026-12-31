// Config files as a list of settings, and back without touching anything else.
// parseConfig() finds where each value stands in the text; changeValues() puts new
// characters in exactly those places, so comments, order, indentation, number
// formats and line ends stay as the file has them. A value that can't be changed
// safely as one line comes back `locked`: the page shows it and points to Raw. A
// file it doesn't understand gives null. Pure functions, no DOM and no imports, so
// test/config-text.test.js runs this same file in Node.
//
// A field: { start, end, raw, kind, value, group, key, description }
//   kind    boolean | number | text   what a person edits, without quotes and escapes
//           literal   the file's own notation in one line: a list, a date, null
//           locked    only shown
//   value   true or false for boolean, else the text for its input

const PLAIN_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?$/;
/** A number an input can show: it has no place for 1e400. */
const isPlain = (raw) => PLAIN_NUMBER.test(raw) && Number.isFinite(Number(raw));
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/; // all but tab and line break: no input shows these
const LONGEST_LITERAL = 2000;
const DEEPEST = 200;

const PLAIN_JSON =
  'This file needs plain JSON here: names and texts in double quotes, decimal numbers, no comma after the last value.';
export const NOT_HERE = 'This file cannot hold that value as it is typed here. Change it in Raw.';

class Unclear extends Error {}

/** Walks a text. Anything unexpected throws Unclear, and then there is no form for the file. */
class Scanner {
  constructor(text) {
    this.text = text;
    this.i = 0;
    this.depth = 0;
    this.fields = [];
    this.uses = new Set(); // the notation that not every reader takes: see Json
  }

  get c() {
    return this.text[this.i];
  }

  fail() {
    throw new Unclear();
  }

  has(word) {
    return this.text.startsWith(word, this.i);
  }

  /** Read what a sticky pattern matches here, or null. */
  take(pattern) {
    pattern.lastIndex = this.i;
    const found = pattern.exec(this.text);
    if (found) this.i = pattern.lastIndex;
    return found && found[0];
  }

  need(pattern) {
    return this.take(pattern) ?? this.fail();
  }

  /** "[…]" or "{…}": `item` reads one member. Line breaks, comments and a last comma are fine. */
  members(close, item) {
    if (++this.depth > DEEPEST) this.fail();
    this.i += 1;
    let count = 0;
    for (this.skip(); this.c !== close; this.skip()) {
      if (this.i >= this.text.length) this.fail();
      item();
      count += 1;
      this.skip();
      if (this.c === ',') {
        this.i += 1;
        this.skip();
        if (this.c === close) this.uses.add('last comma');
      } else if (this.c !== close) this.fail();
    }
    this.i += 1;
    this.depth -= 1;
    return count;
  }
}

/** One value on its own: its type and the notation it uses, or null when the text is something else. */
function typeOf(Language, text) {
  const s = new Language(text);
  try {
    const { type } = s.value(true);
    return s.i === text.length ? { type, uses: s.uses } : null;
  } catch (err) {
    if (err instanceof Unclear) return null;
    throw err;
  }
}

/** What a value of JSON or TOML is in the form. */
function shape({ type, raw, decoded }) {
  if (type === 'boolean') return { kind: 'boolean', value: raw === 'true' };
  if (type === 'number' && isPlain(raw)) return { kind: 'number', value: raw };
  if (type === 'string' && decoded !== null && !CONTROL.test(decoded)) return { kind: 'text', value: decoded };
  if (type === 'unknown' || /[\r\n]/.test(raw) || raw.length > LONGEST_LITERAL) return { kind: 'locked', value: raw };
  return { kind: 'literal', value: raw };
}

const ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r' };
const unicode = (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;

/** The inside of a quoted string as text; null for an escape not every reader takes the same way. */
function unescapeQuoted(inside, { long = false } = {}) {
  let odd = false;
  const text = inside.replace(/\\(u[\da-fA-F]{4}|U[\da-fA-F]{8}|[^])/g, (all, code) => {
    if (code.length === 5) return String.fromCharCode(parseInt(code.slice(1), 16));
    if (long && code.length === 9 && parseInt(code.slice(1), 16) <= 0x10ffff)
      return String.fromCodePoint(parseInt(code.slice(1), 16));
    if (ESCAPES[code]) return ESCAPES[code];
    if ('"\'\\/'.includes(code)) return code;
    odd = true;
    return all;
  });
  return odd ? null : text;
}

function quote(value, mark, raw, long) {
  const inside = value.replace(/[\\\x00-\x1f\x7f]/g, (c) => {
    const letter = Object.keys(ESCAPES).find((k) => ESCAPES[k] === c);
    return c === '\\' ? '\\\\' : letter ? `\\${letter}` : unicode(c);
  });
  const marked = `${mark}${inside.replaceAll(mark, `\\${mark}`)}${mark}`;
  // A mod that wrote \u00a7 may read the file in a character set without that sign.
  if (!/\\u[\da-fA-F]{4}/i.test(raw)) return marked;
  return marked.replace(/[^\x00-\x7f]/gu, (c) =>
    long && c.length > 1 ? `\\U${c.codePointAt(0).toString(16).padStart(8, '0')}` : c.split('').map(unicode).join('')
  );
}

// ---- JSON, with the comments, last commas, bare names and single quotes of JSONC and JSON5 ----

const JSON_ESCAPE = /\\(?:["\\/bfnrt]|u[\da-fA-F]{4})/g;
const NO_ESCAPE = /\\(?:[1-9]|x(?![\da-fA-F]{2})|u(?![\da-fA-F]{4}))/;

class Json extends Scanner {
  skip() {
    for (;;) {
      const space = this.take(/[\s\ufeff]+/y);
      if (space && /[^ \t\r\n\ufeff]/.test(space)) this.uses.add('JSON5');
      if (space) continue;
      const at = this.i;
      const comment = this.take(/\/\/[^\r\n]*|\/\*[^]*?\*\//y);
      if (!comment) return;
      this.uses.add('comment');
      if (at !== this.notedAt) this.comments?.push(comment); // that one was about the setting before it
    }
  }

  string() {
    const mark = this.c;
    const raw = this.need(mark === '"' ? /"(?:[^"\\\r\n]|\\[^])*"/y : /'(?:[^'\\\r\n]|\\[^])*'/y);
    const inside = raw.replace(JSON_ESCAPE, ' ');
    if (mark === "'" || /[\\\x00-\x1f]/.test(inside)) this.uses.add('JSON5');
    if (NO_ESCAPE.test(inside)) this.fail();
    return raw;
  }

  value(quiet, path = []) {
    const start = this.i;
    let type;
    let count = 0;
    if (this.c === '{') {
      type = 'object';
      count = this.members('}', () => this.member(quiet, path));
    } else if (this.c === '[') {
      type = 'list';
      this.members(']', () => this.value(true));
    } else if (this.c === '"' || this.c === "'") {
      type = 'string';
      this.string();
    } else {
      const word = this.need(/[^\s,:[\]{}"'/]+/y);
      if (word === 'true' || word === 'false') type = 'boolean';
      else if (word === 'null') type = 'null';
      else if (PLAIN_NUMBER.test(word)) type = 'number';
      else if (
        /^[-+]?(?:0[xX][\da-fA-F]+|\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?|Infinity|NaN)$/.test(word)
      ) {
        type = 'number';
        this.uses.add('JSON5');
      } else this.fail();
    }
    return { type, start, end: this.i, raw: this.text.slice(start, this.i), count };
  }

  member(quiet, path) {
    const said = this.comments;
    this.comments = [];
    const name = this.c === '"' || this.c === "'" ? this.string() : this.need(/[\p{L}_$][\p{L}\p{N}_$]*/uy);
    if (!/^["']/.test(name)) this.uses.add('JSON5');
    const key = /^["']/.test(name) ? (unescapeQuoted(name.slice(1, -1)) ?? name.slice(1, -1)) : name;
    this.skip();
    if (this.c !== ':') this.fail();
    this.i += 1;
    this.skip();
    const v = this.value(quiet, [...path, key]);
    this.comments = [];
    if (quiet || v.count) return; // the settings inside it are the fields
    const decoded = v.type === 'string' ? unescapeQuoted(v.raw.slice(1, -1)) : null;
    const behind = /^([ \t]*,?[ \t]*)(\/\/[^\r\n]*)/.exec(this.text.slice(v.end, v.end + 1000));
    if (behind) this.notedAt = v.end + behind[1].length;
    this.fields.push({
      ...shape({ ...v, decoded }),
      start: v.start,
      end: v.end,
      raw: v.raw,
      type: v.type,
      uses: this.uses, // of the whole file
      group: path.join(' › '),
      key,
      path: [...path, key],
      description: (said.length || !behind ? said : [behind[2]])
        .map((c) => c.replace(/^\/[/*]+|\*+\/$/g, '').replace(/\s*[\r\n]+[\s*]*/g, ' '))
        .join(' ')
        .trim(),
    });
  }

  file() {
    this.comments = [];
    this.skip();
    if (this.c !== '{') this.fail();
    this.comments = []; // about the file, not its first setting
    this.value(false);
    this.skip();
    if (this.i < this.text.length) this.fail();
    return this.fields;
  }
}

// ---- TOML ----

const TOML_STRING = /"""(?:[^\\]|\\[^])*?"{3,5}|'''[^]*?'{3,5}|"(?:[^"\\\r\n]|\\[^\r\n])*"|'[^'\r\n]*'/y;
const TOML_WORD = /\d{4}-\d\d-\d\d \d\d:[\d:.]+(?:[zZ]|[-+]\d\d:\d\d)?|[^\s,[\]{}"'#=]+/y;

const TOML_NUMBER =
  /^(?:[-+]?(?:(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][-+]?\d(?:_?\d)*)?|inf|nan)|0x[\da-fA-F](?:_?[\da-fA-F])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)$/;
const TOML_DATE = /^(?:(\d{4})-(\d\d)-(\d\d))?(?:(?:^|[Tt ])(\d\d):(\d\d):(\d\d)(?:\.\d+)?([zZ]|[-+](\d\d):(\d\d))?)?$/;

/** A date, a time, or both, that exists: not the 99th of a month. */
function isTomlDate(word) {
  const found = TOML_DATE.exec(word);
  if (!word || !found) return false;
  const [year, month, day, hour, minute, second, , offHour, offMinute] = found.slice(1).map((n) => Number(n) || 0);
  if (!found[1] && found[7]) return false; // a time alone has no zone
  const days = [31, year % 4 || (!(year % 100) && year % 400) ? 28 : 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return (
    (!found[1] || (day >= 1 && day <= (days[month - 1] ?? 0))) &&
    Math.max(hour, offHour) < 24 &&
    Math.max(minute, second, offMinute) < 60
  );
}

/** Whether a text in quotes follows the rules of TOML. The pattern for it takes more than they do. */
function isTomlString(raw) {
  const long = /^("""|''')/.test(raw);
  const inside = long ? raw.slice(3, -3) : raw.slice(1, -1);
  if ((long ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x08\x0a-\x1f\x7f]/).test(inside)) return false;
  if (raw[0] === "'") return true;
  const escapes = inside.match(/\\[^]/g) || [];
  const codes = inside.replace(/\\\\/g, ' ').matchAll(/\\(?:u([^]{0,4})|U([^]{0,8}))/g);
  for (const [, short, wide] of codes) {
    const code = short ?? wide;
    const number =
      /^[\da-fA-F]+$/.test(code) && code.length === (short === undefined ? 8 : 4) ? parseInt(code, 16) : -1;
    if (number < 0 || number > 0x10ffff || (number >= 0xd800 && number <= 0xdfff)) return false;
  }
  return escapes.every((e) => /["\\btnfruU]/.test(e[1]) || (long && /[ \t\r\n]/.test(e[1])));
}

class Toml extends Scanner {
  skip() {
    while (this.take(/[ \t\r\n]+|#[^\r\n]*/y));
  }

  name() {
    const parts = [];
    do {
      this.take(/[ \t]+/y);
      const part = this.take(/[\p{L}\p{N}_-]+/uy) ?? this.need(/"(?:[^"\\\r\n]|\\[^\r\n])*"|'[^'\r\n]*'/y);
      parts.push(/^["']/.test(part) ? part.slice(1, -1) : part);
      this.take(/[ \t]+/y);
    } while (this.take(/\./y));
    return parts;
  }

  /** Its type is 'unknown' when no reader of TOML takes it, or something inside it, but it is clear where it ends. */
  value() {
    const start = this.i;
    let type;
    let wrong = false;
    const inner = () => {
      if (this.value().type === 'unknown') wrong = true;
    };
    if (this.c === '[') {
      type = 'list';
      this.members(']', inner);
    } else if (this.c === '{') {
      type = 'object';
      const names = [];
      this.uses.delete('last comma');
      this.members('}', () => {
        const name = this.name().join('\0');
        // The same name twice, or a = 1 next to a.b = 2.
        if (names.some((n) => `${n}\0`.startsWith(`${name}\0`) || `${name}\0`.startsWith(`${n}\0`))) wrong = true;
        names.push(name);
        this.need(/=[ \t]*/y);
        inner();
        this.uses.delete('last comma'); // of a list in it, where it is fine
      });
      if (this.uses.delete('last comma')) wrong = true;
    } else if (this.c === '"' || this.c === "'") {
      type = 'string';
      wrong = !isTomlString(this.need(TOML_STRING));
    } else {
      const word = this.need(TOML_WORD);
      if (word === 'true' || word === 'false') type = 'boolean';
      else if (isTomlDate(word)) type = 'date';
      else type = TOML_NUMBER.test(word) ? 'number' : 'unknown';
    }
    return { type: wrong ? 'unknown' : type, start, end: this.i, raw: this.text.slice(start, this.i) };
  }

  decode(raw) {
    if (/^("""|''')/.test(raw)) return null;
    return raw[0] === "'" ? raw.slice(1, -1) : unescapeQuoted(raw.slice(1, -1), { long: true });
  }

  file() {
    const seen = new Map(); // [[rules]] -> how many so far
    let table = [];
    let comments = [];
    this.take(/\ufeff/y);
    while (this.i < this.text.length) {
      this.take(/[ \t]+/y);
      const comment = this.take(/#[^\r\n]*/y);
      if (comment) comments.push(comment.replace(/^#+/, '').trim());
      else if (/[\r\n]/.test(this.c ?? '\n')) comments = [];
      else if (this.c === '[') {
        const many = this.take(/\[\[/y);
        if (!many) this.i += 1;
        table = this.name();
        this.need(many ? /\]\]/y : /\]/y);
        if (many) {
          const name = table.join('.');
          seen.set(name, (seen.get(name) || 0) + 1);
          table = [...table.slice(0, -1), `${table.at(-1)} ${seen.get(name)}`];
        }
        this.take(/[ \t]*(?:#[^\r\n]*)?/y);
        comments = [];
      } else {
        const path = this.name();
        this.need(/=[ \t]*/y);
        const v = this.value();
        const inline = this.take(/[ \t]*#[^\r\n]*/y) || '';
        this.fields.push({
          ...shape({ ...v, decoded: v.type === 'string' ? this.decode(v.raw) : null }),
          ...v,
          group: [...table, ...path.slice(0, -1)].join('.'),
          key: path.at(-1),
          path,
          description: comments.join(' ').trim() || inline.replace(/^\s*#+/, '').trim(),
        });
        comments = [];
        this.take(/[ \t]+/y);
      }
      if (this.i < this.text.length) this.need(/\r\n|\n|\r/y);
    }
    return this.fields;
  }
}

// ---- Files of lines ----

/** Every line of a text with its place and its own line end. */
function* linesOf(text) {
  const pattern = /([^\r\n]*)(\r\n|\n|\r|$)/g;
  for (const m of text.matchAll(pattern)) {
    if (m[0] || m.index === 0) yield { line: m[1], at: m.index, end: m[2] };
  }
}

const dotted = (name, group) => {
  const parts = name.split('.');
  return { group: group || parts.slice(0, -1).join('.'), key: parts.at(-1), path: [name] };
};

/** true, 12, or words: how a value without quotes is shown. */
function bareShape(raw) {
  if (/^(?:true|false)$/i.test(raw)) return { kind: 'boolean', value: raw.toLowerCase() === 'true' };
  return { kind: isPlain(raw) ? 'number' : 'text', value: raw };
}

function unescapeProperty(raw) {
  if (/\\u(?![\da-fA-F]{4})/.test(raw)) return null;
  return raw.replace(/\\(u[\da-fA-F]{4}|[^])/g, (_, code) => {
    if (code.length === 5) return String.fromCharCode(parseInt(code.slice(1), 16));
    return code === 'b' ? 'b' : (ESCAPES[code] ?? code);
  });
}

/** Whether a line ends in a backslash that isn't itself escaped. */
function goesOn(line) {
  let i = line.length;
  while (line[i - 1] === '\\') i -= 1;
  return (line.length - i) % 2 === 1;
}

/** The .properties files of Java: escapes, and long values that go on in the next line. */
function propertiesFields(text) {
  const fields = [];
  let section = '';
  let comments = [];
  const lines = [...linesOf(text)];
  for (let n = 0; n < lines.length; n++) {
    const { line, at } = lines[n];
    const body = line.replace(/^[\ufeff \t\f]+/, '');
    if (!body) comments = [];
    else if (/^[#!]/.test(body)) comments.push(body.replace(/^[#!]+/, '').trim());
    else if (/^\[[^\]]+\]\s*$/.test(body)) {
      section = body.slice(1, body.indexOf(']'));
      comments = [];
    } else {
      const head = /^(?:[^\\=: \t\f]|\\[^])*/.exec(body)[0];
      const gap = /^[ \t\f]*[=:]?[ \t\f]*/.exec(body.slice(head.length))[0];
      const start = at + line.length - body.length + head.length + gap.length;
      let last = lines[n];
      const first = n;
      while (goesOn(last.line) && n + 1 < lines.length) last = lines[++n];
      const end = Math.max(start, last.at + last.line.length);
      const raw = text.slice(start, end);
      const value = unescapeProperty(raw);
      let shown = bareShape(raw);
      if (n > first || goesOn(last.line)) shown = { kind: 'locked', value: raw };
      else if (value === null || CONTROL.test(value)) shown = { kind: 'literal', value: raw };
      else if (shown.kind === 'text') shown.value = value;
      const name = unescapeProperty(head) ?? head;
      fields.push({ ...shown, start, end, raw, ...dotted(name, section), description: comments.join(' ').trim() });
      comments = [];
    }
  }
  return fields;
}

const bare = (name) => name.trim().replace(/^(["'])(.*)\1$/, '$2');

/** Whether a value ends in a later line: then a function that is true for its last line. */
function goesOnBelow(raw) {
  if ((raw.match(/"""/g) || []).length % 2) return (/** @type {string} */ line) => line.includes('"""');
  if (raw[0] !== '[') return null;
  let depth = 0;
  const isLast = (/** @type {string} */ line) => {
    for (const c of line.replace(/"(?:[^"\\]|\\.)*"|'[^']*'|(?:#|\/\/).*/g, ''))
      depth += c === '[' ? 1 : c === ']' ? -1 : 0;
    return depth <= 0;
  };
  return isLast(raw) ? null : isLast;
}

const NAME = /^(?:"[^"]*"|'[^']*'|[^"'=:{}]+)$/;
const SETTING = /^((?:[BIDSC]:)?(?:"[^"]*"\s*|'[^']*'\s*|[^=:#]+))[=:]/;

/**
 * Where the comment behind a value starts, with the space before it: -1 without one,
 * null when quotes leave it open. "# note" with a space is one even without a value; #fff is a value.
 */
function noteAt(raw, slashes) {
  const isSign = (i) => '#;'.includes(raw[i]) || (slashes && raw.startsWith('//', i));
  if (/^(?:[#;]|\/\/)(?:\s|$)/.test(raw) && isSign(0)) return 0;
  const quotes = /^["'[{(]/.test(raw);
  let mark = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (mark) {
      if (c === '\\' && mark === '"') i += 1;
      else if (c === mark) mark = '';
    } else if (quotes && (c === '"' || c === "'")) mark = c;
    else if (i && isSign(i) && /\s/.test(raw[i - 1])) return raw.slice(0, i).trimEnd().length;
  }
  return mark && /\s(?:[#;]|\/\/)/.test(raw) ? null : -1;
}

// .conf is mostly HOCON, where these mean something outside of quotes.
const HOCON_SIGNS = /[$"{}[\]:=,+#`^?!@*&\\\x00-\x1f]|\/\/|^\s|\s$|^-(?!\d)|^null$|^$/;
const HOCON_TEXT = /^"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"$/;

/** .cfg, .conf and .ini have no one standard: "name = value" lines, [sections], and the { } and typed names of Forge. */
function lineFields(text, extension) {
  const fields = [];
  const inside = [];
  let section = '';
  let comments = [];
  let closing = null; // the end of a list over several lines
  for (const { line, at } of linesOf(text)) {
    const body = line.replace(/^\ufeff/, '').trim();
    if (closing) {
      if (closing(body)) closing = null;
      continue;
    }
    const group = [section, ...inside].filter(Boolean).join('.');
    const opens = body.endsWith('{') && NAME.exec(body.slice(0, -1).trimEnd().replace(/[=:]$/, '').trimEnd());
    const heading = !inside.length && /^\[([^[\]]+)\]\s*(?:[#;].*)?$/.exec(body);
    const listed = /^(?:[BIDSC]:)?(?:"[^"]*"\s*|[^=:"]*)<$/.test(body);
    const setting = listed ? [body, body.slice(0, -1)] : SETTING.exec(body);
    if (/^(?:[#;]|\/\/)/.test(body)) {
      const words = body.replace(/^(?:[#;~]+|\/\/)/, '').trim();
      if (/[^#~-]/.test(words)) comments.push(words);
      continue;
    }
    if (/^\},?$/.test(body)) {
      if (!inside.length) return null;
      inside.pop();
    } else if (opens) inside.push(bare(opens[0]));
    else if (heading) section = heading[1];
    else if (setting) {
      const [head, name] = setting;
      if (/[{}]/.test(name.replace(/"[^"]*"|'[^']*'/g, ''))) return null; // several settings in one line
      const whole = body.slice(head.length).trimStart();
      const forge = /^[BIDSC]:/.exec(name)?.[0]; // a typed name: its value is the rest of the line, # and all
      const words = forge === 'S:' || forge === 'C:';
      const note = words ? -1 : noteAt(whole, extension === '.conf');
      const raw = note === null || note === -1 ? whole : whole.slice(0, note);
      // A new value in front of a comment that stands alone goes right behind the =.
      const start = note === 0 ? at + line.indexOf(body) + head.length : at + line.trimEnd().length - whole.length;
      const said = comments.join(' ').trim();
      const field = { start, end: start + raw.length, raw, description: said, notes: !words };
      Object.assign(field, dotted(bare(name.replace(/^[BIDSC]:/, '')), group));
      const open = forge ? null : goesOnBelow(raw);
      if (listed) {
        closing = (l) => l === '>';
        Object.assign(field, { kind: 'locked', value: '<…>' });
      } else if (open) {
        closing = open;
        Object.assign(field, { kind: 'locked', value: raw });
      } else if (!forge && /^\{[^}]*$/.test(raw)) return null;
      else {
        const signs = extension === '.conf' && raw && HOCON_SIGNS.test(raw) && !HOCON_TEXT.test(raw);
        const unclear = note === null || signs || CONTROL.test(raw);
        Object.assign(field, unclear ? { kind: 'locked', value: raw } : bareShape(raw));
        if (raw !== whole)
          field.description ||= whole
            .slice(raw.length)
            .replace(/^\s*(?:[#;]+|\/\/)/, '')
            .trim();
      }
      fields.push(field);
    }
    comments = [];
  }
  return closing || inside.length ? null : fields;
}

// ---- What the page uses ----

const LANGUAGES = { '.json': Json, '.jsonc': Json, '.json5': Json, '.toml': Toml };
const LINES = { '.properties': propertiesFields, '.cfg': lineFields, '.conf': lineFields, '.ini': lineFields };

function readFields(text, extension) {
  const Language = LANGUAGES[extension];
  if (!Language) return LINES[extension]?.(text, extension) ?? null;
  try {
    return new Language(text).file();
  } catch (err) {
    if (err instanceof Unclear) return null;
    throw err;
  }
}

/**
 * The settings of a config file, or null when it can't be shown as a form.
 * @param {string} text the file as it is
 * @param {string} extension with its dot, in lower case
 * @param {Record<string, string>} [descriptions] by a setting's full or short name
 */
export function parseConfig(text, extension, descriptions = {}) {
  const fields = readFields(text, extension);
  if (!fields?.length) return null;
  for (const field of fields) {
    const name = field.path.join('.');
    const known = descriptions[name] || descriptions[name.toLowerCase()] || descriptions[field.path.at(-1)];
    field.description = known || field.description;
    field.group ||= 'General';
  }
  return { text, extension, fields };
}

const isJson = (text) => {
  try {
    JSON.parse(text.replace(/^\ufeff/, ''));
    return true;
  } catch {
    return false;
  }
};

/** Whether a file of this kind may hold the notation of a new value: what JSON5 adds only where it stood already. */
function fitsKind(extension, field, { uses }) {
  if (extension === '.toml' || extension === '.json5') return true;
  const own = typeOf(Json, field.raw)?.uses;
  return [...uses].every((use) => own?.has(use) || (use !== 'JSON5' && field.uses.has(use)));
}

/** The characters to write for a new value, or { error }. */
function written({ text, extension }, field, value) {
  const { kind, raw } = field;
  const Language = LANGUAGES[extension];
  if (kind === 'locked') return { error: NOT_HERE };
  if (kind === 'boolean') {
    const word = String(value);
    if (/^[A-Z][a-z]/.test(raw)) return { raw: word[0].toUpperCase() + word.slice(1) };
    return { raw: /^[A-Z]/.test(raw) ? word.toUpperCase() : word };
  }
  if (kind === 'number') {
    const typed = String(value)
      .trim()
      .replace(/^(-?)\+?0*(?=\d)/, '$1')
      .replace(/^(-?)\./, (_, minus) => `${minus}0.`);
    if (!isPlain(typed)) return { error: 'Enter a number.' };
    // Mods that expect 1.5 there may not take a 2 for it, only a 2.0.
    return { raw: Language && /[.eE]/.test(raw) && /^-?\d+$/.test(typed) ? `${typed}.0` : typed };
  }
  if (kind === 'literal') {
    const typed = value.trim();
    if (!Language) return { raw: typed };
    const found = typeOf(Language, typed);
    if (found && found.type !== 'unknown' && (found.type === field.type || field.type === 'null')) {
      return fitsKind(extension, field, found) ? { raw: typed } : { error: PLAIN_JSON };
    }
    return {
      error: `Write it the way the file does, for example (${raw.length > 60 ? `${raw.slice(0, 60)}…` : raw}).`,
    };
  }
  if (Language) {
    const literal = Language === Toml && raw[0] === "'";
    if (literal && !/['\x00-\x08\x0a-\x1f\x7f]/.test(value)) return { raw: `'${value}'` };
    return { raw: quote(value, literal ? '"' : raw[0], raw, Language === Toml) };
  }
  if (extension === '.conf') {
    if (!HOCON_SIGNS.test(value) || HOCON_TEXT.test(value)) return { raw: value };
    if (/^"|"$/.test(value))
      return { error: 'Use Raw for this: with quotes around a text, each " and \\ inside it needs a \\ in front.' };
    return { raw: quote(value, '"', raw, false) };
  }
  if (extension !== '.properties') {
    const typed = value.trim();
    // A color such as #fff stands there already, or many readers take it for a comment.
    if (field.notes && /^[#;]/.test(typed) && !/^[#;]/.test(raw)) return { error: NOT_HERE };
    return { raw: typed };
  }
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/^ /, '\\ ')
    .replace(/[\t\n\f\r]/g, (c) => `\\${Object.keys(ESCAPES).find((k) => ESCAPES[k] === c)}`)
    .replace(/\\[:=#!]/.test(raw) ? /[:=#!]/g : /^[:=]/, '\\$&'); // a first = would count as the sign behind the name
  // Which character set the reader expects is only clear when the file already uses one.
  return { raw: /[^\x00-\x7f\ufeff]/.test(text) ? escaped : escaped.replace(/[^\x00-\x7f]/g, unicode) };
}

/**
 * Put new values into the text. Reads the result again: every setting has to be
 * where it was, with the characters it had or the new ones, or nothing is changed.
 * @param {{ text: string, extension: string, fields: object[] }} parsed from parseConfig
 * @param {Map<number, string | boolean>} changes a field's place in `fields` -> its new value
 * @returns {{ text: string } | { errors: Map<number, string> }}
 */
export function changeValues(parsed, changes) {
  const errors = new Map();
  const news = new Map();
  for (const [index, value] of changes) {
    const { raw, error } = written(parsed, parsed.fields[index], value);
    if (error) errors.set(index, error);
    else news.set(index, raw);
  }
  if (errors.size) return { errors };

  const wasJson = ['.json', '.jsonc'].includes(parsed.extension) && isJson(parsed.text);
  const attempt = (picked) => {
    let text = '';
    let from = 0;
    for (const index of [...picked].sort((a, b) => a - b)) {
      const { start, end } = parsed.fields[index];
      text += parsed.text.slice(from, start) + news.get(index);
      from = end;
    }
    text += parsed.text.slice(from);
    if (wasJson && !isJson(text)) return null;
    const now = readFields(text, parsed.extension);
    const same = (field, i) => {
      const old = parsed.fields[i];
      if (!old || field.key !== old.key) return false;
      if (!picked.includes(i)) return field.raw === old.raw;
      // The same words must come out again, or the reader would see something else.
      const back = old.kind !== 'text' || field.kind !== 'text' || LINES[parsed.extension] === lineFields;
      return field.raw === news.get(i) && (back || field.value === changes.get(i));
    };
    return now?.length === parsed.fields.length && now.every(same) ? text : null;
  };
  const text = attempt([...news.keys()]);
  if (text !== null) return { text };
  for (const index of news.keys()) if (attempt([index]) === null) errors.set(index, NOT_HERE);
  if (!errors.size) for (const index of news.keys()) errors.set(index, NOT_HERE);
  return { errors };
}

/**
 * A text area turns every line end into \n. Give each line its own back: lines that
 * stayed keep theirs, new ones get what most lines of the file have.
 * @param {string} original the file @param {string} edited what the text area says
 */
export function keepLineEnds(original, edited) {
  const old = [...linesOf(original)];
  const lines = edited.split(/\r\n|\n|\r/);
  const count = {};
  for (const { end } of old) if (end) count[end] = (count[end] || 0) + 1;
  const usual = Object.keys(count).sort((a, b) => count[b] - count[a])[0] || '\n';
  const was = original.split(/\r\n|\n|\r/); // like `lines`, with the empty one after a last line end
  const endOf = (i) => old[i]?.end || usual;
  const ends = lines.map((_, i) => (lines.length === was.length ? endOf(i) : usual));
  let top = 0;
  while (top < lines.length && top < was.length && lines[top] === was[top]) {
    ends[top] = endOf(top);
    top += 1;
  }
  let low = 0;
  while (low < lines.length - top && low < was.length - top && lines.at(-1 - low) === was.at(-1 - low)) {
    ends[lines.length - 1 - low] = endOf(was.length - 1 - low);
    low += 1;
  }
  if (Object.keys(count).length > 1) {
    // Several places changed in a file that mixes line ends: follow the lines that are still in order.
    let i = top;
    for (let n = top; n < lines.length - low; n++) {
      const found = lines[n] ? was.indexOf(lines[n], i) : was[i] === '' ? i : -1;
      if (found !== -1 && found < was.length - low) {
        ends[n] = endOf(found);
        i = found + 1;
      }
    }
  }
  return lines.map((line, n) => (n < lines.length - 1 ? line + ends[n] : line)).join('');
}
