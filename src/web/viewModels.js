'use strict';

// Maps DB rows + live Docker data into the shape the views render.

const { getVersionManifest } = require('../services/mojang');
const db = require('../db');
const { describeBackupAge } = require('../utils/backupAge');
const { soonText } = require('../utils/soonText');
const { installedMc, effectiveMc } = require('../services/installedVersion');
const { modPolicyOf } = require('../updates/policies');
const { parseVersion } = require('../services/javaMatrix');
const { actorLabel, eventText } = require('../events/labels');
const { encodeChoice } = require('../utils/choiceList');

/** Why a newer build of a mod was not installed by itself, in words (states: updates/contentUpgrade.js). */
function autoNoteText({ state, version, detail }) {
  switch (state) {
    case 'put-back':
      return `${version} was put back: the server didn't start with it.`;
    case 'put-back-together':
      return `${version} was put back: the server didn't start with ${detail} updates together. They are tried one at a time now, one a day.`;
    case 'needs-mod':
      return `${version} waits for you: it needs ${detail}, which isn't on this server.`;
    case 'put-back-unsure':
      return `${version} was put back, but the server had trouble with the old build too. The panel doesn't try it again by itself.`;
    case 'put-back-unfinished':
      return `${version} was put back: installing it could not be finished. The panel doesn't try it again by itself.`;
    case 'by-hand':
      return `${version} waits for you: its author only allows downloads by hand.`;
    case 'unknown-minecraft':
      return `${version} waits for you: its site doesn't say which Minecraft version it's for.`;
    case 'installed-gone':
      return `${version} waits for you: its site no longer has the build you run, so the panel can't tell what the new one needs.`;
    case 'pack-content':
      return `${version} waits for you: the server also starts with a broken ${detail}, so the panel couldn't tell whether the update worked.`;
    default:
      return null;
  }
}

const WAITING_KINDS = { datapack: 'datapack', resourcepack: 'resource pack' };
// Worth knowing before pressing Update, whatever the policy says now.
const STAYS_NOTED = new Set(['put-back', 'put-back-unsure']);

// These run Bukkit plugins beside their mods. The panel manages only the mods folder of one.
const HYBRID_TYPES = new Set([
  'CRUCIBLE',
  'MAGMA',
  'MAGMA_MAINTAINED',
  'KETTING',
  'MOHIST',
  'YOUER',
  'BANNER',
  'ARCLIGHT',
]);
const ADDON_WORDS = {
  mod: { one: 'mod', many: 'mods', One: 'Mod', Many: 'Mods' },
  plugin: { one: 'plugin', many: 'plugins', One: 'Plugin', Many: 'Plugins' },
};

/** What the Mods tab filters a row by: "Enabled|Update Available". One mod can be several of these at once. */
function modStates(m) {
  const state = m.missing ? 'Missing' : !m.enabled ? 'Disabled' : m.leavingOut ? 'Off After Restart' : 'Enabled';
  return [state, m.updateAvailable && 'Update Available', m.updatePinned && 'Pinned'].filter(Boolean).join('|');
}

/** The Mods tab's rows: what listContent() found, plus what automatic updates say about each. */
function modRows(mods, server) {
  const auto = modPolicyOf(server) === 'auto';
  return mods.map((mod) => {
    // Datapacks and resource packs are never tried, so nothing is stored about them.
    const waits = auto && mod.updateAvailable && WAITING_KINDS[mod.kind];
    const m = waits
      ? { ...mod, autoNote: { state: 'pack-content', version: mod.updateAvailable, detail: waits } }
      : mod;
    const putBack = Boolean(m.autoNote && m.autoNote.state.startsWith('put-back'));
    return {
      ...m,
      states: modStates(m),
      // Waiting only means something while the panel would update by itself.
      autoNoteText:
        m.autoNote && ((auto && !m.updatePinned) || STAYS_NOTED.has(m.autoNote.state))
          ? autoNoteText(m.autoNote)
          : null,
      autoNotePutBack: putBack,
      canPin: auto && m.source === 'overlay' && (m.kind === 'mod' || m.kind === 'plugin'),
    };
  });
}

/**
 * UX rule (user-mandated): LATEST/SNAPSHOT are never shown bare - always
 * resolve to "LATEST (26.2)" style using the cached Mojang manifest. The one
 * deliberate exception is the plugin family (#53): Paper & forks ship per-MC
 * builds that lag Mojang, so a LATEST pin there resolves to the newest
 * Minecraft version the loader actually ships ("LATEST (26.2)" today), and
 * SNAPSHOT is shown bare (Paper builds releases only - there is no honest
 * snapshot number to resolve to). Do not "simplify" this back - a plugin
 * server must never display a Mojang version its loader cannot build.
 *
 * All of that is a forecast, for a server that has not started yet. Once it has,
 * the version it installed is the one to show (#132): "LATEST (26.2 installed)".
 */
async function displayVersion(server) {
  const mcVersion = server.mc_version;
  if (mcVersion !== 'LATEST' && mcVersion !== 'SNAPSHOT') return mcVersion;
  const installed = server.id ? installedMc(server) : null;
  if (installed) return `${mcVersion} (${installed} installed)`;
  try {
    const manifest = await getVersionManifest();
    const pluginFamily = require('../services/mods').loaderOf(server) === 'paper';
    if (pluginFamily) {
      if (mcVersion === 'LATEST') {
        const mc = await newestFor(server.type, server.env.PAPER_CHANNEL || 'default');
        return mc ? `LATEST (${mc})` : `LATEST (${manifest.latest.release})`;
      }
      return 'SNAPSHOT';
    }
    const resolved = mcVersion === 'LATEST' ? manifest.latest.release : manifest.latest.snapshot;
    return `${mcVersion} (${resolved})`;
  } catch {
    return mcVersion;
  }
}

/** The version players need: the number itself on a server that has one installed. */
async function versionForPlayers(server) {
  return (server.id && effectiveMc(server)) || displayVersion(server);
}

// A page never waits long for a registry: after this it shows Mojang's newest,
// and the lookup it started fills in the right number for the next render.
const REGISTRY_WAIT_MS = 2500;

/** The newest Minecraft version a server type has a build for, or null. */
async function newestFor(type, channel = 'default') {
  let timer;
  const lookup = require('../services/loaderVersions').newestMcSupportedByServerType(type, { channel });
  const giveUp = new Promise((resolve) => (timer = setTimeout(resolve, REGISTRY_WAIT_MS, null)));
  try {
    return await Promise.race([lookup.catch(() => null), giveUp]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lean per-server view models for the layout chrome that renders on EVERY
 * authenticated page: the sidebar server list, the server-picker <select>s on
 * Backups / Activity / Worlds, and the Storage quota table. Those templates read
 * id / name / icon / accent / status / disk / flavor, so this deliberately skips
 * the full serverVM() fan-out (per-server pack lookup, update-check lookup,
 * crash-count, loader detection, version-manifest resolve) that used to run once
 * per server on every page load. `flavor` is a pure map off `type` - free - so
 * it stays; the pack/update lookups do not (see packServerVMs() for the
 * Modpacks page, which does need them).
 */
function sidebarServerVMs() {
  const rows = db.all(
    'SELECT id, display_name, icon, accent, status, type, disk_quota_bytes FROM servers WHERE deleted_at IS NULL ORDER BY created_at'
  );
  // Fetch only the exact per-server size rows (servers/<id>). A bare
  // `LIKE 'servers/%'` sweep would also return every depth-≤3 nested path the
  // indexer caches (servers/<id>/worlds, /backups, …), which the sidebar never
  // reads - unnecessary rows across the whole fleet on every page load.
  const ids = rows.map((s) => s.id);
  const sizes = new Map();
  if (ids.length) {
    for (const r of db.all(
      'SELECT rel_path, size_bytes FROM storage_index WHERE rel_path IN (SELECT value FROM json_each(?))',
      JSON.stringify(ids.map((id) => `servers/${id}`))
    ))
      sizes.set(r.rel_path, r.size_bytes);
  }
  return rows.map((s) => ({
    id: s.id,
    name: s.display_name,
    icon: s.icon,
    accent: s.accent,
    status: s.status,
    flavor: flavorLabel(s.type),
    disk: { used: sizes.get(`servers/${s.id}`) || 0, quota: s.disk_quota_bytes },
  }));
}

/**
 * Pack-backed servers for the Modpacks page. Unlike sidebarServerVMs() this is
 * NOT on the every-page hot path (one route), so it can afford the per-server
 * pack + update-check lookups. Shape matches what views/modpacks.hbs reads:
 * id / name / icon / accent / pack / updateAvailable.
 */
function packServerVMs() {
  const rows = db.all(
    `SELECT s.id, s.display_name, s.icon, s.accent
       FROM servers s
       JOIN server_packs p ON p.server_id = s.id
      WHERE s.deleted_at IS NULL
      ORDER BY s.created_at`
  );
  return rows.map((s) => {
    const { pack, updateAvailable } = packInfo(s.id);
    return {
      id: s.id,
      name: s.display_name,
      icon: s.icon,
      accent: s.accent,
      pack,
      updateAvailable,
    };
  });
}

/** When a schedule makes a server's next backup, in words, or null without one. */
function nextBackupText(at) {
  return at ? soonText(at, require('../services/settings').clientLocalization()) : null;
}

/** Newest backup per server, and when a schedule last found nothing new to back up. */
function lastBackups(ids) {
  const list = JSON.stringify(ids);
  const out = new Map(
    db
      .all(
        `SELECT server_id, MAX(created_at) AS at FROM backups
          WHERE server_id IN (SELECT value FROM json_each(?)) GROUP BY server_id`,
        list
      )
      .map((r) => [r.server_id, { at: r.at, unchangedAt: null }])
  );
  for (const r of db.all(
    `SELECT server_id, MAX(created_at) AS at FROM events
      WHERE type = 'backup-skipped' AND server_id IN (SELECT value FROM json_each(?)) GROUP BY server_id`,
    list
  )) {
    if (out.has(r.server_id)) out.get(r.server_id).unchangedAt = r.at;
  }
  return out;
}

async function serverVM(s, { withLive = true, ctx = null } = {}) {
  // ctx (optional) carries pre-fetched per-server DB reads batched across the
  // whole list (see serverVMs) so a dashboard with N servers issues ~O(N)
  // queries instead of ~6N. When absent, fall back to per-call lookups.
  const diskUsedFor = ctx ? ctx.disk : diskUsed;
  const crashesFor = ctx
    ? ctx.crashes
    : (id) => db.get('SELECT COUNT(*) AS n FROM crash_reports WHERE server_id = ? AND viewed = 0', id)?.n || 0;
  // One call reads the pack row + its update check together (two queries per
  // server, not four) when no ctx batching is available.
  let pack, updateAvailable;
  if (ctx) {
    pack = ctx.packVM(s.id);
    updateAvailable = ctx.update(s.id);
  } else {
    ({ pack, updateAvailable } = packInfo(s.id));
  }
  const backup = ctx ? ctx.lastBackup(s.id) : lastBackups([s.id]).get(s.id);
  const nextBackupAt = ctx ? ctx.nextBackup(s.id) : require('../services/scheduler').nextBackups([s.id]).get(s.id);
  const vm = {
    id: s.id,
    name: s.display_name,
    description: s.description,
    icon: s.icon,
    accent: s.accent,
    tags: s.tags,
    type: s.type,
    flavor: flavorLabel(s.type),
    // What the Mods tab calls its files here: a Paper server has plugins.
    addon: ADDON_WORDS[require('../services/mods').contentKindOf(s)],
    pluginsToo: HYBRID_TYPES.has(s.type),
    loader: require('../services/mods').loaderOf(s), // resolved loader (detects the pack's for modpacks)
    mcVersion: await displayVersion(s),
    // The number alone, for a page that asks a mod site or a player to match it.
    mcForPlayers: await versionForPlayers(s),
    javaTag: s.java_tag || 'auto',
    status: s.status,
    wake: require('../services/wake').describe(s),
    ports: {
      game: s.port_game,
      rcon: s.port_rcon,
      bedrock: s.port_bedrock,
    },
    resources: {
      heapMb: s.heap_mb,
      // The starting heap (INIT_MEMORY) in MB, or null when Java gets the whole heap up front.
      initHeapMb: require('../services/jvm').parseMemMb(s.env && s.env.INIT_MEMORY),
      containerMemoryMb: s.container_memory_mb,
      cpus: s.cpus,
      quotaStrict: Boolean(s.quota_strict),
    },
    // What the memory meter is going to show and why (#25): a heap given to
    // Java up front reads as fully used from the first minute, so the meters
    // say so and where the heap sits relative to the container limit.
    memory: memoryVM(s),
    stats: { cpuPct: 0, memUsedMb: 0, uptime: null, perf: null, perfSupported: true },
    players: { online: 0, max: Number(s.env.MAX_PLAYERS) || 20, names: [] },
    disk: { used: diskUsedFor(s.id), quota: s.disk_quota_bytes },
    pack,
    updateAvailable,
    crashesUnread: crashesFor(s.id),
    backup: describeBackupAge(backup?.at, { createdAt: s.created_at, unchangedAt: backup?.unchangedAt }),
    nextBackup: nextBackupText(nextBackupAt),
    autoStart: Boolean(s.auto_start),
    autoRestart: Boolean(s.auto_restart),
    updatePolicy: s.update_policy,
    modUpdatePolicy: modPolicyOf(s),
    modUpdatePolicyChosen: Boolean(s.mod_update_policy),
    // Automatic mod updates need a Minecraft version that stays put.
    followsNewestMinecraft: !parseVersion(s.mc_version),
    // True only for a server the boot sweep could not repair (no recorded or
    // installed version to pin to) - the settings page warns and asks for a
    // manual version pick (#22).
    packUnpinned: require('../services/packPins').unpinnedPackSelectors(s.type, s.env).length > 0,
    // The version picker can list this pack's versions (CurseForge, Modrinth,
    // GTNH - not FTB), so the warning above can offer a Pick a Version button.
    packPickable: require('../services/packPins').inferPackIdentity(s.type, s.env) != null,
    pendingRecreate: Boolean(s.pending_recreate),
    lastStarted: s.last_started_at || '-',
    created: s.created_at,
    consoleLabel: s.console_label || '',
  };

  if (
    withLive &&
    (s.status === 'running' || s.status === 'starting' || s.status === 'unhealthy' || s.status === 'stalled')
  ) {
    // Never block a page render on Docker: everything comes from the in-memory
    // live cache (fed by streaming stats + periodic rcon list).
    const liveCache = require('../services/liveCache');
    const live = liveCache.get(s.id);
    if (live.stats) {
      vm.stats.cpuPct = live.stats.cpuPct;
      vm.stats.memUsedMb = Math.round((live.stats.memUsedBytes || 0) / 1024 / 1024);
    }
    if (live.startedAt) {
      vm.stats.uptime = formatUptime(Date.now() - Date.parse(live.startedAt));
      vm.stats.startedAt = live.startedAt;
    }
    vm.stats.perf = live.perf || null;
    vm.stats.perfSupported = live.perfSupported !== false;
    if (live.players) vm.players = { ...vm.players, ...live.players };
    // Boot-phase detail ("Downloading mods…", "Generating world") or the
    // latched "Player count unavailable" state - one shared derivation with
    // the live-poll route, so the SSR chip and the hydrated one can't drift.
    const detail = liveCache.statusDetail(live);
    if (detail) vm.statusDetail = detail;
  }
  return vm;
}

// Pre-fetch every server's disk size, pack, update-check and crash-unread count
// in a handful of batched queries and return them as lookup maps (keyed by
// server id) for serverVM()'s ctx. Collapses the ~6N per-call SELECTs behind a
// dashboard render into 4 queries (the N+1 round-trip collapse).
function buildServerContext(rows) {
  const ids = JSON.stringify(rows.map((s) => s.id));

  // packs (server_id -> pack row) + their update checks.
  const packs = new Map();
  const checks = new Map();
  for (const p of db.all('SELECT * FROM server_packs WHERE server_id IN (SELECT value FROM json_each(?))', ids))
    packs.set(p.server_id, p);
  if (packs.size) {
    for (const c of db.all(
      "SELECT * FROM update_checks WHERE subject_type = 'pack' AND subject_id IN (SELECT value FROM json_each(?))",
      JSON.stringify([...packs.keys()])
    ))
      checks.set(c.subject_id, c);
  }

  // storage sizes.
  const disk = new Map();
  for (const r of db.all(
    'SELECT rel_path, size_bytes FROM storage_index WHERE rel_path IN (SELECT value FROM json_each(?))',
    JSON.stringify(rows.map((s) => `servers/${s.id}`))
  ))
    disk.set(r.rel_path.slice('servers/'.length), r.size_bytes);

  const newestBackups = lastBackups(rows.map((s) => s.id));
  const nextBackups = require('../services/scheduler').nextBackups(rows.map((s) => s.id));

  // crash-unread counts.
  const crashes = new Map();
  for (const r of db.all(
    `SELECT server_id, COUNT(*) AS n FROM crash_reports
      WHERE server_id IN (SELECT value FROM json_each(?)) AND viewed = 0 GROUP BY server_id`,
    ids
  ))
    crashes.set(r.server_id, r.n);

  return {
    disk: (id) => disk.get(id) || 0,
    packVM: (id) => packFromRow(packs.get(id) || null, checks.get(id) || null),
    update: (id) => {
      const p = packs.get(id);
      if (!p) return false;
      const c = checks.get(id);
      return Boolean(c && c.latest_version && c.latest_version !== p.pinned_version_id);
    },
    crashes: (id) => crashes.get(id) || 0,
    lastBackup: (id) => newestBackups.get(id),
    nextBackup: (id) => nextBackups.get(id),
  };
}

// Build every server VM on a shared batched ctx (see buildServerContext). Kept
// as a convenience for callers that don't need per-VM rejection isolation.
async function serverVMs(rows, opts = {}) {
  const ctx = buildServerContext(rows);
  return Promise.all(rows.map((s) => serverVM(s, { ...opts, ctx })));
}

// Build the pack summary from already-loaded rows (batch path).
function packFromRow(pack, check) {
  if (!pack) return null;
  return {
    platform: { curseforge: 'CurseForge', modrinth: 'Modrinth', ftb: 'FTB' }[pack.platform] || pack.platform,
    name: pack.project_name,
    version: pack.pinned_version_name,
    versionId: pack.pinned_version_id,
    latest: check && check.latest_name ? check.latest_name : pack.pinned_version_name,
    latestVersionId: check && check.latest_version ? check.latest_version : null,
  };
}

/** Heap-vs-limit facts for the memory meters. */
function memoryVM(s) {
  const plan = require('../services/jvm').heapPlan(s.env, s.heap_mb);
  const { MIN_ROOM_MB } = require('../utils/memoryRoom');
  const limit = Number(s.container_memory_mb) || 0;
  return {
    heapMb: plan.heapMb,
    initMb: plan.initMb,
    growsOnDemand: plan.growsOnDemand,
    note: plan.note,
    minRoomMb: MIN_ROOM_MB,
    // Where the heap sits on a meter whose full width is the container limit.
    heapPct: limit && plan.heapMb ? Math.min(100, Math.round((plan.heapMb / limit) * 100)) : 0,
  };
}

/** One server_packs read + one update_checks read, serving both the pack card
 *  and its update flag (the per-server path used to issue two calls of two
 *  queries each). Returns { pack, updateAvailable }. */
function packInfo(serverId) {
  const pack = db.get('SELECT * FROM server_packs WHERE server_id = ?', serverId);
  if (!pack) return { pack: null, updateAvailable: false };
  const check = db.get(
    "SELECT latest_version, latest_name FROM update_checks WHERE subject_type = 'pack' AND subject_id = ?",
    serverId
  );
  return {
    pack: {
      platform: { curseforge: 'CurseForge', modrinth: 'Modrinth', ftb: 'FTB' }[pack.platform] || pack.platform,
      name: pack.project_name,
      version: pack.pinned_version_name,
      versionId: pack.pinned_version_id,
      latest: check && check.latest_name ? check.latest_name : pack.pinned_version_name,
      // The real platform id behind `latest` (a display NAME - differs from the id
      // for CurseForge/Modrinth). Modpacks-page "Upgrade" posts this so the request
      // names the exact version the card showed, rather than trusting the server to
      // re-derive "latest" itself. Same pattern as updates.hbs's data-version-id.
      latestVersionId: check && check.latest_version ? check.latest_version : null,
    },
    updateAvailable: Boolean(check && check.latest_version && check.latest_version !== pack.pinned_version_id),
  };
}

function diskUsed(serverId) {
  const row = db.get('SELECT size_bytes FROM storage_index WHERE rel_path = ?', `servers/${serverId}`);
  return row ? row.size_bytes : 0;
}

function flavorLabel(type) {
  const map = {
    VANILLA: 'Vanilla',
    PAPER: 'Paper',
    PURPUR: 'Purpur',
    PUFFERFISH: 'Pufferfish',
    FOLIA: 'Folia',
    LEAF: 'Leaf',
    SPIGOT: 'Spigot',
    BUKKIT: 'Bukkit',
    FABRIC: 'Fabric',
    FORGE: 'Forge',
    NEOFORGE: 'NeoForge',
    QUILT: 'Quilt',
    CLEANROOM: 'Cleanroom',
    AUTO_CURSEFORGE: 'CurseForge pack',
    MODRINTH: 'Modrinth pack',
    FTBA: 'FTB pack',
    CUSTOM: 'Custom jar',
  };
  return map[type] || type;
}

function formatUptime(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '-';
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h ${mins % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function safeJsonParse(json) {
  try {
    return JSON.parse(json || '{}');
  } catch {
    return {};
  }
}

function eventVM(e) {
  const server = e.server_id ? db.get('SELECT display_name, deleted_at FROM servers WHERE id = ?', e.server_id) : null;
  return eventVMWithServer(e, server);
}

// Batched eventVM: fetch the server display_name/deleted_at for every event's
// server_id in one query instead of N per-event SELECTs (the N+1 in the
// dashboard activity feed).
function eventsVM(events) {
  const ids = [...new Set(events.map((e) => e.server_id).filter((id) => id != null))];
  const byId = new Map();
  if (ids.length) {
    for (const r of db.all(
      'SELECT id, display_name, deleted_at FROM servers WHERE id IN (SELECT value FROM json_each(?))',
      JSON.stringify(ids)
    ))
      byId.set(r.id, r);
  }
  return events.map((e) => eventVMWithServer(e, e.server_id != null ? byId.get(e.server_id) : null));
}

function eventVMWithServer(e, server) {
  return {
    id: e.id,
    // Deleted servers keep their name in history but must not be linked (404).
    serverId: server && !server.deleted_at ? e.server_id : null,
    server: server ? server.display_name + (server.deleted_at ? ' (deleted)' : '') : 'Panel',
    type: e.type,
    actor: e.actor, // as stored: filters, search and exports go by it
    who: actorLabel(e.actor),
    whoChoice: encodeChoice(actorLabel(e.actor)),
    ts: e.created_at,
    summary: e.summary,
    text: eventText(e.type, e.summary),
    hasLog: Boolean(e.log_excerpt_path),
    diff: e.details && e.details.diff ? e.details.diff : null,
  };
}

function crashVM(c) {
  // "Crash report" is what the parser stores when it found nothing to go by.
  const cause = c.summary && c.summary !== 'Crash report' ? c.summary : c.exception || null;
  return {
    id: c.id,
    file: c.filename,
    ts: c.file_mtime,
    size: c.size_bytes,
    cause,
    // For a narrow column: "java.lang.OutOfMemoryError: …" without its package.
    causeShort: cause && cause.replace(/^(?:[a-z_][\w$]*\.)+(?=[A-Z])/, ''),
    fileGone: Boolean(c.fileGone),
    suspected: (() => {
      try {
        return JSON.parse(c.suspected_json || '[]');
      } catch {
        return [];
      }
    })(),
    viewed: Boolean(c.viewed),
    mclogsUrl: c.mclogs_url || null,
  };
}

/** "minecraft:snowy_plains" and "#minecraft:village" as people say them: "snowy plains", "village". */
const plainId = (id) =>
  String(id || '')
    .replace(/^#/, '')
    .split(':')
    .pop()
    .split('/')
    .pop()
    .replace(/_/g, ' ');

/** A cooldown in the biggest unit it fills: "30 seconds", "2 minutes", "day". */
function cooldownWords(seconds) {
  if (!(seconds > 0)) return '';
  const [size, unit] = [
    [86400, 'day'],
    [3600, 'hour'],
    [60, 'minute'],
    [1, 'second'],
  ].find(([n]) => seconds % Number(n) === 0);
  const n = seconds / Number(size);
  return n === 1 ? unit : `${n} ${unit}s`;
}

const CHAT_ACTIONS = {
  rtp: 'Random Teleport',
  structure: 'Teleport to a Structure',
  biome: 'Teleport to a Biome',
  console: 'Console Commands',
};

/** What a custom chat command does, in words for its row on the Commands tab. */
function chatCommandWords({ action, params, cooldown_sec: cooldown }) {
  const p = params || {};
  const lines = Array.isArray(p.commands) ? p.commands : [];
  const detail = {
    rtp: `${p.minDistance ?? 500} to ${p.maxDistance ?? 5000} blocks from ${p.center === 'origin' ? 'the world center' : 'the player'}`,
    structure: `${plainId(p.structure)}, ${p.random === false ? 'the nearest one' : 'a random one'}`,
    biome: plainId(p.biome),
    console: `${lines[0] || ''}${lines.length > 1 ? ` and ${lines.length - 1} more` : ''}`,
  }[action];
  return {
    actionLabel: CHAT_ACTIONS[action] || action,
    actionDetail: detail || '',
    actionIsText: action !== 'console',
    cooldownLabel: cooldownWords(cooldown),
  };
}

module.exports = {
  modRows,
  chatCommandWords,
  serverVM,
  serverVMs,
  buildServerContext,
  sidebarServerVMs,
  packServerVMs,
  flavorLabel,
  displayVersion,
  versionForPlayers,
  newestFor,
  eventVM,
  eventsVM,
  crashVM,
  safeJsonParse,
};
