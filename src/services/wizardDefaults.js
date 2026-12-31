'use strict';

// What the create wizard starts with, for every setting it shows (#158). An
// admin's choices are kept in the settings table as { values: { KEY: 'text' },
// extraEnv: 'KEY=value lines' }, and only fill in the wizard: servers that exist
// never read them, a blueprint brings its own values, and a server made through
// the API gets what its request names. Memory, CPU and disk have their own
// defaults (settings.getDefaults).
//
// Everybody who can create a server sees them in the wizard, so nothing that
// looks like a password or a key is taken.

const httpError = require('../utils/httpError');
const catalog = require('../config/field-catalog');
const settings = require('./settings');
const { isSecretKey, hasSecretUrl } = require('../utils/logSanitize');
const { recordEvent } = require('../events');
const logger = require('../logger')(require('node:path').basename(__filename));

const KEY = 'wizard_defaults';
const MAX_TEXT = 1000;
const MAX_LIST = 8000;
const NUMERIC = new Set(['number', 'size-mb', 'range']);

/** @typedef {typeof catalog.fields[number] & Record<string, any>} Field */

/** @returns {Field[]} */
const wizardFields = () => [
  ...catalog.wizardCardFields(),
  ...catalog.wizardAdvancedSections().flatMap((s) => s.fields),
];

/** The value the wizard shows for a field nobody set a default for, as text ('' = empty). */
function builtIn(/** @type {Field} */ field) {
  const value = field.wizardDefault ?? field.default;
  if (field.type === 'boolean') return value ? 'true' : 'false';
  return value === undefined ? '' : String(value);
}

const optionsOf = (/** @type {Field} */ f) =>
  (f.options || []).filter((/** @type {any} */ o) => !f.wizardOptions || f.wizardOptions.includes(o.value));

/** "name=value" for something that must stay secret, or a password inside an address. */
const SECRET_VALUE =
  /(?:^|[^a-z])(?:password|passwd|passphrase|secret|token|api[-_]?key)["']?\s*[=:]\s*\S|:\/\/[^/\s:@]+:[^/\s@]+@/i;
const looksSecret = (/** @type {string} */ text) => SECRET_VALUE.test(text) || hasSecretUrl(text);
/** Whether a variable holds something only its owner should read, by its name or by its value. */
const holdsSecret = (/** @type {string} */ key, /** @type {string} */ value) =>
  isSecretKey(key) || looksSecret(value) || (/webhook/i.test(key) && value.includes('://'));

/** Variables without a field that the panel sets itself or leaves out of every server (servers.js assembleEnv). */
const PANEL_ONLY = new Set(['MODPACK_PLATFORM', 'MOD_PLATFORM', 'LOAD_ENV_FROM_FILE', 'SERVER_RUNNER']);

const secretRefused = (/** @type {string} */ what) =>
  httpError(
    400,
    `${what} looks like it holds a password or a key. Everybody who can create a server would see it, so set it on the server itself instead.`
  );

/**
 * One field's default as it is stored, or null for "the built-in one".
 * @param {Field} field
 * @param {unknown} raw
 * @returns {string | null}
 */
function cleanValue(field, raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).replace(/\r\n?/g, '\n').trim();
  if (text === '' || text === builtIn(field)) return null;
  const no = (/** @type {string} */ why) => httpError(400, `${field.label}: ${why}`);
  if (text.includes('\0')) throw no('this text has characters that are not allowed.');
  if (field.type === 'boolean') {
    if (text !== 'true' && text !== 'false') throw no('choose on or off.');
    return text;
  }
  if (field.type === 'enum') {
    if (!optionsOf(field).some((/** @type {any} */ o) => o.value === text)) throw no('pick one of the listed choices.');
    return text;
  }
  if (NUMERIC.has(field.type)) {
    const n = Number(text);
    if (!Number.isFinite(n) || (!Number.isInteger(n) && !(field.step % 1))) throw no('enter a whole number.');
    if (field.min !== undefined && n < field.min) throw no(`the lowest value is ${field.min}.`);
    if (field.max !== undefined && n > field.max) throw no(`the highest value is ${field.max}.`);
    return String(n);
  }
  if (field.type === 'list') {
    if (text.length > MAX_LIST) throw no(`keep it under ${MAX_LIST} characters.`);
  } else {
    if (text.includes('\n')) throw no('use a single line.');
    if (text.length > MAX_TEXT) throw no(`keep it under ${MAX_TEXT} characters.`);
  }
  if (field.type === 'duration' && !/^\d+(ms|s|m|h)$/.test(text)) throw no('enter a time such as 2s or 5m.');
  if (field.key === 'TZ' && !settings.isValidTimezone(text)) {
    throw no(`there is no time zone called "${text}". Use a name like Europe/Paris.`);
  }
  if (field.key === 'VERSION' && !/^[\w][\w. +-]{0,31}$/.test(text)) throw no('enter a version such as 1.21.4.');
  if (looksSecret(text)) throw secretRefused(field.label);
  return text;
}

/**
 * The extra environment variables, one KEY=value per line. A variable with a
 * field of its own belongs there, and the ones the panel sets itself are refused.
 * @param {unknown} raw
 */
function cleanExtraEnv(raw) {
  const lines = String(raw ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length > 100 || lines.join('\n').length > MAX_LIST) {
    throw httpError(400, 'Extra environment variables: that is too much text for a default.');
  }
  const own = new Map(wizardFields().map((f) => [f.key, f.label]));
  for (const line of lines) {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!m) {
      throw httpError(400, `Extra environment variables: "${line.slice(0, 40)}" is not a KEY=value line.`);
    }
    const [, key, value] = m;
    if (holdsSecret(key, value)) throw secretRefused(key);
    if (own.has(key)) {
      throw httpError(400, `Extra environment variables: ${key} has its own field, "${own.get(key)}". Set it there.`);
    }
    if (PANEL_ONLY.has(key) || catalog.getField('env', key)) {
      throw httpError(400, `Extra environment variables: the panel sets ${key} itself, so it can't have a default.`);
    }
  }
  return lines.join('\n');
}

/**
 * What is saved, without anything that stopped being valid (a setting that
 * left the catalog, a choice that is gone).
 * @returns {{ values: Record<string, string>, extraEnv: string }}
 */
function get() {
  const saved = settings.get(KEY, {}) || {};
  /** @type {Record<string, string>} */
  const values = {};
  for (const field of wizardFields()) {
    try {
      const value = cleanValue(field, saved.values?.[field.key]);
      if (value !== null) values[field.key] = value;
    } catch {
      // no longer valid: the built-in one applies
    }
  }
  let extraEnv = '';
  try {
    extraEnv = cleanExtraEnv(saved.extraEnv);
  } catch {
    // same
  }
  return { values, extraEnv };
}

/** Java doesn't start with a starting heap that is larger than the heap. */
function assertHeapFits(/** @type {number} */ heapMb, /** @type {Record<string, string>} */ values = get().values) {
  if (Number(values.INIT_MEMORY) > heapMb) {
    throw httpError(
      400,
      `The default memory at the start (${values.INIT_MEMORY} MB) can't be larger than the default memory for Minecraft (${heapMb} MB). Change one of the two.`
    );
  }
}

/** Combinations that would make every new server fail, or fight each other. */
async function assertUsable(/** @type {Record<string, string>} */ values) {
  for (const field of wizardFields()) {
    const other = field.conflictsWith;
    if (other && values[field.key] === 'true' && values[other] === 'true') {
      const label = catalog.getField('env', other)?.label || other;
      throw httpError(400, `${field.label} and ${label} can't both be on. Turn one of them off.`);
    }
  }
  assertHeapFits(settings.getDefaults().heapMb, values);
  if (values.CURSEFORGE_FILES && !require('./apiKeys').getKey('curseforge')) {
    throw httpError(400, 'CurseForge files need an API key. Add yours in Settings first.');
  }
  if (values.VERSION) await assertVersion(values.VERSION, values.TYPE || 'VANILLA');
}

/** Refuse a Minecraft version that doesn't exist, or that the default server type has no build for. */
async function assertVersion(/** @type {string} */ version, /** @type {string} */ type) {
  if (version === 'SNAPSHOT') {
    if (type === 'VANILLA') return;
    throw httpError(
      400,
      'Only Vanilla servers can follow the newest snapshot. Pick a version, or Vanilla as the type.'
    );
  }
  /** @type {{ id: string }[]} */
  const known = await require('./mojang')
    .listVersions({ includeAll: true, limit: 5000 })
    .catch(() => []); // offline: nothing to compare with
  if (known.length && !known.some((v) => v.id === version)) {
    throw httpError(400, `Mojang has no Minecraft version called "${version}".`);
  }
  await require('./versionUpgrade').assertServerTypeHasBuild(
    /** @type {any} */ ({ type, env: {}, mc_version: 'LATEST' }),
    version
  );
}

/**
 * Change some defaults: a value sets one, null (or the built-in value) goes back
 * to the built-in one, and what isn't named stays. `reset` drops them all.
 * @param {{ values?: Record<string, string | null>, extraEnv?: string, reset?: boolean }} patch
 * @param {{ actor?: string }} [opts]
 */
async function update({ values: changes = {}, extraEnv, reset = false }, { actor = 'system' } = {}) {
  const before = get();
  const next = reset ? { values: {}, extraEnv: '' } : { values: { ...before.values }, extraEnv: before.extraEnv };
  if (!reset) {
    const byKey = new Map(wizardFields().map((f) => [f.key, f]));
    for (const [key, raw] of Object.entries(changes)) {
      const field = byKey.get(key);
      if (!field) throw httpError(400, `The create wizard has no setting called "${key}".`);
      const value = cleanValue(field, raw);
      if (value === null) delete next.values[key];
      else next.values[key] = value;
    }
    if (extraEnv !== undefined) next.extraEnv = cleanExtraEnv(extraEnv);
    await assertUsable(next.values);
  }
  const labels = wizardFields()
    .filter((f) => before.values[f.key] !== next.values[f.key])
    .map((f) => f.label);
  if (before.extraEnv !== next.extraEnv) labels.push('Extra Environment Variables');
  if (!labels.length) return next;

  if (Object.keys(next.values).length || next.extraEnv) settings.set(KEY, next);
  else settings.remove(KEY);
  recordEvent({
    actor,
    type: 'config-changed',
    summary: reset
      ? 'Defaults for new servers went back to the built-in ones.'
      : `Defaults for new servers changed: ${labels.slice(0, 6).join(', ')}${labels.length > 6 ? `, and ${labels.length - 6} more` : ''}.`,
  });
  logger.info('Changed the defaults for new servers.', { actor, changed: labels.length, reset });
  return next;
}

/** "Paper, Purpur, and more" for a field that only fits some server types, or null. */
function typesLabel(/** @type {Field} */ field) {
  if (!field.types) return null;
  const all = catalog.getField('env', 'TYPE')?.options || [];
  const names = field.types.map((/** @type {string} */ t) => all.find((o) => o.value === t)?.label || t);
  return names.length > 4 ? `Only for ${names.slice(0, 3).join(', ')}, and similar` : `Only for ${names.join(', ')}`;
}

/** A field as a form shows it: what it holds now, what it goes back to, and which types it is for. */
function present(/** @type {Field} */ field, /** @type {Record<string, string>} */ values) {
  const preset = values[field.key];
  return { ...field, options: field.options && optionsOf(field), preset, typesLabel: typesLabel(field) };
}

/** Everything the wizard needs to start with the defaults filled in. */
function forWizard() {
  const { values, extraEnv } = get();
  /** @type {Record<string, any>} */
  const cards = {};
  for (const f of catalog.wizardCardFields()) cards[f.key] = values[f.key] ?? builtIn(f);
  const advancedSections = catalog
    .wizardAdvancedSections()
    .map((s) => ({ ...s, fields: s.fields.map((f) => present(f, values)) }));
  return { cards, advancedSections, extraEnv };
}

/** The defaults page: the same settings, grouped the way the wizard groups them. */
function forPage() {
  const { values, extraEnv } = get();
  const row = (/** @type {Field} */ f) => {
    const own = builtIn(f);
    const shown = f.type === 'boolean' ? (own === 'true' ? 'On' : 'Off') : labelOf(f, own);
    // The form's "default" is what the wizard starts with, not what the image would do.
    const start = f.type === 'boolean' ? own === 'true' : own === '' ? undefined : own;
    return { ...present(f, values), default: start, builtIn: own, builtInLabel: shown };
  };
  const sections = [
    { id: 'cards', label: 'Basics', icon: 'pickaxe', fields: catalog.wizardCardFields().map(row) },
    ...catalog.wizardAdvancedSections().map((s) => ({ ...s, fields: s.fields.map(row) })),
  ];
  return { sections, extraEnv, changed: Object.keys(values).length + (extraEnv ? 1 : 0) };
}

/** What "built-in" means for a field, in words. */
function labelOf(/** @type {Field} */ f, /** @type {string} */ value) {
  if (f.key === 'TZ') return "the panel's time zone";
  if (value === '') return 'empty';
  return (f.options || []).find((/** @type {any} */ o) => o.value === value)?.label || value;
}

module.exports = { get, update, forWizard, forPage, holdsSecret, assertHeapFits };
