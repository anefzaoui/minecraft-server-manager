// @ts-nocheck - dynamic HTTP-JSON interop with four loader registries.
'use strict';

// Loader BUILD versions for the "From mods" wizard and the Versions tab's loader
// picker, so a server can pin a specific Fabric/Quilt/NeoForge/Forge loader
// instead of always tracking latest. Each source is a public registry endpoint;
// results are cached in api_cache and getBuilds is best-effort - on any failure
// we still return a usable "Latest" option so the picker never dead-ends. The
// chosen build maps to the itzg env var:
//   fabric → FABRIC_LOADER_VERSION   quilt → QUILT_LOADER_VERSION
//   neoforge → NEOFORGE_VERSION      forge → FORGE_VERSION
//   cleanroom → CLEANROOM_LOADER_VERSION
// An empty version means "don't pin" - let the image resolve the latest itself.

const path = require('node:path');
const db = require('../db');
const logger = require('../logger')(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');
const mojang = require('./mojang');

const TTL_MS = 6 * 60 * 60 * 1000;
const MAX_BUILDS = 40; // keep the dropdown sane; the picker also takes a typed build
const LATEST = { version: '', label: 'Latest (Recommended)' };
// Registries don't all list builds in order (Forge's maven metadata doesn't), and
// a plain string sort puts 47.4.5 above 47.4.26. Numeric collation compares the
// digit runs as numbers. A pre-release sorts below its own release, as in
// semver: the part before the first "-" decides first, so 0.30.1 is newer than
// 0.30.1-beta.4 (collation alone would put the longer string after it).
const BUILD_COLLATOR = new Intl.Collator('en', { numeric: true });
/** >0 when build a is newer than build b. */
function compareBuilds(a, b) {
  const [coreA, ...preA] = String(a).split('-');
  const [coreB, ...preB] = String(b).split('-');
  const byCore = BUILD_COLLATOR.compare(coreA, coreB);
  if (byCore !== 0) return byCore;
  if (!preA.length || !preB.length) return preB.length - preA.length; // a release beats its pre-release
  return BUILD_COLLATOR.compare(preA.join('-'), preB.join('-'));
}
const byBuildDesc = (a, b) => compareBuilds(b, a);

const ENV_KEY = {
  fabric: 'FABRIC_LOADER_VERSION',
  quilt: 'QUILT_LOADER_VERSION',
  neoforge: 'NEOFORGE_VERSION',
  forge: 'FORGE_VERSION',
  cleanroom: 'CLEANROOM_LOADER_VERSION',
  paper: 'PAPER_BUILD',
};

/** itzg env var that pins this loader's build (null for loaders without one). */
function envKeyFor(loader) {
  return ENV_KEY[String(loader).toLowerCase()] || null;
}

/**
 * Fetch through the api_cache. `parse` turns the response into the JSON-able
 * value that gets cached - the default reads JSON; Forge's XML metadata passes
 * its own so the cache holds the extracted list, not 200 KB of XML. `nonEmpty`
 * says whether a response holds anything: a registry that answers 200 with an
 * error page or a truncated body must not be cached as "no builds" for hours,
 * so an empty one counts as a failure. `fresh` skips a cached copy that is
 * still in date (a stale copy still beats a failed fetch).
 */
async function cachedJson(cacheKey, url, { headers, parse = (res) => res.json(), nonEmpty, fresh = false } = {}) {
  const cached = db.get('SELECT value_json, fetched_at FROM api_cache WHERE key = ?', cacheKey);
  // SQLite datetime('now') is space-separated; normalize to ISO before parsing.
  if (!fresh && cached && Date.now() - Date.parse(cached.fetched_at.replace(' ', 'T') + 'Z') < TTL_MS) {
    return JSON.parse(cached.value_json);
  }
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json', ...headers },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    const data = await parse(res);
    if (nonEmpty && !nonEmpty(data)) throw new Error('The registry answered with an empty list');
    db.run(
      `INSERT INTO api_cache (key, value_json, fetched_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, fetched_at = excluded.fetched_at`,
      cacheKey,
      JSON.stringify(data)
    );
    return data;
  } catch (err) {
    if (cached) return JSON.parse(cached.value_json); // stale beats nothing
    throw err;
  }
}

// The builders below return EVERY build they know of, newest first; getBuilds
// caps the dropdown, while isKnownBuild checks a typed build against the lot.
// `fresh` bypasses an in-date cache (see checkBuild).

const isNonEmptyArray = (data) => Array.isArray(data) && data.length > 0;
const hasVersions = (data) => Boolean(data) && Array.isArray(data.versions) && data.versions.length > 0;

// Fabric & Quilt loader versions are independent of the Minecraft version.
async function fabricBuilds({ fresh } = {}) {
  const list = await cachedJson('loader:fabric', 'https://meta.fabricmc.net/v2/versions/loader', {
    nonEmpty: isNonEmptyArray,
    fresh,
  });
  return list
    .filter((v) => v && v.version)
    .map((v) => ({ version: v.version, label: v.stable ? `${v.version} (stable)` : v.version }));
}

async function quiltBuilds({ fresh } = {}) {
  const list = await cachedJson('loader:quilt', 'https://meta.quiltmc.org/v3/versions/loader', {
    nonEmpty: isNonEmptyArray,
    fresh,
  });
  // Quilt's list is in publish order (0.19.4 above 0.20.0-beta.14): sort it.
  return list
    .filter((v) => v && v.version)
    .map((v) => ({ version: v.version, label: v.version }))
    .sort((a, b) => byBuildDesc(a.version, b.version));
}

/**
 * NeoForge encodes the MC version in its build: 1.21.1 → "21.1.x", 1.21 → "21.0.x".
 * From the year-based releases on, the build starts with the MC version itself:
 * 26.3 → "26.3.0.x", 26.3.1 → "26.3.1.x".
 */
function neoforgePrefix(mc) {
  const legacy = /^1\.(\d+)(?:\.(\d+))?$/.exec(String(mc || ''));
  if (legacy) return `${legacy[1]}.${legacy[2] || '0'}.`;
  const yearly = /^(\d{2,})\.(\d+)(?:\.(\d+))?$/.exec(String(mc || ''));
  return yearly ? `${yearly[1]}.${yearly[2]}.${yearly[3] || '0'}.` : null;
}

async function neoforgeBuilds(mc, { fresh } = {}) {
  const data = await cachedJson(
    'loader:neoforge',
    'https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge',
    { nonEmpty: hasVersions, fresh }
  );
  // Builds for Minecraft snapshots and pre-releases ("26.1.0.0-alpha.1+snapshot-1",
  // "…+pre-3") share the release's prefix; a release server must not be
  // offered them. A server on a snapshot (no release prefix) keeps them: they
  // are its only builds. The API's order is lexicographic in places (alpha.9
  // above alpha.15), so sort rather than trust it.
  const all = (data.versions || []).slice().sort(byBuildDesc);
  const prefix = neoforgePrefix(mc);
  const matched = prefix ? all.filter((v) => v.startsWith(prefix) && !v.includes('+')) : all;
  return matched.map((v) => ({ version: v, label: /-beta$/i.test(v) ? `${v} (beta)` : v }));
}

/**
 * Every version in a maven-metadata.xml, as published. Forge's lists every build
 * ever published as "<mc>-<forge>", some older ones with a trailing "-<mc>" too,
 * in no reliable order.
 */
function parseForgeMaven(xml) {
  return [...String(xml).matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1].trim());
}

/** A cached maven-metadata.xml, as { versions }. */
const mavenVersions = (cacheKey, url, { fresh } = {}) =>
  cachedJson(cacheKey, url, {
    headers: { Accept: 'application/xml' },
    parse: async (res) => ({ versions: parseForgeMaven(await res.text()) }),
    nonEmpty: hasVersions,
    fresh,
  });

const forgeMaven = (opts) =>
  mavenVersions(
    'loader:forge-maven',
    'https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml',
    opts
  );

/** Every Forge build for one MC version, newest first. */
async function forgeMavenBuilds(mc, { fresh } = {}) {
  const data = await forgeMaven({ fresh });
  const prefix = `${mc}-`;
  const suffix = `-${mc}`;
  return (data.versions || [])
    .filter((v) => v.startsWith(prefix))
    .map((v) => v.slice(prefix.length))
    .map((v) => (v.endsWith(suffix) ? v.slice(0, -suffix.length) : v))
    .sort(byBuildDesc);
}

// The promotions feed names the recommended + latest build per MC, which label
// the full maven list. Either source alone still yields a usable list.
async function forgeBuilds(mc) {
  // Both sources at once: one after the other, two slow hosts would make the
  // wizard wait out both timeouts before it falls back.
  const [promosResult, mavenResult] = await Promise.allSettled([
    cachedJson('loader:forge', 'https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json'),
    forgeMavenBuilds(mc),
  ]);
  let promos = {};
  if (promosResult.status === 'fulfilled') {
    promos = promosResult.value.promos || {};
  } else {
    logger.debug('Fetching the Forge promotions feed failed; listing builds without labels.', {
      mc,
      err: serializeError(promosResult.reason, { includeStack: false }),
    });
  }
  const recommended = promos[`${mc}-recommended`];
  const latest = promos[`${mc}-latest`];
  let versions;
  if (mavenResult.status === 'fulfilled') {
    versions = mavenResult.value;
  } else {
    if (!recommended && !latest) throw mavenResult.reason;
    logger.debug('Fetching the Forge build list failed; offering the promoted builds only.', {
      mc,
      err: serializeError(mavenResult.reason, { includeStack: false }),
    });
    versions = [...new Set([latest, recommended].filter(Boolean))];
  }
  return versions.map((v) => {
    if (v === recommended) return { version: v, label: `${v} (Recommended)`, recommended: true };
    if (v === latest) return { version: v, label: `${v} (Latest)` };
    return { version: v, label: v };
  });
}

// Cleanroom only exists for Minecraft 1.12.2, and nearly every build it publishes
// is called an alpha ("0.7.21-alpha"), so the word says nothing about a build here.
async function cleanroomBuilds({ fresh } = {}) {
  const data = await mavenVersions(
    'loader:cleanroom',
    'https://maven.cleanroommc.com/com/cleanroommc/cleanroom/maven-metadata.xml',
    { fresh }
  );
  return data.versions
    .slice()
    .sort(byBuildDesc)
    .map((v) => ({ version: v, label: v }));
}

// Paper's build list is scoped to a single MC version, unlike the other
// loaders' one-global-fetch-then-filter shape - cache key includes `mc`.
//
// PaperMC moved distribution to the "Fill" v3 API (fill.papermc.io); the
// legacy api.papermc.io/v2 stopped receiving versions and 404s for MC
// releases above 1.21.11. v3 returns a BARE newest-first array of builds and
// names channels STABLE/RECOMMENDED/ALPHA/BETA - itzg's PAPER_CHANNEL
// vocabulary stays default/experimental, so map default → the release
// channels and experimental → the pre-release ones. Fill asks for a real
// User-Agent (its docs reserve the right to 403 anonymous clients).
const PAPER_CHANNEL_MAP = {
  default: new Set(['STABLE', 'RECOMMENDED']),
  experimental: new Set(['ALPHA', 'BETA']),
};
const PAPER_HEADERS = { 'User-Agent': 'MinecraftServerManager (self-hosted panel; github.com/anefzaoui)' };

/** Paper's (or Folia's) builds for one MC version as published, newest first. */
async function allPaperBuilds(mc, project = 'paper', { fresh } = {}) {
  const data = await cachedJson(
    `loader:${project}3:${mc}`,
    `https://fill.papermc.io/v3/projects/${project}/versions/${encodeURIComponent(mc)}/builds`,
    { headers: PAPER_HEADERS, fresh }
  );
  return (Array.isArray(data) ? data : []).filter(Boolean);
}
const buildChannel = (b) => String(b.channel).toUpperCase();

async function paperBuilds(mc, { channel = 'default' } = {}) {
  const wanted = PAPER_CHANNEL_MAP[channel] || PAPER_CHANNEL_MAP.default;
  const builds = (await allPaperBuilds(mc)).filter((b) => wanted.has(buildChannel(b)));
  return builds.map((b) => ({
    version: String(b.id),
    label: channel === 'default' ? String(b.id) : `${b.id} (${String(b.channel).toLowerCase()})`,
  }));
}

/** Every known build, newest first. Throws when the registry can't be reached. */
async function allBuilds(loader, mc, { channel, fresh } = {}) {
  const key = String(loader).toLowerCase();
  if (key === 'fabric') return fabricBuilds({ fresh });
  if (key === 'quilt') return quiltBuilds({ fresh });
  if (key === 'neoforge') return neoforgeBuilds(mc, { fresh });
  if (key === 'forge') return forgeBuilds(mc);
  if (key === 'cleanroom') return cleanroomBuilds({ fresh });
  if (key === 'paper') return paperBuilds(mc, { channel });
  return [];
}

/**
 * Build list for a loader (+ MC where the loader is MC-specific). Always starts
 * with the "Latest" no-pin option, then specific builds newest-first when the
 * registry is reachable. Never throws - a failed fetch yields the Latest option.
 */
async function getBuilds(loader, mc, { channel } = {}) {
  const key = String(loader).toLowerCase();
  let builds;
  try {
    const all = await allBuilds(key, mc, { channel });
    builds = all.slice(0, MAX_BUILDS);
    // The recommended build stays listed even when 40 newer ones push it past
    // the cap: the update checker offers it, and the picker labels it.
    const recommended = all.find((b) => b.recommended);
    if (recommended && !builds.includes(recommended)) builds.push(recommended);
  } catch (err) {
    logger.debug('Fetching loader builds failed; offering the "Latest" option only.', {
      loader: key,
      mc,
      err: serializeError(err, { includeStack: false }),
    });
    builds = []; // best-effort - fall through to Latest-only
  }
  return { loader: key, envKey: envKeyFor(key), builds: [LATEST, ...builds], default: '' };
}

/**
 * Whether `version` is a published build of this loader for this MC version -
 * the check behind a typed-in build, which may be older than the dropdown's
 * cap. Unlike getBuilds this throws when the registry can't be reached: an
 * unchecked build would only surface as a server that fails to install.
 */
async function isKnownBuild(loader, mc, version) {
  return (await checkBuild(loader, mc, version)).known;
}

/**
 * isKnownBuild, plus the closest newer build in the same release line when
 * `version` isn't one. Forge skips numbers (there is no 47.4.14 between
 * 47.4.13 and 47.4.15), while a mod's "needs 47.4.14 or above" reads like a
 * build to type - the refusal can then name the build that satisfies it. Only
 * the same line (47.4.x) counts, so a plain typo gets no misleading hint.
 * @returns {Promise<{ known: boolean, closestNewer: string|null }>}
 */
async function checkBuild(loader, mc, version) {
  // Forge's list straight from maven: forgeBuilds would fall back to the two
  // promoted builds and wrongly reject every other one.
  const list = (opts) =>
    String(loader).toLowerCase() === 'forge'
      ? forgeMavenBuilds(mc, opts)
      : allBuilds(loader, mc, opts).then((builds) => builds.map((b) => b.version));
  let versions = await list({});
  // A miss in a list cached up to 6 hours ago may be a build published since:
  // check the registry itself once before calling the build unpublished.
  if (!versions.includes(version)) versions = await list({ fresh: true });
  if (versions.includes(version)) return { known: true, closestNewer: null };
  const line = version.includes('.') ? version.slice(0, version.lastIndexOf('.') + 1) : null;
  const newer = line
    ? versions.filter((v) => v.startsWith(line) && compareBuilds(v, version) > 0).sort(compareBuilds)
    : [];
  return { known: false, closestNewer: newer[0] || null };
}

// Whether a server type has a build for one Minecraft version. Only types with
// a registry to ask are answered: Paper, Purpur, and the forks built on top of
// Paper, which can't ship a version Paper hasn't. Spigot and CraftBukkit come
// before Paper, and Canyon only exists for beta 1.7.3, so they are never held.
const PAPER_FORKS = new Set(['PUFFERFISH', 'LEAF', 'FOLIA']);

/**
 * @returns {Promise<{supported: boolean, heard: boolean}>} `heard` is false when
 *   no registry answered (it is down, or this type has none). Callers then treat
 *   the version as supported, so an outage never holds a version back.
 */
async function mcAvailableOnServerType(type, mc, { channel = 'default' } = {}) {
  try {
    if (type === 'PAPER' || PAPER_FORKS.has(type)) {
      const stable = await paperBuilds(mc, { channel: 'default' });
      if (stable.length || channel !== 'experimental') return { supported: stable.length > 0, heard: true };
      return { supported: (await paperBuilds(mc, { channel })).length > 0, heard: true };
    }
    if (type === 'PURPUR') {
      const data = await cachedJson(
        `loader:purpur:${mc}`,
        `https://api.purpurmc.org/v2/purpur/${encodeURIComponent(mc)}`
      );
      return { supported: isNonEmptyArray(data?.builds?.all), heard: true };
    }
  } catch (err) {
    // Both registries answer 404 for a version they haven't built yet.
    if (err.status === 404) return { supported: false, heard: true };
  }
  return { supported: true, heard: false };
}

// The newest Minecraft release each server type and channel has a build for.
// Pages ask on every render, so the answer is kept, one entry per type and
// channel, and callers asking at the same time share one lookup.
const newestMc = new Map(); // key -> { mc, until }
const newestMcInFlight = new Map(); // key -> Promise
const UNHEARD_TTL_MS = 5 * 60 * 1000; // a registry that is down is asked again soon

/** Null when nothing is known: no registry answered, or none of the newest releases is built. */
async function newestMcSupportedByServerType(type, { channel = 'default', maxProbes = 8 } = {}) {
  const key = `${type}:${channel}`;
  const kept = newestMc.get(key);
  if (kept && Date.now() < kept.until) return kept.mc;
  if (!newestMcInFlight.has(key)) {
    newestMcInFlight.set(
      key,
      findNewestMc().finally(() => newestMcInFlight.delete(key))
    );
  }
  return newestMcInFlight.get(key);

  async function findNewestMc() {
    const manifest = await mojang.getVersionManifest();
    let mc = null;
    let heard = true;
    for (const v of manifest.versions.filter((r) => r.type === 'release').slice(0, maxProbes)) {
      const answer = await mcAvailableOnServerType(type, v.id, { channel });
      heard = answer.heard;
      if (heard && answer.supported) mc = v.id;
      if (!heard || mc) break;
    }
    newestMc.set(key, { mc, until: Date.now() + (heard ? TTL_MS : UNHEARD_TTL_MS) });
    return mc;
  }
}

// ---- What changing an existing server's version needs to know (#132) ----

// Leaf and Pufferfish have builds of their own that the panel can't list, and
// what Paper has says nothing about them.
const PAPER_PROJECT = { PAPER: 'paper', FOLIA: 'folia' };

/** The Minecraft version a NeoForge build is for: "21.1.9" → 1.21.1, "26.4.1.7-beta" → 26.4.1. */
function neoforgeMc(build) {
  const [a, b, c] = String(build).split(/[.-]/);
  if (Number(a) < 26) return b === '0' ? `1.${a}` : `1.${a}.${b}`;
  return c === '0' ? `${a}.${b}` : `${a}.${b}.${c}`;
}

/** Purpur's versions, oldest first, and the newest one it calls finished (`metadata.current`). */
const purpurProject = () =>
  cachedJson('loader:purpur-versions', 'https://api.purpurmc.org/v2/purpur', { nonEmpty: hasVersions });

/** The versions after the finished one are out too, as early builds. */
function isEarlyPurpur(project, mc) {
  const current = project.versions.indexOf(project.metadata?.current);
  return current !== -1 && project.versions.indexOf(mc) > current;
}

/** Every Minecraft version PaperMC lists for a project, newest first, pre-releases included. */
async function paperVersions(project, { fresh } = {}) {
  const data = await cachedJson(
    `loader:${project}3-versions`,
    `https://fill.papermc.io/v3/projects/${project}/versions`,
    {
      headers: PAPER_HEADERS,
      parse: async (res) => ({ versions: (await res.json()).versions.map((v) => v.version.id) }),
      nonEmpty: hasVersions,
      fresh,
    }
  );
  return data.versions;
}

const gameVersions = (loader, url) => cachedJson(`loader:${loader}-game`, url, { nonEmpty: isNonEmptyArray });

// The first NeoForge was published under Forge's name, in a list of its own. The
// image knows where to find it.
const FIRST_NEOFORGE = '1.20.1';

const neoforgeAll = async () =>
  (await neoforgeBuilds(null)).map((b) => b.version).filter((v) => !v.includes('+') && !/-alpha/i.test(v));

/**
 * Every Minecraft version this server type has any build for. Null when there
 * is no list to go by: the type has none (Vanilla, the hybrids), or its registry
 * doesn't answer.
 * @returns {Promise<Set<string>|null>}
 */
async function mcVersionsOf(type) {
  try {
    if (PAPER_PROJECT[type]) return new Set(await paperVersions(PAPER_PROJECT[type]));
    if (type === 'PURPUR') return new Set((await purpurProject()).versions);
    if (type === 'FABRIC' || type === 'QUILT') {
      const url =
        type === 'FABRIC' ? 'https://meta.fabricmc.net/v2/versions/game' : 'https://meta.quiltmc.org/v3/versions/game';
      return new Set((await gameVersions(type.toLowerCase(), url)).map((v) => v.version));
    }
    if (type === 'FORGE') return new Set((await forgeMaven()).versions.map((v) => v.split('-')[0]));
    if (type === 'NEOFORGE') return new Set([...(await neoforgeAll()).map(neoforgeMc), FIRST_NEOFORGE]);
  } catch (err) {
    logger.debug('Fetching the Minecraft versions of a server type failed; none is held back.', {
      type,
      err: serializeError(err, { includeStack: false }),
    });
  }
  return null;
}

// Types whose Minecraft versions the panel can look up. The rest (Spigot, the
// hybrids) publish no list, so nothing is ever said about what they have.
const LISTED_TYPES = new Set([
  'VANILLA',
  'PURPUR',
  'FABRIC',
  'QUILT',
  'FORGE',
  'NEOFORGE',
  ...Object.keys(PAPER_PROJECT),
]);
const listsVersions = (type) => LISTED_TYPES.has(type);

/**
 * What a server type has for one Minecraft version.
 *   ready    a normal build
 *   early    only builds its makers call beta or alpha (`channel` says which);
 *            `pin` names the build variable the image needs to install one
 *   none     nothing yet
 *   unknown  nobody to ask, or no answer: never a reason to refuse
 * @returns {Promise<{ state: 'ready'|'early'|'none'|'unknown', channel?: 'beta'|'alpha',
 *   pin?: { envKey: string, build: string } }>}
 */
async function mcBuildState(type, mc) {
  try {
    if (PAPER_PROJECT[type]) {
      const builds = await allPaperBuilds(mc, PAPER_PROJECT[type]);
      if (builds.some((b) => PAPER_CHANNEL_MAP.default.has(buildChannel(b)))) return { state: 'ready' };
      if (!builds.length) return { state: 'none' };
      return { state: 'early', channel: buildChannel(builds[0]) === 'ALPHA' ? 'alpha' : 'beta' };
    }
    if (type === 'NEOFORGE' && mc !== FIRST_NEOFORGE) {
      const builds = (await neoforgeAll()).filter((v) => neoforgeMc(v) === mc);
      if (builds.some((v) => !/-beta/i.test(v))) return { state: 'ready' };
      if (!builds.length) return { state: 'none' };
      // Left to itself the image only installs finished NeoForge builds.
      return { state: 'early', channel: 'beta', pin: { envKey: ENV_KEY.neoforge, build: builds[0] } };
    }
    if (type === 'PURPUR') {
      const project = await purpurProject();
      if (!project.versions.includes(mc)) return { state: 'none' };
      return isEarlyPurpur(project, mc) ? { state: 'early', channel: 'beta' } : { state: 'ready' };
    }
    if (type === 'VANILLA') return { state: 'ready' }; // Mojang's own list is the one asked from
  } catch (err) {
    return { state: err.status === 404 ? 'none' : 'unknown' };
  }
  const versions = await mcVersionsOf(type);
  if (!versions) return { state: 'unknown' };
  return { state: versions.has(mc) ? 'ready' : 'none' };
}

/**
 * The newest Minecraft release a server type has a finished build for. Without an
 * answer from its registry that is simply the newest one: an outage holds nothing back.
 * @param {string} type
 * @param {{ id: string, type: string }[]} versions Mojang's list, newest first
 * @param {string} current looked at no further than this one
 * @returns {Promise<string|null>} null when nothing newer than `current` is built
 */
async function newestReadyMc(type, versions, current) {
  for (const { id, type: kind } of versions) {
    if (id === current) return null;
    if (kind === 'release' && ['ready', 'unknown'].includes((await mcBuildState(type, id)).state)) return id;
  }
  return null;
}

// How far down PaperMC's list to look for a build of the wanted channel.
const MAX_LATEST_PROBES = 12;

/**
 * The Minecraft version the image installs for a server set to LATEST, chosen
 * the way the image does. Null when that can't be told right now.
 *
 * On Paper's experimental channel this is the newest version whose latest build
 * is still an early one. Once the newest version is finished, that is an OLDER
 * version, so it has to be worked out rather than assumed.
 * @param {string} type
 * @param {Record<string, string>} [env]
 * @param {{ fresh?: boolean }} [opts] fresh: ask Paper again instead of using an answer from
 *   earlier today, for a decision that can't be taken back
 * @returns {Promise<string|null>}
 */
async function latestMcFor(type, env = {}, { fresh = false } = {}) {
  const channel = (type === 'FOLIA' ? env.FOLIA_CHANNEL : env.PAPER_CHANNEL) || 'default';
  if ((type === 'PAPER' && channel !== 'default') || type === 'FOLIA') {
    const wanted = channel === 'alpha' ? new Set(['ALPHA']) : PAPER_CHANNEL_MAP[channel] || PAPER_CHANNEL_MAP.default;
    const project = PAPER_PROJECT[type];
    try {
      for (const mc of (await paperVersions(project, { fresh })).slice(0, MAX_LATEST_PROBES)) {
        const [newest] = await allPaperBuilds(mc, project, { fresh });
        if (newest && wanted.has(buildChannel(newest))) return mc;
      }
    } catch (err) {
      logger.debug('Working out what the newest version is for a server type failed.', {
        type,
        channel,
        err: serializeError(err, { includeStack: false }),
      });
    }
    return null;
  }
  if (type === 'PAPER') return newestMcSupportedByServerType(type);
  // The last one in Purpur's list, early builds included.
  if (type === 'PURPUR') return (await purpurProject()).versions.at(-1);
  // It looks for a build of "LATEST" by that name, so there is no answer.
  if (type === 'PUFFERFISH') return null;
  if (type === 'NEOFORGE') {
    const beta = /^beta$/i.test(env.NEOFORGE_VERSION || '');
    const build = (await neoforgeAll()).find((v) => /-beta/i.test(v) === beta);
    return build ? neoforgeMc(build) : null;
  }
  if (type === 'FORGE') {
    const { promos = {} } = await cachedJson(
      'loader:forge',
      'https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json'
    );
    const last = Object.keys(promos).pop();
    return last ? last.split('-')[0] : null;
  }
  return (await mojang.getVersionManifest()).latest.release;
}

module.exports = {
  listsVersions,
  mcVersionsOf,
  mcBuildState,
  newestReadyMc,
  latestMcFor,
  neoforgeMc,
  getBuilds,
  isKnownBuild,
  checkBuild,
  compareBuilds,
  envKeyFor,
  mcAvailableOnServerType,
  newestMcSupportedByServerType,
  neoforgePrefix,
  parseForgeMaven,
};
