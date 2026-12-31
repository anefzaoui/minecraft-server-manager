'use strict';

// The .properties files of Java, read the way java.util.Properties reads them and
// changed without touching anything but the one value. Text in, text out: which
// bytes it came from is storage/serverProperties.js's business.

/**
 * @typedef {object} Entry
 * @property {string} key
 * @property {string} value
 * @property {number} from where the value starts in the text
 * @property {number} to where it ends, before the line end
 * @property {boolean} signed whether a = or : stands before the value
 * @property {boolean} gap whether anything (a space, a sign) stands between key and value
 * @property {number} start where its first line starts
 * @property {number} next where the line after it starts
 */

const LETTERS = { t: '\t', n: '\n', r: '\r', f: '\f' };

const unescape = (/** @type {string} */ raw) =>
  raw.replace(/\\(u[\da-fA-F]{4}|[^])/g, (_, code) =>
    code.length === 5 ? String.fromCharCode(parseInt(code.slice(1), 16)) : (LETTERS[code] ?? code)
  );

/** Whether a line goes on in the next one: an odd number of backslashes at its end. */
function goesOn(/** @type {string} */ text, /** @type {number} */ from, /** @type {number} */ to) {
  let i = to;
  while (i > from && text[i - 1] === '\\') i -= 1;
  return (to - i) % 2 === 1;
}

/**
 * Every setting of the file in its order, those that are there twice included.
 * @param {string} text
 * @returns {{ entries: Entry[], open: boolean }} open: the last setting would go on in a line added below it
 */
function parse(text) {
  const entries = [];
  let open = false;
  let i = 0;
  const take = (/** @type {RegExp} */ pattern) => {
    pattern.lastIndex = i;
    pattern.exec(text);
    i = Math.max(i, pattern.lastIndex);
  };
  while (i < text.length) {
    const start = i;
    /** @type {{ from: number, to: number, at: number }[]} */
    const pieces = []; // the parts of the text one setting is made of, and where each stands in it
    let line = '';
    let end = i;
    open = false;
    for (;;) {
      take(/[ \t\f]*/y);
      if (!line && /[#!]/.test(text[i] ?? '')) {
        take(/[^\r\n]*/y);
        take(/\r\n|\r|\n/y);
        break;
      }
      const from = i;
      take(/[^\r\n]*/y);
      const more = goesOn(text, from, i);
      pieces.push({ from, to: more ? i - 1 : i, at: line.length });
      line += text.slice(from, more ? i - 1 : i);
      end = i;
      take(/\r\n|\r|\n/y);
      open = more && i >= text.length;
      if (!more || !line || i >= text.length) break;
    }
    if (!line) continue;

    const key = /^(?:[^\\=: \t\f]|\\[^])*\\?/.exec(line)?.[0] ?? '';
    const gap = /^[ \t\f]*(?:([=:])[ \t\f]*)?/.exec(line.slice(key.length));
    const at = key.length + (gap?.[0].length ?? 0);
    const piece = pieces.findLast((p) => p.at <= at && p.at < line.length) ?? pieces[0];
    // Without a value: right behind the last sign of what is there.
    const before = pieces.findLast((p) => p.at < at) ?? pieces[0];
    entries.push({
      key: unescape(key),
      value: unescape(line.slice(at)),
      from: at < line.length ? piece.from + at - piece.at : before.from + at - before.at,
      to: end,
      signed: Boolean(gap?.[1]),
      gap: Boolean(gap?.[0]),
      start,
      next: i,
    });
  }
  return { entries, open };
}

/** What Java gets from the file: of a key that is there twice, the last. @param {string} text @returns {Map<string, string>} */
const valuesIn = (text) => new Map(parse(text).entries.map(({ key, value }) => [key, value]));

/**
 * Only what has to be escaped. Letters beyond ASCII do: old versions of the game read the
 * file as Latin-1 and new ones as UTF-8, and \u00e9 is the same in both.
 * @param {string} text
 */
const escape = (text) =>
  text
    .replace(/\\/g, '\\\\')
    .replace(/^[ \t\f]/, (c) => ({ ' ': '\\ ', '\t': '\\t', '\f': '\\f' })[c] ?? c)
    .replace(/[\r\n]/g, (c) => (c === '\n' ? '\\n' : '\\r'))
    .replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/**
 * Give one setting a value: only the characters of its value change. A key that isn't
 * there gets a line of its own at the end.
 * @param {string} text @param {string} key @param {string} value
 * @param {{ add?: boolean }} [options] add: false leaves a file without the key alone
 */
function withValue(text, key, value, { add = true } = {}) {
  const { entries, open } = parse(text);
  const entry = entries.findLast((e) => e.key === key);
  if (entry) {
    if (entry.value === value) return text;
    let raw = escape(value);
    if (!entry.gap) raw = `=${raw}`;
    else if (!entry.signed) raw = raw.replace(/^[=:]/, '\\$&'); // or it would be the sign itself
    return text.slice(0, entry.from) + raw + text.slice(entry.to);
  }
  if (!add) return text;
  const eol = /(?:\r\n|\r|\n)(?=[^\r\n]*$)/.exec(text)?.[0] ?? '\n'; // the last one the file has
  let head = text;
  if (text && !/[\r\n]$/.test(text)) head += eol;
  if (open && /(?:\\|[\r\n])$/.test(text)) head += eol; // an empty line ends the one that would go on
  return `${head}${escape(key).replace(/[ =:#!]/g, '\\$&')}=${escape(value)}${eol}`;
}

/**
 * Take settings out, every line of them, and leave the rest as it is.
 * @param {string} text @param {Iterable<string>} keys
 * @returns {{ text: string, removed: string[] }}
 */
function withoutKeys(text, keys) {
  const drop = new Set(keys);
  const removed = new Set();
  let kept = '';
  let from = 0;
  for (const { key, start, next } of parse(text).entries) {
    if (!drop.has(key)) continue;
    removed.add(key);
    kept += text.slice(from, start);
    from = next;
  }
  return { text: kept + text.slice(from), removed: [...removed] };
}

module.exports = { parse, valuesIn, withValue, withoutKeys };
