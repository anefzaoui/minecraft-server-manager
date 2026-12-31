// @ts-nocheck - dynamic Docker/NBT/HTTP-JSON interop; not yet under checkJs (incremental typing).
'use strict';

// Modpack installation & pinning. Minecraft Server Manager NEVER installs an unpinned pack:
// "latest" is resolved to a concrete version id at install time, so container
// restarts can never silently upgrade a server (discovery: unpinned
// AUTO_CURSEFORGE/MODRINTH auto-upgrade on every start).

const path = require('node:path');
const httpError = require('../utils/httpError');
const db = require('../db');
const { recordEvent } = require('../events');
const serversService = require('./servers');
const logger = require('../logger')(path.basename(__filename));
const modrinth = require('./modrinthApi');
const curseforge = require('./curseforgeApi');
const modsService = require('./mods');
const versionPins = require('./versionPins');
const gtnhApi = require('./gtnhApi');
const { pickJavaTag, parseVersion } = require('./javaMatrix');
const { newerThan, unlessGone } = require('../utils/published');

/**
 * Resolve a pack reference to install candidates.
 * platform: 'curseforge' | 'modrinth' | 'ftb' | 'gtnh'
 * ref: slug/URL/id - versionId optional (null → resolve latest now, then pin).
 */
/**
 * CF bare slugs default to the MODS class in curseforge.resolveUrl, but this
 * service only ever deals in MODPACKS - spell it out as a modpacks URL so
 * slugs like "all-the-mods-10" resolve. Numeric IDs and full URLs pass through.
 */
function normalizeCurseforgeRef(ref) {
  const s = String(ref).trim();
  if (/^https?:\/\//i.test(s) || /^\d+$/.test(s)) return s;
  return `https://www.curseforge.com/minecraft/modpacks/${s}`;
}

async function resolvePack(platform, ref, { versionId = null, mcVersion, includeBeta = false } = {}) {
  if (platform === 'curseforge') {
    const project = await curseforge.resolveUrl(normalizeCurseforgeRef(ref));
    const files = await curseforge.getFiles(project.modId, { mcVersion });
    const file = versionId
      ? await curseforge.getFile(project.modId, Number(versionId))
      : files.find((f) => f.releaseType === 'release') || files[0];
    if (!file) throw httpError(404, `No installable file found for ${project.name}`);
    return {
      platform,
      projectRef: project.slug,
      projectId: String(project.modId),
      projectName: project.name,
      iconUrl: project.iconUrl,
      versionId: String(file.fileId),
      versionName: file.name,
      versionDate: file.fileDate,
      mcVersion: pickMcVersion(file.gameVersions),
      allVersions: files.slice(0, 25).map((f) => ({
        id: String(f.fileId),
        name: f.name,
        type: f.releaseType,
        date: f.fileDate,
        mcVersion: pickMcVersion(f.gameVersions),
      })),
    };
  }
  if (platform === 'modrinth') {
    const project = await modrinth.resolveUrl(ref);
    const versions = await modrinth.getVersions(project.projectId, { mcVersion });
    const version = versionId
      ? await modrinth.getVersion(versionId)
      : versions.find((v) => v.version_type === 'release') || versions[0];
    if (!version) throw httpError(404, `No installable version found for ${project.title}`);
    return {
      platform,
      projectRef: project.slug,
      projectId: project.projectId,
      projectName: project.title,
      iconUrl: project.iconUrl,
      versionId: version.id,
      versionName: version.version_number,
      versionDate: version.date_published,
      mcVersion: version.game_versions[version.game_versions.length - 1] || null,
      loaders: version.loaders,
      allVersions: versions.slice(0, 25).map((v) => ({
        id: v.id,
        name: v.version_number,
        type: v.version_type,
        date: v.date_published,
        mcVersion: v.game_versions[v.game_versions.length - 1] || null,
      })),
    };
  }
  if (platform === 'ftb') {
    const id = String(ref).match(/\d+/)?.[0];
    if (!id) throw httpError(400, 'FTB packs are referenced by numeric modpack ID.');
    if (!versionId) throw httpError(400, 'FTB installs need an explicit version ID (the panel never uses latest).');
    return {
      platform,
      projectRef: id,
      projectId: id,
      projectName: `FTB pack ${id}`,
      versionId: String(versionId),
      versionName: String(versionId),
      mcVersion: null,
    };
  }
  if (platform === 'gtnh') {
    // GTNH is a single project with no search API: `ref` is the constant 'gtnh',
    // and a pack version is its own id. The Minecraft version is hardcoded
    // because the index does not state one - GTNH is a 1.7.10 pack by definition.
    const all = await gtnhApi.listVersions({ includeBeta: true });
    // includeBeta only matters when versionId is absent (pickLatest's default
    // path) - an explicit versionId always resolves that exact entry regardless
    // of channel. Callers that already know a pin's channel (the upgrade
    // orchestrator) must pass it, or a beta-pinned server silently resolves to
    // the newest stable instead of the newest beta.
    const entry = versionId ? await gtnhApi.getVersion(String(versionId)) : gtnhApi.pickLatest(all, { includeBeta });
    if (!entry) throw httpError(502, 'The GTNH release index returned no installable versions.');
    return {
      platform,
      projectRef: 'gtnh',
      projectId: 'gtnh',
      projectName: 'GT New Horizons',
      iconUrl: null,
      versionId: entry.version,
      versionName: entry.version,
      versionDate: entry.releaseDate,
      mcVersion: '1.7.10',
      maxJavaVersion: entry.maxJavaVersion,
      channel: entry.channel,
      // Resolved here so the wizard can show the Java version without
      // re-implementing the matrix in the browser.
      javaTag: pickJavaTag('1.7.10', 'GTNH', { maxJavaVersion: entry.maxJavaVersion }),
      changelogUrl: entry.changelogUrl,
      // 'release' rather than 'stable': the version picker already suppresses
      // the channel suffix for 'release', so GTNH options render like every
      // other platform's with no display-code change.
      allVersions: all.map((e) => ({
        id: e.version,
        name: e.version,
        type: e.channel === 'beta' ? 'beta' : 'release',
        date: e.releaseDate,
        maxJavaVersion: e.maxJavaVersion,
      })),
    };
  }
  throw httpError(400, `Unknown modpack platform: ${platform}`);
}

/** Env vars implementing the PINNED install for each platform. */
function packEnv(resolved) {
  if (resolved.platform === 'curseforge') {
    return {
      TYPE: 'AUTO_CURSEFORGE',
      CF_SLUG: resolved.projectRef,
      CF_FILE_ID: resolved.versionId,
    };
  }
  if (resolved.platform === 'modrinth') {
    const env = {
      TYPE: 'MODRINTH',
      MODRINTH_MODPACK: resolved.projectRef,
      MODRINTH_VERSION: resolved.versionId,
    };
    // Record the loader so the panel (mods manager, BlueMap, update checks)
    // knows the ecosystem without re-querying the API.
    const loader = (resolved.loaders || []).find((l) => ['fabric', 'forge', 'neoforge', 'quilt'].includes(l));
    if (loader) env.MODRINTH_LOADER = loader;
    return env;
  }
  if (resolved.platform === 'gtnh') {
    // Deliberately NO SKIP_GTNH_UPDATE_CHECK here: the image's "update check"
    // is also its INSTALLER - with the check skipped, a fresh server never
    // downloads the pack at all and crash-loops on the missing files
    // (verified live: "Skipping GTNH Update/Install" → "could not open
    // `java9args.txt'"). Pinning GTNH_PACK_VERSION alone is what prevents
    // silent upgrades: the image installs exactly the pinned version and the
    // boot-time check just verifies the install matches the pin.
    return {
      TYPE: 'GTNH',
      GTNH_PACK_VERSION: resolved.versionId,
    };
  }
  return {
    TYPE: 'FTBA',
    FTB_MODPACK_ID: resolved.projectRef,
    FTB_MODPACK_VERSION_ID: resolved.versionId,
  };
}

// The user's own pack tuning, per platform: exclusions (what "disable a pack
// mod" writes), force-includes and install knobs. A version change of the SAME
// pack carries these over (otherwise every disabled pack mod comes back); a
// different pack starts clean, since mod tokens only mean something in one pack.
// Deliberately absent: the pack/version selectors and loader override (they
// belong to the old version) and SKIP_GTNH_UPDATE_CHECK (it would stop the
// image installing the new version at all).
const PACK_TUNING_KEYS = {
  curseforge: [
    'CF_EXCLUDE_MODS',
    'CF_FORCE_INCLUDE_MODS',
    'CF_EXCLUDE_ALL_MODS',
    'CF_OVERRIDES_EXCLUSIONS',
    'CF_IGNORE_MISSING_FILES',
    'CF_FORCE_SYNCHRONIZE',
    'CF_PARALLEL_DOWNLOADS',
    'CF_SET_LEVEL_FROM',
    'CF_API_KEY',
  ],
  modrinth: [
    'MODRINTH_EXCLUDE_FILES',
    'MODRINTH_FORCE_INCLUDE_FILES',
    'MODRINTH_IGNORE_MISSING_FILES',
    'MODRINTH_FORCE_SYNCHRONIZE',
    'MODRINTH_OVERRIDES_EXCLUSIONS',
    'MODRINTH_PROJECTS',
  ],
  gtnh: ['GTNH_DELETE_BACKUPS'],
  ftb: [],
};

/** True when `resolved` is another version of the pack the server already runs. */
function isSamePack(server, previous, resolved) {
  const norm = (ref) => String(ref || '').toLowerCase();
  if (previous)
    return previous.platform === resolved.platform && norm(previous.project_ref) === norm(resolved.projectRef);
  const inferred = require('./packPins').inferPackIdentity(server.type, server.env);
  return Boolean(
    inferred && inferred.platform === resolved.platform && norm(inferred.ref) === norm(resolved.projectRef)
  );
}

/**
 * Apply a pack (install or version change) to an existing server:
 * updates env with the pinned reference, records server_packs, flags recreate.
 * The caller decides when to restart (upgrade orchestrator stops first).
 */
async function applyPack(serverId, resolved, { actor = 'system', force = false } = {}) {
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');

  // World-safety guard (learned the hard way): applying a pack that targets a
  // different MC version than the existing world either crashes on boot
  // (downgrade) or irreversibly upgrades the world. Require explicit consent.
  if (!force) {
    const warnings = worldVersionWarnings(server, resolved);
    if (warnings.length) {
      const err = httpError(409, warnings.join(' '));
      err.warnings = warnings;
      err.requiresForce = true;
      throw err;
    }
  }

  const previous = db.get('SELECT * FROM server_packs WHERE server_id = ?', serverId);
  // Strip EVERY previous pack-selection/exclusion env var (CF_/MODRINTH_/FTB_/GTNH_)
  // before merging the new pack env: switching platform (or version) must not
  // leave stale slugs, file pins or loader overrides behind. Unrelated user env
  // is preserved, and so is the pack tuning when only the version changes.
  // SKIP_GTNH_ is its own prefix (not GTNH_-prefixed) because that env var
  // name is dictated by the container image's contract.
  const keep = new Set(isSamePack(server, previous, resolved) ? PACK_TUNING_KEYS[resolved.platform] || [] : []);
  const cleanedEnv = Object.fromEntries(
    Object.entries(server.env).filter(([key]) => keep.has(key) || !/^(CF_|MODRINTH_|FTB_|GTNH_|SKIP_GTNH_)/.test(key))
  );
  const env = { ...cleanedEnv, ...packEnv(resolved) };
  // GTNH's own server start scripts ship -Dfml.queryResult=confirm, and the
  // itzg launcher path loses it. Without it, the FIRST boot after any pack
  // version change over an existing world blocks forever on Forge's
  // "/fml confirm" world-migration console prompt - which RCON can't reach
  // (it isn't listening yet), so the upgrade monitor burns its whole window
  // and reports a timeout (verified live on a 2.7.4 → 2.8.4 world). The panel
  // always takes a pre-update backup, so confirming is the intended path.
  // Merge, don't clobber: a user-set JVM_DD_OPTS keeps its own pairs.
  const FML_CONFIRM = 'fml.queryResult=confirm';
  if (resolved.platform === 'gtnh') {
    const user = cleanedEnv.JVM_DD_OPTS;
    env.JVM_DD_OPTS = user ? (user.includes(FML_CONFIRM) ? user : `${user} ${FML_CONFIRM}`) : FML_CONFIRM;
  } else if (previous && previous.platform === 'gtnh' && env.JVM_DD_OPTS) {
    // Leaving GTNH: take back only the panel's own token; user pairs survive.
    const stripped = env.JVM_DD_OPTS.split(/[\s,]+/).filter((pair) => pair && pair !== FML_CONFIRM);
    if (stripped.length) env.JVM_DD_OPTS = stripped.join(' ');
    else delete env.JVM_DD_OPTS;
  }
  // The TYPE lives in its own column; keep env's TYPE out of the extras.
  const type = env.TYPE;
  delete env.TYPE;
  // A build pinned for the server's old Minecraft version goes with it.
  const { env: nextEnv, clearedPins } = versionPins.dropStalePins(env, {
    from: server.mc_version,
    to: resolved.mcVersion || server.mc_version,
  });

  db.run(
    `UPDATE servers SET type = ?, env_json = ?, pending_recreate = 1${resolved.mcVersion ? ', mc_version = ?' : ''} WHERE id = ?`,
    ...(resolved.mcVersion
      ? [type, JSON.stringify(nextEnv), resolved.mcVersion, serverId]
      : [type, JSON.stringify(nextEnv), serverId])
  );
  db.run(
    `INSERT INTO server_packs (server_id, platform, project_ref, project_name, pinned_version_id, pinned_version_name, previous_version_id, previous_version_name, max_java_version, channel)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(server_id) DO UPDATE SET
       platform = excluded.platform, project_ref = excluded.project_ref, project_name = excluded.project_name,
       pinned_version_id = excluded.pinned_version_id, pinned_version_name = excluded.pinned_version_name,
       previous_version_id = excluded.previous_version_id, previous_version_name = excluded.previous_version_name,
       max_java_version = excluded.max_java_version, channel = excluded.channel, released_files = NULL,
       installed_at = datetime('now')`,
    serverId,
    resolved.platform,
    resolved.projectRef,
    resolved.projectName,
    resolved.versionId,
    resolved.versionName,
    previous ? previous.pinned_version_id : null,
    previous ? previous.pinned_version_name : null,
    resolved.maxJavaVersion ?? null,
    resolved.channel ?? null
  );
  // What was on offer was newer than the version before this one, not than this one.
  db.run(
    `UPDATE update_checks SET latest_version = NULL, latest_name = NULL, changelog_url = NULL
      WHERE subject_type = 'pack' AND subject_id = ?`,
    serverId
  );
  recordEvent({
    serverId,
    actor,
    type: previous ? 'modpack-updated' : 'modpack-applied',
    summary: previous
      ? `Pack ${resolved.projectName}: ${previous.pinned_version_name} → ${resolved.versionName} (pinned).`
      : `Pack applied: ${resolved.projectName} @ ${resolved.versionName} (pinned).`,
    details: {
      platform: resolved.platform,
      versionId: resolved.versionId,
      previous: previous ? previous.pinned_version_id : null,
      ...(Object.keys(clearedPins).length ? { clearedPins } : {}),
    },
  });
  logger.info('Applied a modpack to a server.', {
    serverId,
    actor,
    pack: resolved.projectName,
    version: resolved.versionName,
    replaced: previous ? previous.pinned_version_name : null,
  });
  return { previous: previous || null };
}

function getPack(serverId) {
  return db.get('SELECT * FROM server_packs WHERE server_id = ?', serverId) || null;
}

/** When the site published the version a server has, or null: it no longer has it. */
async function pinnedDate(pack, resolved) {
  const id = String(pack.pinned_version_id);
  const listed = (resolved.allVersions || []).find((v) => v.id === id);
  if (listed) return listed.date;
  if (pack.platform === 'modrinth') return (await unlessGone(modrinth.getVersion(id)))?.date_published;
  if (pack.platform === 'curseforge')
    return (await unlessGone(curseforge.getFile(Number(resolved.projectId), Number(id))))?.fileDate;
  return null; // GTNH's list is complete
}

/**
 * Whether a version came out after the one the server has. The newest version of a
 * list can be older than that: a site takes versions down, and somebody can run a
 * beta that is ahead of the last release. What can't be told isn't newer.
 * @param {object} pack      the server_packs row
 * @param {object} resolved  the version, from resolvePack()
 */
async function isNewerThanPinned(pack, resolved) {
  const id = String(pack.pinned_version_id);
  if (resolved.versionId === id) return false;
  const since = newerThan(Date.parse((await pinnedDate(pack, resolved)) || ''), pack.installed_at);
  const at = Date.parse(resolved.versionDate || '');
  if (Number.isFinite(at) && at !== since) return at > since;
  // Out at the same time, or without a date: the site's own order, newest first.
  const place = (which) => (resolved.allVersions || []).findIndex((v) => v.id === which);
  return place(resolved.versionId) !== -1 && place(resolved.versionId) < place(id);
}

/** Latest available version for a server's pinned pack (for the update checker). */
async function latestFor(serverId) {
  const pack = getPack(serverId);
  if (!pack) return null;
  if (pack.platform === 'ftb') return null; // FTB API not wired for checks yet
  // Scope "latest" to the server's own MC version - otherwise the checker
  // offers upgrades that silently cross MC versions.
  const server = serversService.getServer(serverId);
  const mcVersion = server && !['LATEST', 'SNAPSHOT'].includes(server.mc_version) ? server.mc_version : undefined;
  const resolved = await resolvePack(pack.platform, pack.project_ref, {
    mcVersion,
    // Track the channel this server was pinned from: a stable GTNH server must
    // never be offered a beta, and a beta server should see beta releases.
    includeBeta: pack.channel === 'beta',
  });
  return {
    current: { id: pack.pinned_version_id, name: pack.pinned_version_name },
    latest: { id: resolved.versionId, name: resolved.versionName },
    updateAvailable: await isNewerThanPinned(pack, resolved),
    projectName: pack.project_name,
    projectRef: pack.project_ref,
    platform: pack.platform,
    // GTNH has a real per-version diff link; for the others the checker falls
    // back to the pack's "all files" page.
    ...(resolved.changelogUrl ? { changelogUrl: resolved.changelogUrl } : {}),
  };
}

/** After any pack install/update completes on disk, restore the overlay. */
async function afterPackOperation(serverId, { actor = 'system' } = {}) {
  return modsService.reapplyOverlay(serverId, { actor });
}

/**
 * The pack a server runs: its server_packs row, or (no row) the pack its env
 * selects, so a server the boot sweep could not pin can still be pinned from
 * the version picker. Same column names as the row; `recorded` tells them apart.
 */
function packIdentity(serverId) {
  const row = getPack(serverId);
  if (row) return { ...row, recorded: true };
  const server = serversService.getServer(serverId);
  if (!server) return null;
  const inferred = require('./packPins').inferPackIdentity(server.type, server.env);
  if (!inferred) return null;
  return {
    platform: inferred.platform,
    project_ref: inferred.ref,
    project_name: null,
    pinned_version_id: inferred.versionId,
    pinned_version_name: inferred.versionId,
    previous_version_id: null,
    previous_version_name: null,
    channel: null,
    recorded: false,
  };
}

/** -1 / 0 / 1 for two Minecraft release versions; null when either isn't one (snapshots, LATEST). */
function compareMcVersions(a, b) {
  const x = a ? parseVersion(a) : null;
  const y = b ? parseVersion(b) : null;
  if (!x || !y) return null;
  for (const k of ['major', 'minor', 'patch']) {
    if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  }
  return 0;
}

/** The Minecraft version the server's active world was last saved by, or null. */
function worldMcVersion(server) {
  try {
    const worlds = require('./worlds');
    const { dataPath } = require('../storage/pathGuard');
    const level = worlds.activeLevelName(server);
    return worlds.readLevelVersion(dataPath('servers', server.id, level, 'level.dat')) || null;
  } catch {
    return null; // unreadable level.dat → unknown
  }
}

/**
 * The Minecraft version a pack version change is judged against: the world's
 * own (it is what can't be loaded by an older game), else the server's pinned
 * release. Null when neither is a concrete release.
 */
function baselineMcVersion(server) {
  const world = worldMcVersion(server);
  if (world && parseVersion(world)) return world;
  return server.mc_version && parseVersion(server.mc_version) ? server.mc_version : null;
}

/**
 * Every listable version of a server's pack for the version picker, each
 * tagged with how its Minecraft version relates to the server's world:
 * 'same', 'newer' (converts the world, needs confirmation) or 'older'
 * (refused: an older game can't load the world). 'unknown' when either side
 * isn't a concrete release.
 */
async function listPackVersions(serverId) {
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  const pack = packIdentity(serverId);
  if (!pack) throw httpError(400, 'This server has no modpack to change.');
  if (pack.platform === 'ftb') throw httpError(400, 'FTB pack versions cannot be listed yet.');

  const resolved = await resolvePack(pack.platform, pack.project_ref, {});
  const baseline = baselineMcVersion(server);
  const relation = (mc) => {
    const c = compareMcVersions(mc, baseline);
    if (c === null) return 'unknown';
    return c === 0 ? 'same' : c > 0 ? 'newer' : 'older';
  };
  const current = pack.pinned_version_id ? String(pack.pinned_version_id) : null;
  const versions = (resolved.allVersions || []).map((v) => ({
    id: String(v.id),
    name: v.name,
    type: v.type,
    date: v.date || null,
    mcVersion: v.mcVersion || null,
    mcRelation: relation(v.mcVersion),
    current: current != null && (String(v.id) === current || v.name === pack.pinned_version_name),
  }));
  return {
    platform: pack.platform,
    projectName: pack.project_name || resolved.projectName,
    current: current ? { id: current, name: pack.pinned_version_name || current } : null,
    recorded: pack.recorded,
    mcVersion: baseline,
    versions,
  };
}

/** Warnings when a pack's MC version conflicts with the server's existing world. */
function worldVersionWarnings(server, resolved) {
  if (!resolved.mcVersion) return [];
  const worldVersion = worldMcVersion(server);
  if (!worldVersion || worldVersion === resolved.mcVersion) return [];
  const downgrade = compareMcVersions(resolved.mcVersion, worldVersion) === -1;
  return [
    downgrade
      ? `This pack runs Minecraft ${resolved.mcVersion} but the existing world was generated on ${worldVersion}. Minecraft cannot load newer worlds on older versions and the server will crash. Reset or swap the world first, or confirm to proceed anyway.`
      : `This pack runs Minecraft ${resolved.mcVersion} but the existing world is from ${worldVersion}. Starting will permanently upgrade the world, so make a backup first.`,
  ];
}

function pickMcVersion(gameVersions = []) {
  return gameVersions.find((v) => /^\d+\.\d+(\.\d+)?$/.test(v)) || null;
}

module.exports = {
  resolvePack,
  applyPack,
  getPack,
  packIdentity,
  listPackVersions,
  compareMcVersions,
  worldMcVersion,
  baselineMcVersion,
  latestFor,
  isNewerThanPinned,
  afterPackOperation,
  packEnv,
  normalizeCurseforgeRef,
};
