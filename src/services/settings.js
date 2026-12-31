'use strict';

// Panel-wide key/value settings (non-secret) stored in the `settings` table as
// JSON values. Secrets (API keys, RCON passwords) live in api_keys/servers,
// encrypted - never here.

const db = require('../db');
const net = require('node:net');
const httpError = require('../utils/httpError');
const { hostPort } = require('../utils/hostAddresses');

function get(key, fallback = null) {
  const row = db.get('SELECT value_json FROM settings WHERE key = ?', key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value_json);
  } catch {
    return fallback;
  }
}

function set(key, value) {
  db.run(
    `INSERT INTO settings (key, value_json) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    key,
    JSON.stringify(value)
  );
}

function remove(key) {
  db.run('DELETE FROM settings WHERE key = ?', key);
}

// ---------------------------------------------------------------------------
// Public host / domain: shown in connect addresses instead of the LAN IP, so
// players can be handed "mc.example.com:25565" instead of a raw IP. Optional.

function normalizeHost(host) {
  let h = String(host || '').trim();
  if (!h) return '';
  // An IPv6 address, bare or as pasted from elsewhere: [2001:db8::1]:25565.
  const v6 = h.replace(/^\[([^\]]+)\](:\d+)?$/, '$1');
  if (net.isIPv6(v6)) return v6.toLowerCase();
  h = h
    .replace(/^https?:\/\//i, '') // tolerate a pasted URL
    .replace(/\/.*$/, '') // drop any path
    .replace(/:\d+$/, '') // drop a trailing :port (the game port is appended per server)
    .trim()
    .toLowerCase();
  const valid =
    /^[a-z0-9.-]{1,253}$/.test(h) && !h.startsWith('.') && !h.endsWith('.') && !h.startsWith('-') && !h.includes('..');
  if (!valid) {
    throw httpError(400, 'Enter a valid domain or address, e.g. mc.example.com (no scheme, path or port).');
  }
  return h;
}

function getPublicHost() {
  const v = get('public_host', '');
  return typeof v === 'string' ? v : '';
}

/** Store (or clear, when empty) the public host. Returns the normalized value. */
function setPublicHost(host) {
  const clean = normalizeHost(host);
  if (clean) set('public_host', clean);
  else remove('public_host');
  return clean;
}

/** "host:port" using the configured public host, or null when none is set. */
function publicAddress(port) {
  const h = getPublicHost();
  return h ? hostPort(h, port) : null;
}

// ---------------------------------------------------------------------------
// Localization: timezone + country. Both default to "auto" - detected from the
// host OS via Intl - so timelines and dates read in the operator's local time
// without any setup. Stored values (when set) override the detection.

/** The host's IANA time zone (e.g. "America/New_York"), or UTC if undetectable. */
function detectSystemTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** Best-effort ISO-3166 alpha-2 country from the host locale (e.g. "US"). */
function detectSystemCountry() {
  try {
    const loc = Intl.DateTimeFormat().resolvedOptions().locale || '';
    const m = /-([A-Za-z]{2})\b/.exec(loc);
    if (m) return m[1].toUpperCase();
    const region = new Intl.Locale(loc).maximize().region;
    return region ? region.toUpperCase() : '';
  } catch {
    return '';
  }
}

function isValidTimezone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try {
    // Resolving a formatter throws RangeError for an unknown zone.
    Intl.DateTimeFormat('en-US', { timeZone: tz }).format();
    return true;
  } catch {
    return false;
  }
}

function isValidCountry(cc) {
  return typeof cc === 'string' && /^[A-Za-z]{2}$/.test(cc);
}

/** Effective time zone: the stored value, else the detected host zone. */
function getTimezone() {
  const v = get('timezone', '');
  return typeof v === 'string' && v ? v : detectSystemTimezone();
}

/** Store (or clear, when blank/"auto") the time zone. Returns the effective value. */
function setTimezone(tz) {
  const clean = String(tz || '').trim();
  if (!clean || clean.toLowerCase() === 'auto') {
    remove('timezone');
    return getTimezone();
  }
  if (!isValidTimezone(clean)) {
    const err = new Error(`Unknown time zone "${clean}". Use an IANA name like "America/New_York" or "Europe/Paris".`);
    err.status = 400;
    throw err;
  }
  set('timezone', clean);
  return clean;
}

/** Effective country: the stored value, else the detected host country. */
function getCountry() {
  const v = get('country', '');
  return typeof v === 'string' && v ? v : detectSystemCountry();
}

/** Store (or clear, when blank/"auto") the country. Returns the effective value. */
function setCountry(cc) {
  const clean = String(cc || '')
    .trim()
    .toUpperCase();
  if (!clean || clean === 'AUTO') {
    remove('country');
    return getCountry();
  }
  if (!isValidCountry(clean)) {
    const err = new Error('Country must be a 2-letter ISO code, e.g. US, GB, DE.');
    err.status = 400;
    throw err;
  }
  set('country', clean);
  return clean;
}

// ---------------------------------------------------------------------------
// Public read-only API (/api/v1). Off by default - it is an internet-facing
// surface, so serving it is a deliberate opt-in even though it stays inert
// until an admin also mints a token (services/apiTokens.js).

/** Whether GET /api/v1 is served. */
function isPublicApiEnabled() {
  return get('public_api_enabled', false) === true;
}

/** Enable or disable the public API. Returns the new state. */
function setPublicApiEnabled(on) {
  set('public_api_enabled', Boolean(on));
  return Boolean(on);
}

// ---------------------------------------------------------------------------
// Analytics: how long chat/death/advancement/command events and closed play
// sessions are kept. Both default to 90 days so an upgrade never silently
// changes retention until an admin picks a longer window.

const EVENT_RETENTION_KEY = 'analytics.eventRetentionDays';
const SESSION_RETENTION_KEY = 'analytics.sessionRetentionDays';
const ANALYTICS_RETENTION_CHOICES = [30, 90, 365, 'forever'];
const ANALYTICS_RETENTION_DEFAULT = 90;

function readRetention(key) {
  const v = get(key, ANALYTICS_RETENTION_DEFAULT);
  if (v === 'forever') return null;
  return ANALYTICS_RETENTION_CHOICES.includes(v) ? v : ANALYTICS_RETENTION_DEFAULT;
}

function writeRetention(key, value) {
  const v = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!ANALYTICS_RETENTION_CHOICES.includes(v)) {
    throw httpError(400, 'Choose 30 days, 90 days, 1 year, or forever.');
  }
  set(key, v);
  return readRetention(key);
}

/** Days to keep player events, or null for Forever. */
function getEventRetentionDays() {
  return readRetention(EVENT_RETENTION_KEY);
}

/** Store the event retention (30, 90, 365 or 'forever'). Returns the days or null. */
function setEventRetentionDays(value) {
  return writeRetention(EVENT_RETENTION_KEY, value);
}

/** Days to keep closed play sessions, or null for Forever. */
function getSessionRetentionDays() {
  return readRetention(SESSION_RETENTION_KEY);
}

/** Store the play-session retention (30, 90, 365 or 'forever'). Returns the days or null. */
function setSessionRetentionDays(value) {
  return writeRetention(SESSION_RETENTION_KEY, value);
}

/** A BCP-47 locale for date/number formatting, from host language + chosen country. */
function resolveLocale() {
  let sysLoc = 'en-US';
  try {
    sysLoc = Intl.DateTimeFormat().resolvedOptions().locale || 'en-US';
  } catch {
    /* keep default */
  }
  const lang = sysLoc.split('-')[0] || 'en';
  const country = getCountry();
  return country ? `${lang}-${country}` : sysLoc;
}

/** Everything the UI needs to render + edit localization. */
function localization() {
  const storedTz = get('timezone', '');
  const storedCc = get('country', '');
  return {
    timezone: getTimezone(),
    country: getCountry(),
    locale: resolveLocale(),
    timezoneAuto: !storedTz,
    countryAuto: !storedCc,
    systemTimezone: detectSystemTimezone(),
    systemCountry: detectSystemCountry(),
  };
}

/** Slim object exposed to the browser (window.MSM) for client-side formatting. */
function clientLocalization() {
  return { timezone: getTimezone(), locale: resolveLocale() };
}

// ---------------------------------------------------------------------------
// Defaults for new servers. The env/built-in base lives in config.defaults
// (see src/config resolveDefaults). An operator can override those per-field
// here so blueprints, API creates, and the create wizard pre-fill their values
// without editing .env. "Restore" drops the overrides back to the built-ins.

const config = require('../config');
const { containerLimitFor } = require('../utils/memoryRoom');
const DEFAULTS_KEY = 'panel_defaults';

const DEFAULT_FIELDS = ['heapMb', 'containerMemoryMb', 'cpus', 'diskQuotaGb', 'quotaWarnPct', 'quotaCriticalPct'];
const CLAMPS = {
  heapMb: [512, 262144],
  containerMemoryMb: [1024, 524288],
  cpus: [0, 128],
  diskQuotaGb: [0, 16384],
  quotaWarnPct: [0, 99],
  quotaCriticalPct: [1, 100],
};

/** Sanitise an incoming patch to known default fields within sane bounds. */
function sanitizeDefaults(patch = {}) {
  const out = {};
  for (const k of DEFAULT_FIELDS) {
    const raw = patch[k];
    if (raw === undefined || raw === null || raw === '') continue;
    const n = Number(raw);
    if (!Number.isFinite(n)) continue;
    const [min, max] = CLAMPS[k];
    out[k] = Math.min(max, Math.max(min, k === 'cpus' ? n : Math.round(n)));
  }
  return out;
}

// getDefaults() runs once per meter-bar/overview render (the Handlebars
// meterColor helper fans out per row). The effective defaults only change via
// setDefaults/resetDefaults, so memoize and invalidate on those two.
let defaultsCache = null;

/** The effective per-instance defaults: built-in/env base layered with saved overrides. */
function getDefaults() {
  if (!defaultsCache) {
    const saved = sanitizeDefaults(get(DEFAULTS_KEY, {}));
    // A heap saved without a limit gets one that fits it.
    const limit = saved.heapMb ? { containerMemoryMb: containerLimitFor(saved.heapMb) } : {};
    defaultsCache = { ...config.defaults, ...limit, ...saved };
  }
  return { ...defaultsCache };
}

/** Persist operator-set overrides for some/all default fields. Returns the new effective defaults. */
function setDefaults(patch) {
  const saved = get(DEFAULTS_KEY, {});
  const next = { ...saved, ...sanitizeDefaults(patch) };
  const effective = { ...config.defaults, ...next };
  if (effective.quotaWarnPct >= effective.quotaCriticalPct) {
    throw require('../utils/httpError')(400, 'The disk warning threshold must be lower than the critical threshold.');
  }
  set(DEFAULTS_KEY, next);
  defaultsCache = null;
  return getDefaults();
}

/** Clear operator overrides - back to the built-in/.env defaults. Returns the new effective defaults. */
function resetDefaults() {
  remove(DEFAULTS_KEY);
  defaultsCache = null;
  return getDefaults();
}

module.exports = {
  get,
  set,
  remove,
  getPublicHost,
  setPublicHost,
  publicAddress,
  normalizeHost,
  getEventRetentionDays,
  setEventRetentionDays,
  getSessionRetentionDays,
  setSessionRetentionDays,
  isPublicApiEnabled,
  setPublicApiEnabled,
  getTimezone,
  setTimezone,
  getCountry,
  setCountry,
  resolveLocale,
  detectSystemTimezone,
  detectSystemCountry,
  isValidTimezone,
  isValidCountry,
  localization,
  clientLocalization,
  getDefaults,
  setDefaults,
  resetDefaults,
  sanitizeDefaults,
  DEFAULT_FIELDS,
};
