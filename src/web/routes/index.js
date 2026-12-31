// @ts-nocheck - dynamic Docker/NBT/HTTP-JSON interop; not yet under checkJs (incremental typing).
'use strict';

// Page routes. Every page renders REAL data - servers, events, crashes,
// backups, updates, schedules, storage, activity, and the global file manager.

const asyncHandler = require('../middleware/asyncHandler');
const express = require('express');
const serversService = require('../../services/servers');
const { eventLabel } = require('../../events/labels');
const { readActivityQuery, activityAddress, activityChoices, PANEL } = require('../../events/activityQuery');
const eventsService = require('../../events');
const {
  serverVM,
  buildServerContext,
  sidebarServerVMs,
  packServerVMs,
  eventsVM,
  flavorLabel,
  crashVM,
  safeJsonParse,
  modRows,
  chatCommandWords,
} = require('../viewModels');
const { modPolicyOf, MODS_SHOWN_SQL } = require('../../updates/policies');
const { fetchLogs } = require('../../docker/logs');
const db = require('../../db');
const { requireRole } = require('../middleware/auth');
const { contentKindOf } = require('../../services/mods');
const { statusRank, startedOrder, powerOf } = require('../cardOrder');
const { encodeChoice, choiceList } = require('../../utils/choiceList');
const permissions = require('../../services/permissions');
const healthAlerts = require('../../services/healthAlerts');
const { serverScope } = require('../middleware/serverAccess');
const { PLAYER_NAME_RE, isBedrockName } = require('../../utils/playerName');
const logger = require('../../logger')('pages');
const { serializeError } = require('../../utils/logSanitize');
const backupRetention = require('../../services/backupRetention');
const installedVersion = require('../../services/installedVersion');

// Page renders degrade gracefully when optional/remote data is unavailable
// (Docker down, no network, no API key). Record it at debug so "why is this
// list empty" is answerable without adding noise at the default level.
function pageDegraded(what, err) {
  logger.debug('Rendered a page with degraded data.', {
    what,
    err: err ? serializeError(err, { includeStack: false }) : undefined,
  });
}

const { nameParts } = require('../../utils/nameParts');
const router = express.Router();

const PLAYER_ROWS = 100; // rendered on the players page; the rest goes along as data

const SERVER_TABS = [
  'overview',
  'console',
  'chat',
  'commands',
  'automations',
  'players',
  'inventory',
  'analytics',
  'mods',
  'configs',
  'updates',
  'map',
  'files',
  'worlds',
  'backups',
  'history',
  'crashes',
  'metrics',
  'settings',
  'discord',
  'status-page',
  'invites',
  'chatbot',
];

// Two-level information architecture: the tabs are grouped into a handful of
// domain sections (top nav), each with a sub-nav of related sections. Grouped by
// user intent: Console is everything you say to / automate on the running
// server; Players is only about people; World is world-scoped; Settings holds
// the per-integration pages. All existing routes still work (see the
// /integrations redirect below); only the navigation is reorganized.
const TAB_GROUPS = [
  { key: 'overview', label: 'Overview', icon: 'layout-dashboard', tabs: ['overview'] },
  { key: 'console', label: 'Console', icon: 'terminal', tabs: ['console', 'chat', 'commands', 'automations'] },
  { key: 'players', label: 'Players', icon: 'users', tabs: ['players', 'inventory', 'analytics'] },
  { key: 'mods', label: 'Mods', icon: 'puzzle', tabs: ['mods', 'configs', 'updates'] },
  { key: 'world', label: 'World', icon: 'earth', tabs: ['worlds', 'map', 'files'] },
  { key: 'backups', label: 'Backups', icon: 'archive', tabs: ['backups'] },
  { key: 'monitoring', label: 'Monitoring', icon: 'activity', tabs: ['history', 'crashes', 'metrics'] },
  {
    key: 'settings',
    label: 'Settings',
    icon: 'settings',
    tabs: ['settings', 'discord', 'status-page', 'invites', 'chatbot'],
  },
];
// Tabs that open with World Controls beside them. Everywhere else the list or the
// form gets the width and the rail starts folded, until somebody chooses.
const RAIL_OPEN_TABS = new Set(['overview', 'console', 'chat', 'players', 'worlds']);
const SUB_LABELS = {
  console: 'Console',
  chat: 'Chat',
  commands: 'Commands',
  automations: 'Automations',
  players: 'Roster',
  inventory: 'Inventory',
  analytics: 'Stats',
  worlds: 'Worlds',
  mods: 'Mods',
  configs: 'Configs',
  updates: 'Versions',
  map: 'Map',
  files: 'Files',
  metrics: 'Live',
  history: 'History',
  crashes: 'Crashes',
  settings: 'Configuration',
  discord: 'Discord',
  'status-page': 'Status Page',
  invites: 'Invites',
  chatbot: 'Chatbot',
};
// Sub-nav entries only shown to admins (the API 403s these for other roles).
const ADMIN_ONLY_TABS = new Set(['chatbot']);

// Automation history lines that need a look, on the Automations tab.
const AUTOMATION_TROUBLE = new Set(['automation-failed', 'automation-off', 'automation-paused']);

// The table searches and sorts these in the browser; the page says so when there are more.
const BACKUPS_LISTED = 500;
const BACKUP_ROWS = 100; // rendered; the others go along as data
const BACKUP_REASONS = {
  manual: 'Manual',
  scheduled: 'Scheduled',
  'pre-update': 'Pre-update',
  'pre-restore': 'Safety',
};

/**
 * Tells servers with the same name apart in a list of backups: a deleted one by the day it
 * was deleted, a live one by its port. Nothing for a name only one server has.
 */
function serverHints(rows) {
  const servers = new Map(rows.map((b) => [b.server_id, b]));
  const sameName = new Map();
  for (const b of servers.values()) sameName.set(b.display_name, (sameName.get(b.display_name) || 0) + 1);
  const when = new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: require('../../services/settings').getTimezone(),
  });
  return (b) => {
    if (sameName.get(b.display_name) < 2) return '';
    return b.deleted_at
      ? `deleted ${when.format(new Date(`${b.deleted_at.replace(' ', 'T')}Z`))}`
      : `port ${b.port_game}`;
  };
}

/** One row of views/partials/backups/list.hbs, from a backup with its server's name. */
function backupVM(b, canManage, hint) {
  return {
    id: b.id,
    serverId: b.server_id,
    server: b.display_name,
    deleted: Boolean(b.deleted_at),
    hint: hint || '',
    // What the Server filter lists: one entry per server.
    serverLabel: hint || b.deleted_at ? `${b.display_name} (${hint || 'deleted'})` : b.display_name,
    file: b.filename,
    size: b.size_bytes,
    reason: b.reason,
    // Backups before automatic mod updates have a limit of their own.
    reasonLabel: b.for_mods ? 'Pre-update (Mods)' : BACKUP_REASONS[b.reason] || b.reason,
    note: b.note || '',
    ts: b.created_at,
    canManage: Boolean(canManage),
  };
}

/** The rows a page of backups draws, and the ones its script builds as they are asked for. ?all=1 draws them all. */
function backupRows(list, query) {
  const drawn = query.all === '1' ? list.length : BACKUP_ROWS;
  return {
    backups: list.slice(0, drawn),
    backupsListed: list.length,
    backupsRest: list.slice(drawn).map((b) => ({
      ...Object.fromEntries(Object.entries(b).filter(([, v]) => v)),
      parts: nameParts(b.file), // where a line of its name may end
    })),
  };
}

/** The servers whose worlds this person may change: what a world can be installed on or saved from. */
const worldTargets = (user, servers = []) =>
  servers
    .filter((s) => permissions.can(user, s.id, 'content'))
    .map((s) => ({ id: s.id, name: s.name, flavor: s.flavor, status: s.status }));

/** Build the two-level nav (top groups + contextual sub-nav) for a given active tab. */
// Sub-nav entries that need a per-server capability beyond `view`.
const CAP_TABS = { files: 'files', configs: 'files' };
// Sub-nav entries that only make sense for some servers. Version compatibility
// is answerable for mod loaders only (see services/compat.js appliesTo).
const CONDITIONAL_TABS = { updates: (opts) => opts.modServer !== false };

function buildNav(id, tab, server, { isAdmin = false, perms = null, modServer = true } = {}) {
  const unread = (server && server.crashesUnread) || null;
  const group = TAB_GROUPS.find((g) => g.tabs.includes(tab)) || TAB_GROUPS[0];
  const groups = TAB_GROUPS.map((g) => {
    const badge = g.tabs.includes('crashes') ? unread : null;
    return {
      label: (g.key === 'mods' && server?.addon?.Many) || g.label,
      icon: g.icon,
      // A section with a badge opens on the tab the number is about.
      href: `/servers/${id}/${badge ? 'crashes' : g.tabs[0]}`,
      active: g.key === group.key,
      badge,
    };
  });
  const visibleSubTabs = group.tabs.filter(
    (t) =>
      (isAdmin || !ADMIN_ONLY_TABS.has(t)) &&
      (!perms || !CAP_TABS[t] || perms[CAP_TABS[t]]) &&
      (!CONDITIONAL_TABS[t] || CONDITIONAL_TABS[t]({ modServer }))
  );
  const sub =
    visibleSubTabs.length > 1
      ? visibleSubTabs.map((t) => ({
          label: (t === 'mods' && server?.addon?.Many) || SUB_LABELS[t] || t,
          href: `/servers/${id}/${t}`,
          active: t === tab,
          badge: t === 'crashes' ? unread : null,
        }))
      : null;
  return { groups, sub };
}

// Sidebar data available to every view (lightweight - no live stats, no
// per-server pack/update/crash/loader fan-out; see viewModels.sidebarServerVMs).
router.use(
  asyncHandler(async (req, res, next) => {
    // Only the servers this user may view - the same filter every fleet-wide page applies.
    res.locals.visibleServerIds = permissions.visibleServerIds(req.user);
    res.locals.servers = permissions.filterVisible(req.user, sidebarServerVMs(), res.locals.visibleServerIds);
    // The badge counts only visible servers, with the same aggregate query for
    // everyone; the scope clause is added only for a user with a hidden server.
    const checker = require('../../updates/checker');
    res.locals.updatesCount = checker.countOutdated({
      serverIds: permissions.hidesAnyServer(req.user, res.locals.visibleServerIds) ? res.locals.visibleServerIds : null,
    });
    // Undismissed health alerts (last 24h) for the sidebar badge.
    res.locals.healthCount = healthAlerts.counts(req.user, res.locals.visibleServerIds).total;
    // Timezone + locale for client-side date formatting (window.MSM).
    res.locals.panelLocalization = require('../../services/settings').clientLocalization();
    // Copying a server out of Docker stopped it, and it does not run again yet.
    res.locals.originalWaits = req.user.role === 'admin' ? require('../../services/dockerImport').waiting() : null;
    res.locals.dataNotKept = req.user.role === 'admin' && require('../../storage/dataPersistence').dataIsNotKept();
    next();
  })
);

// Equal ones go by name, so the same choice always gives the same order.
const byName = (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
const DASH_SORTS = {
  status: (a, b) => statusRank(a.status) - statusRank(b.status) || byName(a, b),
  name: byName,
  size: (a, b) => b.disk.used - a.disk.used || byName(a, b),
  started: (a, b) => startedOrder(a.lastStarted) - startedOrder(b.lastStarted) || byName(a, b),
  created: (a, b) => String(b.created).localeCompare(String(a.created)) || byName(a, b),
};

/**
 * Every server with its place in each of the orders above. `status` and
 * `started` change while the page is open: there it is a number that
 * /api/servers/live sends again (cardOrder.js).
 */
function placed(servers) {
  const places = Object.entries(DASH_SORTS).map(([key, by]) => {
    const order = [...servers].sort(by);
    return [key, new Map(order.map((s, i) => [s.id, i]))];
  });
  return servers.map((s) => ({
    ...s,
    at: {
      ...Object.fromEntries(places.map(([key, at]) => [key, at.get(s.id)])),
      status: statusRank(s.status),
      started: startedOrder(s.lastStarted),
    },
  }));
}

// Dashboard "At a glance" panel: everything below is aggregated from the
// server VMs already built above (memory, disk, status counts) plus cheap
// event/SQLite lookups (24h health, update breakdown). No extra Docker calls.
function buildDashboardOverview(servers, { user, visibleIds }) {
  const byStatus = {
    running: 0,
    starting: 0,
    stopped: 0,
    sleeping: 0,
    unhealthy: 0,
    stalled: 0,
    updating: 0,
    crashed: 0,
    'over-quota': 0,
  };
  let memAllottedMb = 0;
  let memUsedMb = 0;
  let cpuPct = 0; // 100 is one core
  let diskUsedBytes = 0;
  let playersOnline = 0;
  let playersMax = 0;
  for (const s of servers) {
    byStatus[s.status] = (byStatus[s.status] || 0) + 1;
    memAllottedMb += s.resources.containerMemoryMb || 0;
    memUsedMb += s.stats.memUsedMb || 0;
    cpuPct += s.stats.cpuPct || 0;
    diskUsedBytes += s.disk.used || 0;
    playersOnline += s.players.online || 0;
    playersMax += s.players.max || 0;
  }

  // Per user: alerts they dismissed, or on servers they can't see, don't count.
  const { total: healthTotal, ...health } = healthAlerts.counts(user, visibleIds);

  let updates = { all: 0, mods: 0, server: 0 };
  try {
    updates = require('../../updates/checker').countOutdatedByKind();
  } catch {
    /* check store unavailable - show zeroes */
  }

  // What needs a look, for the "Servers online" card: running and stopped are normal.
  const trouble = [
    [byStatus.crashed, 'crashed'],
    [byStatus.stalled, 'stalled'],
    [byStatus.unhealthy, 'unhealthy'],
    [byStatus['over-quota'], 'over its disk quota'],
  ]
    .filter(([n]) => n)
    .map(([n, label]) => `${n} ${label}`)
    .join(', ');

  return {
    byStatus,
    trouble,
    mem: { allottedMb: Math.round(memAllottedMb), usedMb: Math.round(memUsedMb) },
    cpu: { cores: (cpuPct / 100).toFixed(1) },
    disk: { usedBytes: diskUsedBytes },
    players: { online: playersOnline, max: playersMax },
    health,
    healthTotal,
    updates,
  };
}

async function renderServerList(req, res, next, { page }) {
  try {
    const rows = permissions.filterVisible(req.user, serversService.listServers(), res.locals.visibleServerIds);
    const ctx = buildServerContext(rows); // one batched DB pass for all servers
    const results = await Promise.allSettled(rows.map((s) => serverVM(s, { ctx })));
    const servers = results
      .map((r, i) => {
        if (r.status === 'fulfilled') return r.value;
        logger.error('Could not load a server for the page.', { serverId: rows[i].id, err: serializeError(r.reason) });
        return {
          id: rows[i].id,
          name: rows[i].display_name,
          description: rows[i].description || '',
          icon: rows[i].icon,
          accent: rows[i].accent,
          type: rows[i].type,
          flavor: '',
          mcVersion: rows[i].mc_version || '',
          status: 'unknown',
          ports: { game: rows[i].port_game, rcon: rows[i].port_rcon, bedrock: rows[i].port_bedrock },
          resources: { heapMb: rows[i].heap_mb, containerMemoryMb: rows[i].container_memory_mb, cpus: rows[i].cpus },
          stats: { cpuPct: 0, memUsedMb: 0, uptime: null, perf: null, perfSupported: true },
          players: { online: 0, max: Number((rows[i].env && rows[i].env.MAX_PLAYERS) || 20), names: [] },
          disk: { used: 0, quota: rows[i].disk_quota_bytes || 0 },
          pack: null,
          updateAvailable: false,
          crashesUnread: 0,
          autoStart: Boolean(rows[i].auto_start),
          autoRestart: Boolean(rows[i].auto_restart),
          updatePolicy: rows[i].update_policy,
          modUpdatePolicy: modPolicyOf(rows[i]),
          pendingRecreate: false,
          lastStarted: rows[i].last_started_at || '-',
          created: rows[i].created_at,
          consoleLabel: rows[i].console_label || '',
          loadError: r.reason ? serializeError(r.reason, { includeStack: false }) : undefined,
        };
      })
      .filter(Boolean);
    const sort = DASH_SORTS[req.query.sort] ? String(req.query.sort) : 'status';
    servers.sort(DASH_SORTS[sort]);
    // The first address on a server's Overview; which host it names is the same for all.
    const { connectAddresses, hostOf, hostPort } = require('../../utils/hostAddresses');
    const [best] = connectAddresses(1, { seenAs: req.hostname });
    const host = best ? hostOf(best.address) : 'localhost';
    const context = {
      title: page === 'servers' ? 'Servers' : 'Dashboard',
      active: page,
      serversOnly: page === 'servers', // hides the stat row + activity feed
      // `at`: the place each order gives a card, so the browser can sort without the page.
      // Not called `servers`: that name is the sidebar's, which keeps its own order.
      cards: placed(servers).map((s) => ({
        ...s,
        address: hostPort(host, s.ports.game),
        power: powerOf(s.status),
        canPower: permissions.can(req.user, s.id, 'power'),
      })),
      sort,
      noServers: servers.length === 0,
      totals: {
        // "online" means answering - a server still booting isn't.
        running: servers.filter((s) => s.status === 'running' || s.status === 'unhealthy').length,
        total: servers.length,
        players: servers.reduce((n, s) => n + s.players.online, 0),
        updates: res.locals.updatesCount,
      },
      activity: [],
    };
    if (page === 'dashboard') {
      const events = eventsService
        .listEvents({ limit: 20, forUser: req.user })
        .filter((e) => !e.type.endsWith('-requested'))
        .slice(0, 6);
      context.activity = eventsVM(events);
      context.overview = buildDashboardOverview(servers, { user: req.user, visibleIds: res.locals.visibleServerIds });
    }
    res.render('dashboard', context);
  } catch (err) {
    next(err);
  }
}

router.get('/', (req, res, next) => renderServerList(req, res, next, { page: 'dashboard' }));
router.get('/servers', (req, res, next) => renderServerList(req, res, next, { page: 'servers' }));

router.get('/servers/import', requireRole('admin'), (req, res) => {
  // The page says it itself, with the buttons to do something about it.
  const { originalWaits } = res.locals;
  res.locals.originalWaits = null;
  res.render('docker-import', { title: 'Bring In a Docker Server', active: 'servers', waiting: originalWaits });
});

router.get('/servers/new', async (req, res) => {
  if (req.user.role === 'viewer') {
    return res.status(403).render('error', {
      title: 'Creating Servers Is for Operators',
      code: 403,
      message: 'Your role (Viewer) is read-only. An operator or an admin can create a server.',
    });
  }
  let versions = [];
  let latestRelease = '';
  let paperLatestRelease = null;
  let purpurLatestRelease = null;
  try {
    const mojang = require('../../services/mojang');
    // Every channel - releases, snapshots, betas and alphas - so the picker can
    // offer the full history; the template groups them by type.
    versions = await mojang.listVersions({ includeAll: true, limit: 5000 });
    latestRelease = (await mojang.getVersionManifest()).latest.release;
    // Flavor-aware wizard defaults (#53): Paper (and Purpur) ship per-MC
    // builds that lag Mojang, so their tiles annotate "the latest version the
    // loader actually supports" - null degrades to Mojang's newest below.
    const { newestFor } = require('../viewModels');
    [paperLatestRelease, purpurLatestRelease] = await Promise.all([newestFor('PAPER'), newestFor('PURPUR')]);
  } catch (err) {
    pageDegraded('wizard-mojang-versions', err); // offline - manual entry still works
  }
  // Whether the "From mods" tab can offer CurseForge search (needs the stored key).
  let curseforgeEnabled = false;
  try {
    curseforgeEnabled = Boolean(require('../../services/apiKeys').getKey('curseforge'));
  } catch (err) {
    pageDegraded('wizard-curseforge-key', err); // no key store yet
  }
  let suggestedPort = 25565;
  try {
    suggestedPort = (await require('../../services/ports').suggestPorts()).game;
  } catch (err) {
    pageDegraded('wizard-suggested-port', err); // daemon down
  }
  const { cards, advancedSections, extraEnv } = require('../../services/wizardDefaults').forWizard();
  res.render('wizard', {
    title: 'Create Server',
    active: 'servers',
    blueprints: require('../../blueprints').listBlueprintsFor(req.user),
    versions,
    latestRelease,
    paperLatestRelease,
    purpurLatestRelease,
    suggestedPort,
    cards,
    // The default version when the list doesn't have it (offline): still offered.
    versionMissing: cards.VERSION !== 'LATEST' && !versions.some((v) => v.id === cards.VERSION),
    advancedSections,
    extraEnv,
    curseforgeEnabled,
    defaults: require('../../services/settings').getDefaults(),
  });
});

// Every server page below inherits the per-server scope: a server the user may
// not view renders the 404 page, and res.locals.perms carries the capability set.
router.use('/servers/:id', serverScope);

// Per-player page: opened by clicking a player in the roster. Shows that player's
// roles/ban/teleport controls and their full inventory (the Players+Inventory merge).
router.get(
  '/servers/:id/players/:name',
  asyncHandler(async (req, res, next) => {
    const row = serversService.getServer(req.params.id);
    if (!row) return next();
    const name = String(req.params.name || '');
    if (!PLAYER_NAME_RE.test(name)) return next();
    const server = await serverVM(row);
    const playersService = require('../../services/players');
    const running = server.status === 'running' || server.status === 'unhealthy';
    let player = {
      name,
      bedrock: isBedrockName(name),
      uuid: null,
      online: false,
      whitelisted: false,
      op: false,
      opLevel: null,
      banned: false,
      banReason: null,
      banDate: null,
      lastSeen: null,
    };
    try {
      const onlineNames = running ? await playersService.listOnlineNames(row.id).catch(() => []) : [];
      const found = playersService
        .listPlayers(row.id, onlineNames)
        .find((p) => (p.name || '').toLowerCase() === name.toLowerCase());
      if (found) player = found;
    } catch (err) {
      pageDegraded('player-page-roster', err); // offline / RCON down - render with the fallback
    }
    res.render('server-player', {
      title: `${player.name} · ${server.name}`,
      active: 'servers',
      server,
      tab: 'players',
      nav: buildNav(row.id, 'players', server, { isAdmin: req.user.role === 'admin', perms: res.locals.perms }),
      perms: res.locals.perms,
      player,
    });
  })
);

// Back-compat: the old single Integrations tab is now four per-integration
// pages under Settings. Land on the first one.
router.get('/servers/:id/integrations', (req, res, next) => {
  if (!res.locals.perms) return next(); // serverScope sets it only for a visible server
  res.redirect(302, `/servers/${req.params.id}/discord`);
});

router.get(
  '/servers/:id{/:tab}',
  asyncHandler(async (req, res, next) => {
    const row = serversService.getServer(req.params.id);
    // serverScope (mounted above) resolved the capability set and already
    // answered 404 for a server the user may not view.
    const perms = res.locals.perms;
    if (!row || !perms) return next();
    const tab = req.params.tab || 'overview';
    if (!SERVER_TABS.includes(tab)) return next();

    if (tab === 'crashes') {
      // Before the badges are counted, so a crash from seconds ago is in both.
      await require('../../crashes')
        .scanServer(row.id)
        .catch((err) => pageDegraded('crash report scan', err));
    }
    const server = await serverVM(row);
    // The admin settings (permissions.ADMIN_SETTINGS), host filesystem paths
    // among them, are added ONLY here, never in serverVM, since
    // that view model is shared with the public /status/:slug page. They are
    // admin-only: host paths and container internals must not leak to viewers.
    if (req.user.role === 'admin') {
      server.notes = row.notes;
      server.containerName = row.containerName;
      server.networkName = row.networkName;
      server.extraPorts = row.extraPorts;
      server.extraBinds = row.extraBinds;
    }
    const context = {
      title: server.name,
      active: 'servers',
      server,
      tab,
      tabs: SERVER_TABS,
      nav: buildNav(row.id, tab, server, {
        isAdmin: req.user.role === 'admin',
        perms,
        modServer: require('../../services/compat').appliesTo(row.id),
      }),
      perms,
      mods: [],
      backups: [],
      worlds: [],
      consoleLines: [],
      events: [],
      quotaGb: Math.round((row.disk_quota_bytes || 0) / 1024 ** 3),
    };

    if (tab === 'overview') {
      const { connectAddresses, hostOf } = require('../../utils/hostAddresses');
      const own = connectAddresses(row.port_game, { seenAs: req.hostname }).map((entry) => entry.address);
      context.addresses = [...own, `localhost:${row.port_game}`];
      // Bedrock asks for the address and the port in two fields.
      context.bedrock = row.port_bedrock && {
        host: hostOf(context.addresses[0]),
        port: row.port_bedrock,
      };
      context.mcLine = await require('../../services/versionChange').overviewVersion(row);
      context.javaFix = perms.settings ? require('../../updates/checker').pendingJavaFix(row.id) : null;
    } else if (tab === 'chat') {
      const live = require('../../services/liveCache').get(row.id);
      context.onlinePlayers = (live && live.players && live.players.names) || [];
      // What was said lately, by players and the panel; chat.js asks for what comes after it.
      context.chatLog = require('../../services/chat').chatLog(row.id, { forUser: req.user });
    } else if (tab === 'mods') {
      context.mods = modRows(
        await require('../../services/mods')
          .listContent(row.id)
          .catch(() => []),
        row
      );
      context.autoNotes = context.mods.filter((m) => m.autoNoteText);
      context.modUpdatesWait = require('../../updates/runningUpdates').waitsForPerson(row.id);
      context.leftOut = require('../../services/mods').leftOutOfPack(row.id);
      // Toggles the "Update all" toolbar button (ignored updates don't count).
      context.hasPackMods = context.mods.some((m) => m.source === 'pack');
      context.hasModUpdates = require('../../services/mods').waitingUpdates(context.mods).length > 0;
      // Same gate as the wizard: CurseForge search/import needs the stored key.
      try {
        context.curseforgeEnabled = Boolean(require('../../services/apiKeys').getKey('curseforge'));
      } catch {
        context.curseforgeEnabled = false;
      }
    } else if (tab === 'updates') {
      // Reached directly on a plugin server: there is nothing to show, so send
      // the person to the tab this one sits beside.
      if (!require('../../services/compat').appliesTo(row.id)) return res.redirect(`/servers/${row.id}/mods`);
      // Version compatibility: the stored report only (scans are manual, and
      // the page fetches one version's mod lists at a time - a 400-mod pack
      // across 30 candidate versions is far too much to render up front).
      const compat = require('../../services/compat');
      const state = compat.getReport(row.id);
      context.compat = state;
      context.fixedMc = installedVersion.FIXED_MC[row.type]
        ? require('../../services/versionChange').lockedReason(row)
        : null;
      context.compatVersions = state.report ? state.report.versions.map(({ ready, missing, ...v }) => v) : [];
      // Both lists are per server rather than per version, and normally short.
      // They are still capped: a pack built entirely from GitHub releases would
      // otherwise put every one of its mods in the page.
      const LIST_CAP = 100;
      const unknown = state.report ? state.report.unknown : [];
      const unchecked = state.report ? state.report.unchecked || [] : [];
      context.compatUnknown = unknown.slice(0, LIST_CAP);
      context.compatUnknownMore = Math.max(0, unknown.length - LIST_CAP);
      context.compatUnknownTotal = unknown.length;
      context.compatUnchecked = unchecked.slice(0, LIST_CAP);
      context.compatUncheckedMore = Math.max(0, unchecked.length - LIST_CAP);
      context.compatUncheckedTotal = unchecked.length;
      context.modCount = compat.modCount(row.id);
      // The loader card: which build runs and who decides it. The build list
      // itself is fetched by the page, so a slow registry never delays it.
      context.loaderPin = require('../../services/loaderPin').loaderVersionInfo(row);
    } else if (tab === 'worlds') {
      const worldsService = require('../../services/worlds');
      context.worlds = await worldsService.listServerWorlds(row.id).catch(() => []);
      context.libraryWorlds = worldsService.libraryWorlds({ visibleServerIds: res.locals.visibleServerIds });
      // Copy-to target list, serialized in one piece by the json helper - the
      // view used to hand-assemble this JSON attribute field by field.
      context.serverOptions = worldTargets(req.user, res.locals.servers);
      // Paper keeps the Nether and the End beside the world, in folders of their own. One folder says nothing new.
      context.worldFolders = context.worlds.some((w) => w.dims?.length > 1);
      // An upload lands in the library, which a read-only account can't change.
      context.canUploadWorld = req.user.role !== 'viewer';
    } else if (tab === 'files') {
      // File browsing exposes raw server files (names/sizes/types/downloads),
      // so only accounts holding the `files` capability get a listing here -
      // the API route sets this same contract explicitly.
      const filesService = require('../../services/files');
      const rel = String(req.query.path || '');
      if (!perms.files) {
        context.files = [];
        context.filePath = rel;
        context.crumbs = rel
          ? rel.split('/').map((seg, i, a) => ({ name: seg, path: a.slice(0, i + 1).join('/') }))
          : [];
        context.parentPath = '';
      } else {
        try {
          const listing = await filesService.list(row.id, rel);
          context.files = listing.entries;
          context.filePath = listing.path;
          context.crumbs = listing.path
            ? listing.path.split('/').map((seg, i, a) => ({ name: seg, path: a.slice(0, i + 1).join('/') }))
            : [];
          context.parentPath = context.crumbs.length > 1 ? context.crumbs[context.crumbs.length - 2].path : '';
        } catch (err) {
          pageDegraded('server-files-tab', err);
          context.files = [];
          context.filePath = '';
          context.crumbs = [];
          context.parentPath = '';
        }
      }
    } else if (tab === 'configs') {
      // Configs share the Files capability, but the UI is organized by mods or plugins
      // rather than exposing a general-purpose directory browser.
      context.configsAccess = Boolean(perms.files);
      context.configsOf = contentKindOf(row);
      if (perms.files) {
        try {
          context.keptFiles = require('../../services/keptFiles').list(row.id);
          const listing = await require('../../services/modConfigs').list(row.id);
          context.configGroups = listing.groups.filter((g) => g.files.length);
          context.modsWithoutConfig = listing.groups.filter((g) => !g.files.length);
          context.unassignedConfigs = listing.unassigned;
          context.configsLong = context.configGroups.length + listing.unassigned.length > 7; // worth a search
          if (listing.truncated) context.configsTruncated = { limit: listing.limit, total: listing.total };
        } catch (err) {
          pageDegraded('server-mod-configs-tab', err);
          context.configGroups = [];
          context.unassignedConfigs = [];
        }
      }
    } else if (tab === 'map') {
      const mapService = require('../../services/map');
      const cfg = mapService.getMapConfig(row.id);
      context.mapEnabled = cfg.enabled;
      context.mapSupported = mapService.supportsMap(row);
      if (cfg.enabled) {
        const publicMap = require('../../integrations/publicMap').getPublicMap(row.id);
        // Something to start from: the status page's address, or the server's name.
        const suggested =
          require('../../integrations/statusPage').getStatusPage(row.id).slug ||
          String(row.display_name)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .slice(0, 40)
            .replace(/^-+|-+$/g, '');
        context.publicMap = { ...publicMap, slug: publicMap.slug || suggested };
      }
    } else if (tab === 'metrics') {
      // Real per-category sizes from the storage index (view contract:
      // [{label, size, pct, color}]; empty → "run a scan" state).
      const indexer = require('../../storage/indexer');

      // --- Health & stability: values already collected elsewhere, never shown
      // on a live view. All best-effort - a Docker hiccup must not 500 the tab.
      const isLive = ['running', 'starting', 'unhealthy', 'stalled'].includes(row.status);
      if (isLive) {
        try {
          context.health = await require('../../docker/containers').inspectStatus(row.id);
        } catch {
          /* leave undefined - the card just omits the Docker-sourced fields */
        }
      }
      // All-time totals plus a recent window, so the card shows whether trouble
      // is current or ancient history. The events table is the persistence here
      // (pruned at 90 days by the daily maintenance job), indexed on created_at.
      // One pass over the server's matching events (idx_events_server_type_id)
      // with conditional sums, instead of seven separate COUNT queries.
      const stab =
        db.get(
          `SELECT
             COALESCE(SUM(type = 'oom'), 0) AS oom,
             COALESCE(SUM(type = 'oom' AND created_at >= datetime('now', '-1 day')), 0) AS oom24h,
             COALESCE(SUM(type = 'auto-restarted'), 0) AS restarts,
             COALESCE(SUM(type = 'auto-restarted' AND created_at >= datetime('now', '-1 day')), 0) AS restarts24h,
             COALESCE(SUM(type = 'crashed'), 0) AS crashes,
             COALESCE(SUM(type = 'crashed' AND created_at >= datetime('now', '-1 day')), 0) AS crashes24h,
             COALESCE(SUM(type = 'crashed' AND created_at >= datetime('now', '-7 days')), 0) AS crashes7d
           FROM events
           WHERE server_id = ? AND type IN ('oom', 'auto-restarted', 'crashed')`,
          row.id
        ) || {};
      context.stability = {
        oomKills: stab.oom || 0,
        oomKills24h: stab.oom24h || 0,
        autoRestarts: stab.restarts || 0,
        autoRestarts24h: stab.restarts24h || 0,
        crashes: stab.crashes || 0,
        crashes24h: stab.crashes24h || 0,
        crashes7d: stab.crashes7d || 0,
      };
      context.lastCrash = db.get(
        'SELECT id, summary, exception, file_mtime FROM crash_reports WHERE server_id = ? ORDER BY file_mtime DESC LIMIT 1',
        row.id
      );
      // Crash reports have their own tab: a crash loop would fill this list with them.
      context.recentEvents = eventsVM(
        eventsService.listEvents({ serverId: row.id, exceptType: 'crash-report', limit: 8, forUser: req.user })
      );

      // --- Per-world / per-dimension sizes + host disk free.
      try {
        // Sizes from the storage index (matches the breakdown bar below) - not
        // a live recursive stat walk of every region file on every render.
        context.worldSizes = await require('../../services/worlds').listServerWorlds(row.id, { sizesFromIndex: true });
      } catch {
        context.worldSizes = [];
      }
      try {
        context.diskFree = (await indexer.diskFree()).free;
      } catch {
        /* statfs failed - card omits the "free on disk" line */
      }

      const total = indexer.sizeOf(`servers/${row.id}`);
      if (total > 0) {
        const cats = [
          { label: 'World(s)', rel: 'world', color: 'bg-grass-500' },
          { label: 'Mods', rel: 'mods', color: 'bg-diamond-400' },
          { label: 'Plugins', rel: 'plugins', color: 'bg-diamond-400' },
          { label: 'Logs', rel: 'logs', color: 'bg-gold-400' },
          { label: 'Config', rel: 'config', color: 'bg-stone-500' },
        ];
        const rows = [];
        let accounted = 0;
        for (const c of cats) {
          const size = indexer.sizeOf(`servers/${row.id}/${c.rel}`);
          if (size > 0) {
            rows.push({ label: c.label, size, pct: Math.round((size / total) * 100), color: c.color });
            accounted += size;
          }
        }
        const other = total - accounted;
        if (other > 0)
          rows.push({
            label: 'Config & other',
            size: other,
            pct: Math.max(1, Math.round((other / total) * 100)),
            color: 'bg-stone-500',
          });
        context.breakdown = rows;
      }
    } else if (tab === 'settings') {
      context.openToWake = require('../../services/wake').isOpenToAnybody(row);
      // MOTD editing: expose the env for a client-side merge-and-PATCH; the
      // stored §-codes become &-codes for friendly editing.
      // The raw env goes only to accounts that can write it back (the client
      // merges-and-PATCHes against the API, which needs the `settings`
      // capability, and env_json can carry secrets like RCON_PASSWORD) - same
      // privilege split as the admin-only Docker fields above.
      if (perms.settings) {
        context.settingsEnv = JSON.stringify(row.env);
      }
      context.motd = String(row.env.MOTD || '').replace(/§([0-9a-fk-orA-FK-OR])/g, '&$1');
      // The Game Port card's RCON hint, and its warning that a hand-set RCON
      // port (API create only) goes back to game + offset on a move.
      context.rconOffset = require('../../config').ports.rconOffset;
      context.portRconCustom = row.port_rcon !== row.port_game + context.rconOffset;
      // Extra ports are an admin's to add, so only they get the offers.
      if (req.user.role === 'admin') {
        context.modPorts = await require('../../services/modPorts')
          .neededPorts(row)
          .catch((err) => (pageDegraded('settings-mod-ports', err), []));
      }

      // Every catalog field configurable at creation, minus what's covered
      // elsewhere on this tab: identity/flavor/resources (their own cards
      // above - flavor/version changes go through the Updates page, which
      // handles the migration safely), players (live via whitelist/ops
      // files on the Players tab, no restart needed), and gameplay's
      // DIFFICULTY/PVP (live via World Controls) + MOTD (the field above) -
      // exposing those here too would just drift out of sync with the
      // RCON-set values. Same catalog + same field-level filter the wizard
      // itself uses, so nothing new is exposed beyond what's already safe there.
      const catalog = require('../../config/field-catalog');
      const EXCLUDED_SECTIONS = new Set(['identity', 'flavor', 'resources', 'players']);
      // Scoped to 'gameplay' specifically (not a global key blocklist) - a
      // future field in another section coincidentally named e.g. MOTD must
      // never be silently swallowed by this exclusion. The excluded keys are
      // shared with field-catalog and contractually property-backed (`prop`),
      // so their direct edits are always unlockable (- enforced by test).
      const EXCLUDED_GAMEPLAY_KEYS = catalog.SETTINGS_EXCLUDED_ENV_KEYS;
      // Their values are only sent to those who may change them, so nobody else gets the empty fields.
      // Exporting and cloning are for operators and admins who may read the server's files.
      context.canCopy = perms.files && req.user.role !== 'viewer';
      context.advancedSections = !perms.settings
        ? []
        : catalog.SECTIONS.filter((s) => !EXCLUDED_SECTIONS.has(s.id))
            .map((s) => ({
              ...s,
              fields: catalog
                .forSection(s.id, 'advanced')
                .filter((f) => f.scope === 'env' && !(s.id === 'gameplay' && EXCLUDED_GAMEPLAY_KEYS.has(f.key))),
            }))
            .filter((s) => s.fields.length);
    } else if (tab === 'discord' || tab === 'status-page' || tab === 'invites' || tab === 'chatbot') {
      // Each integration is its own page now; hydrate only the slice it needs.
      // integrations.hbs switches on `sub` and renders exactly one card.
      context.integrationsSub = tab;
      context.integrations = {};
      if (tab === 'discord') {
        context.integrations.discord = require('../../integrations/discord').getConfig(row.id, {
          canEdit: perms.settings,
        });
        if (req.user.role === 'admin') {
          // Who may start and stop servers from Discord is an admin's choice.
          const discordBot = require('../../integrations/discordBot');
          context.integrations.bot = { ...discordBot.getState(), access: discordBot.getAccess(row.id) };
        }
      } else if (tab === 'status-page') {
        context.integrations.statusPage = require('../../integrations/statusPage').getStatusPage(row.id);
      } else if (tab === 'invites') {
        context.integrations.invite = await require('../../integrations/invites')
          .inviteInfo(row.id, { seenAs: req.hostname })
          .catch(() => null);
      } else if (tab === 'chatbot') {
        if (req.user.role !== 'admin') return next();
        // Chatbot endpoint/model/prompt and transcript controls are admin-only.
        context.integrations.wizard = require('../../services/wizard').getConfig(row.id);
      }
    } else if (tab === 'players') {
      const playersService = require('../../services/players');
      let online = [];
      if (server.status === 'running') {
        online = await Promise.resolve(playersService.listOnlineNames(row.id)).catch(() => []);
      }
      try {
        context.players = playersService.listPlayers(row.id, online);
        // The page draws the first rows; its script builds the others as they are asked for.
        context.playersCut = context.players.length > PLAYER_ROWS && req.query.all !== '1';
        context.playersShown = context.playersCut ? context.players.slice(0, PLAYER_ROWS) : context.players;
        context.playersData = context.players.map((p) =>
          Object.fromEntries(Object.entries(p).filter(([, v]) => v !== null && v !== false))
        );
        context.bannedIps = perms.players ? playersService.listBannedIps(row.id) : [];
        context.whitelistEnforced = playersService.getWhitelistEnforced(row.id);
      } catch (err) {
        pageDegraded('server-players-tab', err);
        context.players = [];
        context.playersData = [];
        context.bannedIps = [];
        context.whitelistEnforced = false;
      }
    } else if (tab === 'commands') {
      const chatCommands = require('../../services/chatCommands');
      context.chatPrefix = chatCommands.getPrefix(row.id);
      context.chatCommands = chatCommands.listCommands(row.id).map((c) => ({
        ...c,
        ...chatCommandWords(c),
        lastUsed: c.last_used_at || null,
      }));
      context.chatCommandEvents = eventsService
        .listEvents({ serverId: row.id, type: 'chat-command', limit: 10, forUser: req.user })
        .map((e) => ({ ts: e.created_at, summary: e.summary, failed: e.details && e.details.success === false }));
    } else if (tab === 'automations') {
      const automations = require('../../automations');
      context.automations = automations.listFor(row.id, req.user);
      context.automationForm = automations.formData(req.user, row.id);
      context.automationEvents = eventsService
        .listEvents({
          serverId: row.id,
          typePrefix: 'automation-',
          exceptType: 'automation-config',
          limit: 10,
          forUser: req.user,
        })
        .map((e) => ({ ts: e.created_at, summary: e.summary, failed: AUTOMATION_TROUBLE.has(e.type) }));
    } else if (tab === 'console') {
      const { stripAnsi } = require('../../utils/ansi');
      const raw = await fetchLogs(row.id, { tail: 300 }).catch(() => '');
      context.consoleLines = raw
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const text = stripAnsi(line); // SSR lines are plain; live WS lines get real ANSI rendering
          return { text, level: /\/(ERROR|FATAL)\]/.test(text) ? 'ERROR' : /\/WARN\]/.test(text) ? 'WARN' : 'INFO' };
        });
      context.wsConsole = true;
    } else if (tab === 'history') {
      const LISTED = 500; // the table searches and sorts these in the browser
      const events = eventsService.listEvents({ serverId: row.id, limit: LISTED + 1, forUser: req.user });
      context.eventsCut = events.length > LISTED;
      context.events = eventsVM(events.slice(0, LISTED));
    } else if (tab === 'crashes') {
      const asked = String(req.query.report || '');
      const data = await require('../../crashes').tabData(row.id, {
        reportId: /^cr_[\w-]+$/.test(asked) ? asked : undefined,
      });
      context.crash = {
        ...data,
        focus: data.focus && crashVM(data.focus),
        others: data.others.map(crashVM),
        shown: data.others.length + 1,
        lastHasNoReport: row.status === 'crashed' && healthAlerts.lastCrashHasNoReport(row.id),
        anyFile: [data.focus, ...data.others].some((r) => r && !r.fileGone),
      };
    } else if (tab === 'backups') {
      context.noBackups = [
        server.nextBackup && `The first one is made by itself ${server.nextBackup}.`,
        perms.backups &&
          (server.nextBackup ? 'Use Back Up Now to make one right away.' : 'Use Back Up Now for the first one.'),
        'Backups from schedules and from before an update collect here.',
      ]
        .filter(Boolean)
        .join(' ');
      const list = db
        .all('SELECT * FROM backups WHERE server_id = ? ORDER BY created_at DESC LIMIT ?', row.id, BACKUPS_LISTED)
        .map((b) => backupVM({ ...b, display_name: row.display_name }, perms.backups));
      Object.assign(context, backupRows(list, req.query));
      const sums = db.get(
        'SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes), 0) AS s FROM backups WHERE server_id = ?',
        row.id
      );
      context.totals = { count: sums.n, bytes: sums.s };
      const rc = backupRetention.effective(row.id);
      context.retention = {
        keepScheduled: rc.keepScheduled,
        keepPreUpdate: rc.keepPreUpdate,
        keepManual: rc.keepManual,
        keepPreRestore: rc.keepPreRestore,
        maxAgeDays: rc.maxAgeDays,
        maxTotalGb: rc.maxTotalGb,
        keepBeforeMods: require('../../services/backups').KEEP_BEFORE_MODS,
      };
      // Admins edit it here per field: the keys this server sets, and the
      // panel-wide values its blank fields follow.
      const own = backupRetention.overrideFor(row.id);
      context.retentionOverride = Boolean(own);
      context.retentionOwnAll =
        Boolean(own) && Object.keys(own).length === Object.keys(backupRetention.DEFAULTS).length;
      context.retentionOwn = own || {};
      context.retentionGlobal = backupRetention.globalConfig();
    }

    context.railFolded = !RAIL_OPEN_TABS.has(tab);
    res.render('server-detail', context);
  })
);

router.get('/wizard-transcripts', requireRole('admin'), (req, res) => {
  const wizard = require('../../services/wizard');
  res.render('wizard-transcripts', {
    title: 'Chatbot Transcripts',
    active: 'activity',
    transcripts: wizard.listTranscripts({ limit: 1000 }),
  });
});

router.get('/modpacks', async (req, res) => {
  // Own query, not res.locals.servers: the sidebar VMs are deliberately lean and
  // carry no pack info. NB: never pass this list under the `servers` key - that
  // shadows res.locals.servers and silently filters the sidebar's server list.
  res.render('modpacks', {
    title: 'Modpacks',
    active: 'modpacks',
    packServers: permissions
      .filterVisible(req.user, packServerVMs(), res.locals.visibleServerIds)
      .map((s) => ({ ...s, canUpdate: permissions.can(req.user, s.id, 'content') })), // as the routes of the API ask
  });
});

router.get('/worlds', (req, res) => {
  const targets = worldTargets(req.user, res.locals.servers);
  // By permission, not by role. Without any server yet, the buttons say to create one first.
  const canInstall = targets.length > 0 || (req.user.role !== 'viewer' && !res.locals.servers?.length);
  const canManage = req.user.role !== 'viewer';
  const canDo = [
    canManage && 'upload one',
    canInstall && 'save one from a server',
    canInstall && 'install one on a server',
  ].filter((s) => typeof s === 'string');
  res.render('worlds', {
    title: 'Worlds',
    worldsSub: `Every saved world in one place. You can ${new Intl.ListFormat('en').format([...canDo, 'download any of them'])}.`,
    active: 'worlds',
    worlds: require('../../services/worlds').libraryWorlds({ visibleServerIds: res.locals.visibleServerIds }),
    serverOptions: targets,
    canInstall,
    canManage,
  });
});

router.get('/blueprints', (req, res) => {
  res.render('blueprints', {
    title: 'Blueprints',
    active: 'blueprints',
    blueprints: require('../../blueprints')
      .listBlueprintsFor(req.user)
      .map((bp) => ({
        ...bp,
        pack: bp.pack && bp.pack.replace(' @ ', ' '),
        runs: `${flavorLabel(bp.type)}, ${/^(LATEST)?$/.test(bp.mcVersion || '') ? 'newest version' : bp.mcVersion}`,
        plugins: contentKindOf({ type: bp.type }) === 'plugin',
      })),
  });
});

router.get('/health', (req, res) => {
  const { counts, alerts } = healthAlerts.list(req.user, res.locals.visibleServerIds);
  res.render('health', { title: 'Health', active: 'health', counts, alerts });
});

router.get('/updates', (req, res) => {
  const checker = require('../../updates/checker');
  // Changelog URLs come from remote platform APIs - allow only http(s) so a
  // hostile response can never plant a javascript: link.
  const updates = checker
    .listOutdated()
    .filter((u) => !u.serverId || res.locals.visibleServerIds.has(u.serverId))
    .map((u) => ({
      ...u,
      // As the routes ask it: ignoring and mods are content, the server's own software is a setting.
      canIgnore: permissions.can(req.user, u.serverId, 'content'),
      canUpgrade: permissions.can(req.user, u.serverId, u.versionId || u.contentId ? 'content' : 'settings'),
      changelog: /^https?:\/\//i.test(u.changelog || '') ? u.changelog : null,
    }))
    // The ones that can be updated together. The rest asks its own questions.
    .map((u) => ({ ...u, tick: Boolean(u.contentId && !u.versionId && u.canUpgrade && !u.ignored) }));
  res.render('updates', {
    title: 'Updates',
    active: 'updates',
    updates,
    anyTicks: updates.some((u) => u.tick),
    canCheck: req.user.role !== 'viewer' && permissions.canOnAnyServer(req.user, 'content'),
    lastChecked: checker.lastCheckedAt() || null,
    manualServers: db
      .all(
        `SELECT id, display_name AS name, update_policy, mod_update_policy FROM servers s
          WHERE deleted_at IS NULL AND (update_policy = 'manual' OR NOT (${MODS_SHOWN_SQL}))
          ORDER BY display_name COLLATE NOCASE`
      )
      .filter((s) => res.locals.visibleServerIds.has(s.id))
      .map((s) => ({
        id: s.id,
        name: s.name,
        // Said only when the two policies differ: the other half is on the list.
        only:
          s.update_policy !== 'manual'
            ? 'mods and plugins'
            : modPolicyOf(s) !== 'manual'
              ? 'modpack and server software'
              : null,
      })),
  });
});

router.get('/backups', (req, res) => {
  // Bounded list with a separate totals query: a fleet with months of retention
  // must not put its whole table on every page load.
  const visible = JSON.stringify([...res.locals.visibleServerIds]);
  const totals = db.get(
    `SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes), 0) AS s FROM backups
      WHERE server_id IN (SELECT value FROM json_each(?))`,
    visible
  );
  const rows = db.all(
    `SELECT b.*, s.display_name, s.deleted_at, s.port_game FROM backups b JOIN servers s ON s.id = b.server_id
        WHERE b.server_id IN (SELECT value FROM json_each(?)) ORDER BY b.created_at DESC LIMIT ?`,
    visible,
    BACKUPS_LISTED
  );
  const hint = serverHints(rows);
  const backups = rows.map((b) => backupVM(b, permissions.can(req.user, b.server_id, 'backups'), hint(b)));
  res.render('backups', {
    title: 'Backups',
    active: 'backups',
    ...backupRows(backups, req.query),
    totals: { count: totals.n, bytes: totals.s },
    panelSnapshots: req.user.role === 'admin' ? { items: require('../../storage/panelSnapshots').list() } : null,
    // Where a deleted server's backup could go.
    restoreTargets: db
      .all('SELECT id, display_name AS name FROM servers WHERE deleted_at IS NULL ORDER BY display_name COLLATE NOCASE')
      .filter((s) => require('../../services/permissions').can(req.user, s.id, 'backups')),
  });
});

router.get('/schedules', (req, res) => {
  const scheduler = require('../../services/scheduler');
  const { cronText } = require('../../utils/cronText');
  // Who may change what, as the schedule routes of the API decide it (api.js, requireScheduleAccess).
  const mayChange = (type, serverId) => {
    const meta = scheduler.TASK_TYPES[type];
    if (!meta || meta.adminOnly) return req.user.role === 'admin';
    if (!meta.serverScoped) return req.user.role !== 'viewer';
    return !serverId || permissions.can(req.user, serverId, meta.capability);
  };
  const asleep = new Set((res.locals.servers || []).filter((s) => s.status === 'sleeping').map((s) => s.id));
  const isOwn = (/** @type {{ taskType: string }} */ j) => Boolean(scheduler.TASK_TYPES[j.taskType]?.own);
  const all = scheduler.listSchedules();
  const list = all
    .filter((j) => !j.serverId || res.locals.visibleServerIds.has(j.serverId))
    .map((j) => ({
      ...j,
      repeats: cronText(j.cron),
      canEdit: mayChange(j.taskType, j.serverId),
      // The scheduler leaves a sleeping server alone for these two (scheduler.js, runTask).
      waitsAsleep: j.enabled && asleep.has(j.serverId) && ['restart', 'rcon'].includes(j.taskType),
      // The panel's own tasks are made again at its next start, so the last one of a kind can only be switched off.
      comesBack: isOwn(j) && all.filter((other) => other.taskType === j.taskType).length === 1,
    }));
  res.render('schedules', {
    title: 'Schedules',
    active: 'schedules',
    canEditSome: list.some((j) => j.canEdit && !isOwn(j)),
    canEditOwn: list.some((j) => j.canEdit && isOwn(j)),
    schedules: list.filter((j) => !isOwn(j)),
    ownSchedules: list.filter(isOwn),
    taskTypes: Object.entries(scheduler.TASK_TYPES)
      .filter(([type, t]) =>
        t.serverScoped ? (res.locals.servers || []).some((s) => mayChange(type, s.id)) : mayChange(type)
      )
      .map(([value, t]) => ({
        value,
        label: t.label,
        serverScoped: t.serverScoped,
        own: Boolean(t.own),
      })),
    serverOptions: (res.locals.servers || []).map((s) => ({ id: s.id, name: s.name, asleep: asleep.has(s.id) })),
  });
});

router.get('/schedules/automations', (req, res) => {
  const automations = require('../../automations');
  const list = automations.listAll(req.user);
  res.render('automations', {
    title: 'Automations',
    active: 'schedules',
    automations: list,
    hasActions: list.some((a) => a.canSwitch || a.canEdit),
    noServers: !res.locals.servers?.length && req.user.role !== 'viewer',
    automationForm: automations.formData(req.user),
  });
});

router.get(
  '/storage',
  requireRole('admin'),
  asyncHandler(async (req, res, next) => {
    const indexer = require('../../storage/indexer');
    const { free, total } = await indexer.diskFree().catch(() => ({ free: 0, total: 0 }));
    const catNames = {
      servers: 'Servers',
      backups: 'Backups',
      'library/worlds': 'Worlds library',
      'library/mods': 'Mods and content library',
      'library/modpacks': 'Modpacks library',
      'library/icons': 'Icons library',
      logs: 'Logs and event captures',
      blueprints: 'Blueprints',
      tmp: 'Temporary files',
    };
    const catKeys = Object.keys(catNames);
    const sizes = indexer.sizeOfMany([...catKeys, '', 'library']);
    // The page used ~15 indexer.sizeOf() reads per load (one db.get each); a
    // single batched SELECT serves every number the category table and the
    // breakdown bar show.
    const categories = catKeys
      .map((rel) => ({
        name: catNames[rel],
        path: `${rel}/`,
        link: `/files?path=${encodeURIComponent(rel)}`,
        size: sizes.get(rel) || 0,
      }))
      .filter((c) => c.size > 0 || ['servers', 'backups', 'tmp'].includes(c.path.replace(/\/$/, '')));
    const snapshots = db.all('SELECT total_bytes FROM storage_snapshots ORDER BY id DESC LIMIT 14').reverse();
    const maxSnap = Math.max(1, ...snapshots.map((s) => s.total_bytes));

    const totalUsed = sizes.get('') || 0;
    // Real category bar: servers / backups / library / other, from the index.
    const segs = [
      { label: 'Servers', cls: 'bg-grass-600', size: sizes.get('servers') || 0 },
      { label: 'Backups', cls: 'bg-diamond-500', size: sizes.get('backups') || 0 },
      { label: 'Library', cls: 'bg-gold-400', size: sizes.get('library') || 0 },
    ];
    segs.push({
      label: 'Logs, blueprints, temporary files',
      cls: 'bg-stone-500',
      size: Math.max(0, totalUsed - segs.reduce((n, s) => n + s.size, 0)),
    });
    const breakdown = segs.map((s) => ({
      ...s,
      width: totalUsed ? Math.max(0.5, (s.size / totalUsed) * 100).toFixed(1) : 0,
    }));

    // Cleanup rows carry no numbers: previewing is the click job (storage.js
    // dry-runs the action and the confirm dialog shows what it found). Four
    // filesystem walks used to run on EVERY page load just to fill these.
    const { DEFAULT_DAYS } = require('./storageCleanup');
    const cleanup = [
      { key: 'tmp', action: 'Clear temporary files older than 1 hour', days: null },
      { key: 'orphans', action: 'Remove orphaned library files', days: null },
      { key: 'old-logs', action: `Delete archived logs older than ${DEFAULT_DAYS} days`, days: DEFAULT_DAYS },
      { key: 'old-crashes', action: `Delete crash reports older than ${DEFAULT_DAYS} days`, days: DEFAULT_DAYS },
    ];

    // Fullest first; without a quota there is nothing to fill.
    const share = (s) => (s.disk.quota ? s.disk.used / s.disk.quota : -1);
    const quotas = [...res.locals.servers].sort((a, b) => share(b) - share(a) || byName(a, b));

    res.render('storage', {
      title: 'Storage',
      active: 'storage',
      storage: {
        totalUsed,
        diskFree: free,
        diskTotal: total,
        lastScan: indexer.lastScan() || 'not yet',
        categories,
        breakdown,
        cleanup,
        quotas,
        trend: snapshots.map((s) => ({
          size: s.total_bytes,
          height: Math.max(4, Math.round((s.total_bytes / maxSnap) * 100)),
        })),
      },
    });
  })
);

router.get('/activity', (req, res) => {
  // Addresses from before the filters could hold several values.
  if (req.query.server || req.query.type) {
    const { server: id, type, ...rest } = req.query;
    const named = id && permissions.can(req.user, String(id), 'view') && serversService.getServer(String(id));
    const query = activityAddress(rest, {
      ...(named ? { 'f.server': encodeChoice(named.display_name) } : {}),
      ...(type ? { 'f.type': encodeChoice(eventLabel(String(type))) } : {}),
    });
    return res.redirect(`/activity${query ? `?${query}` : ''}`);
  }
  const choices = activityChoices(req.user);
  const at = readActivityQuery(req.query, { ...choices, timeZone: require('../../services/settings').getTimezone() });
  const where = [...at.where];
  const params = [...at.params];
  eventsService.addUserScope(where, params, req.user);
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const total = db.get(`SELECT COUNT(*) AS n FROM events ${whereSql}`, ...params)?.n || 0;
  const pages = Math.max(1, Math.ceil(total / at.size));
  const page = Math.min(pages, at.page);
  const offset = (page - 1) * at.size;
  const events = eventsVM(
    db
      .all(
        `SELECT * FROM events ${whereSql} ORDER BY ${at.orderBy} LIMIT ? OFFSET ?`,
        ...params,
        ...at.orderParams,
        at.size,
        offset
      )
      .map((r) => ({ ...r, details: permissions.eventDetailsFor(req.user, safeJsonParse(r.details_json)) }))
  );
  const pageHref = (n) => `/activity?${activityAddress(req.query, { page: n })}`;
  const exportQs = activityAddress(req.query, { page: '', size: '', sort: '' });
  const typeNames = [...new Set(choices.types.map(eventLabel))].sort((a, b) => a.localeCompare(b));
  const serverNames = [PANEL, ...new Set(choices.servers.map((s) => s.name))];

  res.render('activity', {
    title: 'Activity',
    active: 'activity',
    events,
    q: at.q,
    filtered: at.filtered,
    typeChoices: choiceList(typeNames),
    serverChoices: choiceList(serverNames),
    typeNames: typeNames.map((name) => ({ name, value: encodeChoice(name) })),
    serverNames: serverNames.map((name) => ({ name, value: encodeChoice(name) })),
    // The export route asks for the same roles.
    canExport: ['admin', 'operator'].includes(req.user.role),
    exportQs: exportQs ? `&${exportQs}` : '',
    total,
    page,
    pages,
    size: at.size,
    from: total ? offset + 1 : 0,
    to: Math.min(offset + at.size, total),
    prevHref: page > 1 ? pageHref(page - 1) : null,
    nextHref: page < pages ? pageHref(page + 1) : null,
  });
});

// Global analytics: the page shell. Data comes from /api/analytics, scoped per user.
router.get('/analytics', (req, res) => {
  const { meta } = require('../../analytics/global').scope(req.user, { deleted: true });
  const pickable = [...meta.values()].map((m) => ({ id: m.id, name: m.name, deleted: m.deleted }));
  res.render('analytics', {
    title: 'Analytics',
    active: 'analytics',
    isAdmin: req.user.role === 'admin',
    pickable,
    hasServers: pickable.length > 0,
  });
});

// Global file manager over ./data (admin only - full panel data access).
router.get(
  '/files',
  require('../middleware/auth').requireRole('admin'),
  asyncHandler(async (req, res, next) => {
    const filesService = require('../../services/files');
    const rel = String(req.query.path || '');
    let listing;
    try {
      listing = await filesService.list(null, rel);
    } catch (err) {
      pageDegraded('global-files-bad-path', err);
      return res.redirect('/files'); // stale/invalid path - back to the root
    }
    const crumbs = listing.path
      ? listing.path.split('/').map((seg, i, a) => {
          const p = a.slice(0, i + 1).join('/');
          return { name: seg, path: p };
        })
      : [];
    res.render('files-global', {
      title: 'File Manager',
      active: 'storage',
      files: listing.entries,
      filePath: listing.path,
      crumbs,
      parentPath: crumbs.length > 1 ? crumbs[crumbs.length - 2].path : '',
    });
  })
);

router.get('/settings/permissions', requireRole('admin'), (req, res) => {
  res.render('permissions', {
    title: 'Permissions',
    active: 'permissions',
    matrix: permissions.listMatrix(),
  });
});

router.get('/settings/new-servers', requireRole('admin'), (req, res) => {
  res.render('new-server-defaults', {
    title: 'Defaults for New Servers',
    active: 'settings',
    ...require('../../services/wizardDefaults').forPage(),
  });
});

router.get(
  '/settings',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const apiKeys = require('../../services/apiKeys');
    const config = require('../../config');
    const settings = require('../../services/settings');
    const publicHost = settings.getPublicHost();
    const allServers = require('../../services/servers').listServers();
    const botAccess = require('../../integrations/discordBot').listAccess();
    res.render('settings', {
      title: 'Settings',
      active: 'settings',
      cfKeyMasked: apiKeys.maskedKey('curseforge'),
      publicHost,
      cookieSecureWarning: Boolean(publicHost) && config.cookieSecure === false,
      users: require('../../services/auth').listUsers(),
      selfUserId: req.user.id,
      panel: {
        host: config.host,
        port: config.port,
        version: req.app.locals.appVersion,
      },
      panelUpdateResult: require('../../services/selfUpdate').lastResult(),
      downloader: await require('../../services/mdm').status(),
      defaults: settings.getDefaults(),
      defaultsBase: config.defaults,
      eventRetentionDays: settings.getEventRetentionDays() ?? 'forever',
      sessionRetentionDays: settings.getSessionRetentionDays() ?? 'forever',
      retention: backupRetention.globalConfig(),
      retentionDefaults: backupRetention.DEFAULTS,
      publicApiEnabled: settings.isPublicApiEnabled(),
      apiTokens: require('../../services/apiTokens')
        .listTokens()
        .map((t) => ({
          ...t,
          canPower: t.permissions.includes('power'),
          // Names, so an admin sees what a key reaches. A deleted server drops out.
          serverNames: allServers.filter((s) => t.scope.serverIds.includes(s.id)).map((s) => s.display_name),
        })),
      discordBot: require('../../integrations/discordBot').getState(),
      // Listed: the servers somebody may use from Discord. The rest wait behind Add Server.
      discordBotAccess: botAccess.filter((s) => s.total),
      discordBotOthers: botAccess.filter((s) => !s.total).map((s) => ({ id: s.id, name: s.name })),
      serverOptions: allServers.map((s) => ({ id: s.id, name: s.display_name })),
    });
  })
);

router.get('/login', (req, res) => {
  res.render('login', { title: 'Sign In', layout: 'bare' });
});

module.exports = router;
