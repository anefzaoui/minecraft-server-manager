// @ts-nocheck - dynamic Docker/NBT/HTTP-JSON interop; not yet under checkJs (incremental typing).
'use strict';

// JSON API consumed by the panel's own frontend.

const asyncHandler = require('../middleware/asyncHandler');
const { makeJsonErrorHandler } = require('../middleware/jsonErrorHandler');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
const { z } = require('zod');
const { boolish } = require('../../utils/boolish');
const servers = require('../../services/servers');
const ports = require('../../services/ports');
const mojang = require('../../services/mojang');
const tasks = require('../../services/tasks');
const db = require('../../db');
const permissions = require('../../services/permissions');
const httpError = require('../../utils/httpError');
const eventsService = require('../../events');
const healthAlerts = require('../../services/healthAlerts');
const { dataPath } = require('../../storage/pathGuard');
const { checkDocker } = require('../../docker/connect');
const { fetchLogs } = require('../../docker/logs');
const { statsOnce } = require('../../docker/stats');
const dockerNetworks = require('../../docker/networks');
const dockerSpec = require('../../services/dockerSpec');
const consoleCommands = require('../../services/consoleCommands');
const { dockerOverridesSchema, requireAdminForOverrides } = require('./dockerOverridesSchema');
const { newServerPortsSchema, newServerPorts } = require('./newServerPorts');
const { statusRank, startedOrder, powerOf } = require('../cardOrder');
const crypto = require('node:crypto');
const { matchesImageType, imageDimensions } = require('../../utils/sniffImage');
const { sanitizeSvg } = require('../../utils/svgSanitize');
const { removeAvatarFiles } = require('../../services/avatarStore');
const logger = require('../../logger')('api');
const { serializeError } = require('../../utils/logSanitize');

const router = express.Router();
// A config of 2 MB, with the escapes that quotes and line breaks get in JSON.
const modConfigJsonParser = express.json({ limit: '5mb' });

// Valid server TYPE values, derived from the field catalog so this stays in sync
// with the wizard. An unknown type would create a container that only fails later
// at start with no useful feedback.
const SERVER_TYPES = require('../../config/field-catalog/general')
  .find((f) => f.key === 'TYPE')
  .options.map((o) => o.value);

/** Load a server row or throw a JSON-friendly 404. */
function requireServer(id) {
  const server = servers.getServer(id);
  if (!server) {
    const err = new Error('Server not found');
    err.status = 404;
    throw err;
  }
  return server;
}

/**
 * Optional 0..max numeric for the cpus / diskQuotaGb inputs. Unlike
 * z.coerce.number(), a cleared/empty field maps to "unset" (use the configured
 * default) instead of a silent 0 - which for a disk quota means "off" and for
 * cpus means "unlimited". An explicit "0" still round-trips.
 */
const optNum0 = (max) =>
  z
    .union([z.string(), z.number(), z.null()])
    .transform((v) => (typeof v === 'string' ? v.trim() : v))
    .transform((v) => (v === '' || v === null ? undefined : Number(v)))
    .refine(
      (v) => v === undefined || (Number.isFinite(v) && v >= 0 && v <= max),
      `Expected a number between 0 and ${max}`
    )
    .optional();

const createSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().max(4000).optional(),
    icon: z.string().max(64).optional(),
    accent: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
    tags: z.array(z.string().trim().min(1).max(24)).max(16).optional(),
    type: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .refine((v) => SERVER_TYPES.includes(v), { message: 'Unknown server type.' }),
    mcVersion: z.string().trim().max(32).optional(),
    javaTag: z.string().max(16).optional(),
    env: z.record(z.string(), z.string()).optional(),
    portRcon: z.coerce.number().int().min(1024).max(65535).optional(),
    ...newServerPortsSchema,
    heapMb: z.coerce.number().int().min(512).max(262144).optional(),
    containerMemoryMb: z.coerce.number().int().min(1024).max(524288).optional(),
    cpus: optNum0(128),
    diskQuotaGb: optNum0(16384),
    updatePolicy: z.enum(['manual', 'notify', 'auto']).optional(),
    // Mods and plugins; left out, they follow updatePolicy (see updates/policies.js).
    modUpdatePolicy: z.enum(['manual', 'notify', 'auto']).optional(),
    autoStart: z.coerce.boolean().optional(),
    start: z.coerce.boolean().optional(),
    ...dockerOverridesSchema,
  })
  .refine((v) => !v.containerMemoryMb || !v.heapMb || v.containerMemoryMb > v.heapMb, {
    message:
      'Container memory limit must be higher than the memory for Minecraft, or the server will be stopped for running out of memory.',
  });

/** What an update check found on these servers. By id: two servers may have one name. */
const findingsOn = (findings, serverIds) => findings.filter((f) => serverIds.has(f.serverId));

router.post(
  '/servers',
  asyncHandler(async (req, res, next) => {
    const input = createSchema.parse(req.body);
    requireAdminForOverrides(req, input);
    const server = await servers.createServer(input, { actor: req.user.username, start: input.start !== false });
    res.status(201).json({ ok: true, server: publicServer(server, req.user) });
  })
);

// Shared PATCH + changes-preview input. One schema so the "what will change"
// modal can never drift from what the PATCH accepts (a field accepted in the
// preview but rejected by the save would be a confusing promise).
const versionUpgrade = require('../../services/versionUpgrade');
const serverPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().max(4000).optional(),
    icon: z.string().max(64).optional(),
    accent: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
    tags: z.array(z.string().trim().min(1).max(24)).max(16).optional(),
    notes: z.string().max(8000).optional(),
    // Blank would mean LATEST to the image, without anybody having picked it.
    mcVersion: z.string().trim().min(1, 'Name a Minecraft version, or LATEST.').max(32).optional(),
    javaTag: z.string().max(16).optional(),
    heapMb: z.coerce.number().int().min(512).max(262144).optional(),
    containerMemoryMb: z.coerce.number().int().min(1024).max(524288).optional(),
    cpus: optNum0(128),
    diskQuotaGb: optNum0(16384),
    quotaStrict: z.coerce.boolean().optional(),
    updatePolicy: z.enum(['manual', 'notify', 'auto']).optional(),
    // Mods and plugins; left out, they follow updatePolicy (see updates/policies.js).
    modUpdatePolicy: z.enum(['manual', 'notify', 'auto']).optional(),
    autoStart: z.coerce.boolean().optional(),
    autoRestart: z.coerce.boolean().optional(),
    wakeOnJoin: z.coerce.boolean().optional(),
    env: z.record(z.string(), z.string()).optional(),
    ...dockerOverridesSchema,
  })
  .refine((v) => !v.containerMemoryMb || !v.heapMb || v.containerMemoryMb > v.heapMb, {
    message: 'Container memory limit must be higher than the memory for Minecraft.',
  });

// Per-server permissions: resolve once per request, hide unviewable servers,
// then every route below names the capability it needs (see docs/users-and-roles.md).
const { serverScope, requireCap, requireCapForWrites, backupServerId } = require('../middleware/serverAccess');
router.use('/servers/:id', serverScope);

const POWER_TITLES = {
  start: 'Starting',
  stop: 'Stopping',
  restart: 'Restarting',
  kill: 'Force-stopping',
  recreate: 'Rebuilding',
};
for (const action of Object.keys(POWER_TITLES)) {
  router.post(
    `/servers/:id/${action}`,
    requireCap('power'),
    asyncHandler(async (req, res, next) => {
      const actor = req.user.username;
      const name = requireServer(req.params.id).display_name;
      await tasks.track(`${POWER_TITLES[action]} ${name}…`, { serverId: req.params.id, actor }, () =>
        servers[`${action}Server`](req.params.id, { actor })
      );
      res.json({ ok: true, server: publicServer(servers.getServer(req.params.id), req.user) });
    })
  );
}

/** The settings only an admin may read and change (permissions.ADMIN_SETTINGS). */
function requireAdminForSettings(req, changes) {
  requireAdminForOverrides(req, changes);
  if (changes.notes !== undefined && req.user.role !== 'admin') {
    throw httpError(403, 'Private notes require the admin role.');
  }
}

/**
 * Settings that decide the Minecraft version (the version itself, a build, a
 * channel, the world) must not leave the world with an older one than its own.
 */
async function assertVersionFits(server, changes) {
  if (changes.mcVersion === undefined && !changes.env) return { warning: '' };
  const verdict = await require('../../services/versionChange').assertSettingsFit(server, changes);
  if (changes.mcVersion && changes.mcVersion !== server.mc_version) {
    await versionUpgrade.assertServerTypeHasBuild({ ...server, env: changes.env || server.env }, changes.mcVersion);
  }
  return verdict;
}

router.patch(
  '/servers/:id',
  requireCap('settings'),
  asyncHandler(async (req, res, next) => {
    const changes = serverPatchSchema.parse(req.body);
    requireAdminForSettings(req, changes);
    await assertVersionFits(requireServer(req.params.id), changes);
    if (
      changes.containerName !== undefined ||
      changes.networkName !== undefined ||
      changes.extraPorts !== undefined ||
      changes.extraBinds !== undefined
    ) {
      const before = requireServer(req.params.id);
      await dockerSpec.validateOverrides(
        {
          containerName: changes.containerName || null,
          networkName: changes.networkName || null,
          extraPorts: changes.extraPorts ?? before.extraPorts,
          extraBinds: changes.extraBinds ?? before.extraBinds,
        },
        { previousExtraPorts: before.extraPorts, bedrockPort: before.port_bedrock }
      );
    }
    const { server, needsRecreate, clearedPins } = servers.updateServer(req.params.id, changes, {
      actor: req.user.username,
    });
    res.json({ ok: true, needsRecreate, clearedPins, server: publicServer(server, req.user) });
  })
);

// What the settings save-confirmation modal shows BEFORE the PATCH runs: the
// same diff, expanded per-key, without mutating anything. A POST so the
// method-based requireWrite gate keeps viewers out exactly like the PATCH.
router.post(
  '/servers/:id/changes-preview',
  requireCap('settings'),
  asyncHandler(async (req, res, next) => {
    const changes = serverPatchSchema.parse(req.body);
    requireAdminForSettings(req, changes);
    const { warning } = await assertVersionFits(requireServer(req.params.id), changes);
    if (
      changes.containerName !== undefined ||
      changes.networkName !== undefined ||
      changes.extraPorts !== undefined ||
      changes.extraBinds !== undefined
    ) {
      const before = requireServer(req.params.id);
      await dockerSpec.validateOverrides(
        {
          containerName: changes.containerName || null,
          networkName: changes.networkName || null,
          extraPorts: changes.extraPorts ?? before.extraPorts,
          extraBinds: changes.extraBinds ?? before.extraBinds,
        },
        { previousExtraPorts: before.extraPorts, bedrockPort: before.port_bedrock }
      );
    }
    const preview = servers.summarizeServerChanges(req.params.id, changes);
    res.json({ ok: true, ...preview, warning });
  })
);

// Advanced Docker settings: host network discovery, and the "Preview as YAML"
// round trip shared by the wizard (pre-creation) and the Settings tab (post-creation).

router.get(
  '/docker/networks',
  require('../middleware/auth').requireRole('admin'),
  asyncHandler(async (req, res) => {
    res.json({ ok: true, networks: await dockerNetworks.listNetworks() });
  })
);

const previewSchema = z.object({
  type: z.string().trim().max(32).optional(),
  mcVersion: z.string().trim().max(32).optional(),
  javaTag: z.string().max(16).optional(),
  env: z.record(z.string(), z.string()).optional(),
  heapMb: z.coerce.number().int().min(512).max(262144).optional(),
  containerMemoryMb: z.coerce.number().int().min(1024).max(524288).optional(),
  containerSwapMb: z.coerce.number().int().min(0).optional(),
  cpus: optNum0(128),
  portRcon: z.coerce.number().int().min(1024).max(65535).optional(),
  ...newServerPortsSchema,
  ...dockerOverridesSchema,
});

router.post(
  '/docker/preview',
  require('../middleware/auth').requireRole('admin'),
  asyncHandler((req, res) => {
    const input = previewSchema.parse(req.body);
    res.json({ ok: true, yaml: dockerSpec.toYaml(servers.previewCreateSpec(input)) });
  })
);

router.post(
  '/docker/preview/parse',
  require('../middleware/auth').requireRole('admin'),
  asyncHandler((req, res) => {
    const { yaml: text } = z.object({ yaml: z.string().max(20000) }).parse(req.body);
    res.json({ ok: true, spec: dockerSpec.fromYaml(text) });
  })
);

router.get(
  '/servers/:id/docker-spec',
  require('../middleware/auth').requireRole('admin'),
  asyncHandler((req, res) => {
    requireServer(req.params.id);
    res.json({ ok: true, yaml: dockerSpec.toYaml(servers.previewServerSpec(req.params.id)) });
  })
);

router.delete(
  '/servers/:id',
  requireCap('delete'),
  asyncHandler(async (req, res, next) => {
    // Deletion is opt-in: files + backups are KEPT by default, and only
    // removed when the caller explicitly asks via deleteFiles/deleteBackups.
    const actor = req.user.username;
    const { freedBytes } = await tasks.track(
      `Deleting ${servers.getServer(req.params.id).display_name}…`,
      { serverId: req.params.id, actor }, // the name is for those who may see the server
      () =>
        servers.deleteServer(req.params.id, {
          actor,
          keepWorld: req.query.deleteFiles !== 'true' && req.query.keepFiles !== 'false',
          keepBackups: req.query.deleteBackups !== 'true' && req.query.keepBackups !== 'false',
          keepPlayerStats: req.query.keepPlayerStats === 'true',
        })
    );
    res.json({ ok: true, freedBytes });
  })
);

router.get(
  '/servers/:id/logs',
  asyncHandler(async (req, res, next) => {
    requireServer(req.params.id);
    // fetchLogs buffers the whole tail (Buffer + demuxed string) in memory, so
    // cap it at 2000 lines here - the live WS console covers anything ongoing,
    // and this endpoint is just the "recent output" snapshot.
    const tail = Math.max(1, Math.min(Number(req.query.tail) || 500, 2000));
    res.type('text/plain; charset=utf-8').send(await fetchLogs(req.params.id, { tail }));
  })
);

// Per-server label for panel-run console actions (announced in-game). Empty clears it.
router.put(
  '/servers/:id/console-label',
  requireCap('settings'),
  asyncHandler((req, res, next) => {
    requireServer(req.params.id);
    const { label } = z.object({ label: z.string().max(48).optional() }).parse(req.body);
    res.json({ ok: true, label: servers.setConsoleLabel(req.params.id, label) });
  })
);

router.get(
  '/servers/:id/console-suggestions',
  requireCap('console'),
  asyncHandler((req, res) => {
    const server = requireServer(req.params.id);
    const { input } = z.object({ input: z.string().max(500).default('') }).parse(req.query);
    const live = require('../../services/liveCache').get(server.id);
    const players = live.players ? live.players.names : [];
    res.json({ ok: true, ...consoleCommands.suggest(server.mc_version, input, players) });
  })
);

router.get(
  '/servers/:id/stats',
  asyncHandler(async (req, res) => {
    requireServer(req.params.id);
    const live = require('../../services/liveCache').get(req.params.id);
    // The brokered docker-stats stream keeps per-tick samples in memory while a
    // server runs, so a stats read is sub-millisecond instead of a ~2 s Docker
    // round trip. Only containers with no live feed (stopped, or cache not yet
    // attached) fall back to a one-shot statsOnce.
    if (live.stats) return res.json({ ok: true, stats: live.stats });
    res.json({ ok: true, stats: await statsOnce(req.params.id) });
  })
);

// Batched live data for client-side hydration (dashboard cards, headers).
// Includes the DB status for EVERY server so the dashboard can move the
// status dot when a server crashes or stops - hydration used to update only
// the numbers, leaving a crashed server pulsing green "Running" until reload.
router.get('/servers/live', (req, res) => {
  const liveCache = require('../../services/liveCache');
  const db = require('../../db');
  const all = liveCache.getAll();
  const out = {};
  const rows = permissions.filterVisible(
    req.user,
    db.all('SELECT id, status, last_started_at FROM servers WHERE deleted_at IS NULL'),
    permissions.visibleServerIds(req.user)
  );
  for (const row of rows) {
    const e = all[row.id] || {};
    out[row.id] = {
      status: row.status,
      at: { status: statusRank(row.status), started: startedOrder(row.last_started_at) }, // its place on the dashboard
      power: powerOf(row.status),
      cpuPct: e.stats ? e.stats.cpuPct : null,
      memUsedMb: e.stats ? Math.round(e.stats.memUsedBytes / 1024 / 1024) : null,
      players: e.players ? { online: e.players.online, max: e.players.max, names: e.players.names } : null,
      startedAt: e.startedAt || null,
      perf: e.perf || null,
      perfSupported: e.perfSupported !== false,
      // Shared with the SSR statusDetail (viewModels.js) so the label the page
      // rendered on load and the one this poll hydrates in can never disagree.
      phase: liveCache.statusDetail(e),
    };
  }
  res.json({ ok: true, servers: out });
});

// One place to answer "is anything wrong right now?" - for the operator and for
// an external monitor to poll. Read-only, cheap (cached status + one events
// query + one statfs), never touches Docker.
router.get(
  '/status/summary',
  asyncHandler(async (req, res, next) => {
    const db = require('../../db');
    // Real status values only: a quota stop is surfaced via the 'quota-exceeded'
    // alert below, and nothing ever writes 'over-quota' to servers.status.
    const PROBLEM_STATUSES = new Set(['crashed', 'stalled', 'unhealthy']);
    // Keep in sync with the alert event types forwarded in integrations/discord.js.
    const ALERT_TYPES = [
      'oom',
      'port-change-failed',
      'auto-restart-gave-up',
      'wake-failed',
      'wake-paused',
      'unhealthy',
      'startup-stalled',
      'stop-failed',
      'schedule-failed',
      'quota-exceeded',
      'crash-loop',
      'crash-report',
      'offline-after-restart',
      'update-failed',
      'auto-update-failed',
    ];

    // Alerts use the full visibility set (deleted servers included) so a
    // crash on a server removed since is still reported, as before. Built here
    // and shared with the row filter so the granted set is queried once.
    const visibleIds = permissions.visibleServerIds(req.user);
    const serverRows = permissions.filterVisible(
      req.user,
      db.all('SELECT id, display_name, status FROM servers WHERE deleted_at IS NULL ORDER BY created_at'),
      visibleIds
    );
    const problems = serverRows
      .filter((s) => PROBLEM_STATUSES.has(s.status))
      .map((s) => ({ serverId: s.id, server: s.display_name, kind: s.status }));

    const ph = ALERT_TYPES.map(() => '?').join(',');
    const recentAlerts = db
      .all(
        `SELECT e.type, e.summary, e.server_id, e.created_at, s.display_name AS server
           FROM events e LEFT JOIN servers s ON s.id = e.server_id
          WHERE e.type IN (${ph}) AND e.created_at > datetime('now', '-1 day')
          ORDER BY e.id DESC LIMIT 50`,
        ...ALERT_TYPES
      )
      .filter((r) => !r.server_id || visibleIds.has(r.server_id))
      .map((r) => ({ type: r.type, summary: r.summary, serverId: r.server_id, server: r.server, at: r.created_at }));

    const disk = await require('../../storage/indexer')
      .diskFree()
      .then(({ free, total }) => ({
        freeBytes: free,
        totalBytes: total,
        freePct: total ? Math.round((free / total) * 100) : null,
      }))
      .catch(() => ({ freeBytes: null, totalBytes: null, freePct: null }));
    if (disk.freePct != null && disk.freePct < 5) {
      problems.push({ serverId: null, server: null, kind: 'disk-low', detail: `Only ${disk.freePct}% disk free.` });
    }

    res.json({
      ok: true,
      healthy: problems.length === 0,
      generatedAt: new Date().toISOString(),
      servers: serverRows.map((s) => ({ serverId: s.id, server: s.display_name, status: s.status })),
      problems,
      recentAlerts,
      disk,
    });
  })
);

// Changing an existing server's game port. Server-scoped twins of the
// /ports/* routes below: same checks, except the server's own live and pending
// ports count as free for it, and non-admins stay inside the game port range.
router.get(
  '/servers/:id/port/check',
  requireCap('settings'),
  asyncHandler(async (req, res, next) => {
    const port = Number(req.query.port);
    if (!Number.isInteger(port)) return res.status(400).json({ ok: false, error: 'A port number is required.' });
    const result = await ports.checkGamePort(port, {
      exceptServerId: req.params.id,
      isAdmin: req.user.role === 'admin',
    });
    res.json({ ok: true, ...result });
  })
);

router.get(
  '/servers/:id/port/suggest',
  requireCap('settings'),
  asyncHandler(async (req, res, next) => {
    res.json({ ok: true, ports: await ports.suggestPorts({ exceptServerId: req.params.id }) });
  })
);

// The person agreed to restart a running server.
const restartFlag = z
  .preprocess(
    (v) => (v === 'true' ? true : v === 'false' ? false : v),
    z.boolean({ message: 'Send restart as true or false.' })
  )
  .optional();

router.put(
  '/servers/:id/port',
  requireCap('settings'),
  asyncHandler(async (req, res, next) => {
    // Range is the service's call (it differs by role and names the range in
    // its message); this only rejects a non-number.
    const { port, restart } = z.object({ port: z.coerce.number().int(), restart: restartFlag }).parse(req.body);
    const { server, changed, restarted } = await servers.changeGamePort(req.params.id, port, {
      actor: req.user.username,
      isAdmin: req.user.role === 'admin',
      restart: restart === true,
    });
    res.json({ ok: true, changed, restarted, server: publicServer(server, req.user) });
  })
);

// The same for the port Bedrock players use (Geyser). A server can have none:
// `port: null` takes it away.
router.get(
  '/servers/:id/bedrock-port/check',
  requireCap('settings'),
  asyncHandler(async (req, res, next) => {
    const port = Number(req.query.port);
    if (!Number.isInteger(port)) return res.status(400).json({ ok: false, error: 'A port number is required.' });
    const result = await ports.checkBedrockPort(port, {
      exceptServerId: req.params.id,
      isAdmin: req.user.role === 'admin',
    });
    res.json({ ok: true, ...result });
  })
);

router.get(
  '/servers/:id/bedrock-port/suggest',
  requireCap('settings'),
  asyncHandler(async (req, res, next) => {
    const port = await ports.suggestBedrockPort(req.params.id, { isAdmin: req.user.role === 'admin' });
    res.json({ ok: true, port });
  })
);

router.put(
  '/servers/:id/bedrock-port',
  requireCap('settings'),
  asyncHandler(async (req, res, next) => {
    const { port, restart } = z
      .object({ port: z.union([z.null(), z.coerce.number().int()]), restart: restartFlag })
      .parse(req.body);
    const { server, changed, restarted } = await servers.changeBedrockPort(req.params.id, port, {
      actor: req.user.username,
      isAdmin: req.user.role === 'admin',
      restart: restart === true,
    });
    res.json({ ok: true, changed, restarted, server: publicServer(server, req.user) });
  })
);

// Dashboard health alerts (crashes, out-of-memory stops, auto-restarts): each
// user dismisses their own; the history events stay. See services/healthAlerts.js.
router.post('/alerts/clear', (req, res) => {
  res.json({ ok: true, cleared: healthAlerts.clearAll(req.user, permissions.visibleServerIds(req.user)) });
});

router.post('/alerts/:eventId/dismiss', (req, res) => {
  const eventId = z.coerce.number().int().positive().parse(req.params.eventId);
  healthAlerts.dismiss(req.user, permissions.visibleServerIds(req.user), eventId);
  res.json({ ok: true });
});

// Port picking for new servers: the roles that can create one. Answers name
// host ports in use, so viewers don't get them.
router.get(
  '/ports/check',
  require('../middleware/auth').requireRole('admin', 'operator'),
  asyncHandler(async (req, res, next) => {
    const port = Number(req.query.port);
    if (!Number.isInteger(port)) return res.status(400).json({ ok: false, error: 'A port number is required.' });
    // Both are published on TCP and UDP. A Bedrock port has a few numbers of its
    // own that can't work, free or not.
    const free =
      req.query.bedrock === 'true'
        ? (await ports.checkBedrockPort(port, { isAdmin: true })).free
        : await ports.isPortFree(port, { protocols: ports.BOTH });
    res.json({ ok: true, port, free });
  })
);

router.get(
  '/ports/suggest',
  require('../middleware/auth').requireRole('admin', 'operator'),
  asyncHandler(async (req, res, next) => {
    res.json({ ok: true, ports: await ports.suggestPorts({ withBedrock: req.query.bedrock === 'true' }) });
  })
);

router.get(
  '/versions',
  asyncHandler(async (req, res, next) => {
    res.json({ ok: true, versions: await mojang.listVersions({ includeSnapshots: req.query.snapshots === 'true' }) });
  })
);

router.get(
  '/docker/status',
  asyncHandler(async (req, res) => {
    res.json({ ok: true, docker: await checkDocker() });
  })
);

// ---- API keys (Settings page) - admin only ----
const apiKeys = require('../../services/apiKeys');
const { requireRole: requireRoleKeys } = require('../middleware/auth');

router.get('/keys', (req, res) => {
  res.json({ ok: true, curseforge: { masked: apiKeys.maskedKey('curseforge') } });
});

router.post(
  '/keys/curseforge',
  requireRoleKeys('admin'),
  asyncHandler(async (req, res, next) => {
    const { key } = z
      .object({ key: z.string().trim().min(10, 'This is too short for a CurseForge key.').max(200) })
      .parse(req.body);
    const test = await apiKeys.testCurseForgeKey(key);
    if (!test.ok)
      return res
        .status(400)
        .json({ ok: false, error: test.error || 'That CurseForge key could not be verified. Check it and try again.' });
    apiKeys.setKey('curseforge', key, { actor: req.user.username });
    res.json({ ok: true });
  })
);

router.post(
  '/keys/curseforge/test',
  requireRoleKeys('admin'),
  asyncHandler(async (req, res, next) => {
    res.json(await apiKeys.testCurseForgeKey());
  })
);

// ---- Panel settings (public domain, shown instead of the LAN IP) ----
const settingsService = require('../../services/settings');
const panelConfig = require('../../config');

// COOKIE_SECURE defaults to false so a plain-HTTP LAN/localhost session still
// works (see config/index.js resolveCookieSecure) - reasonable for a LAN-only
// deployment, but a public host being configured here means this panel is
// expected to be reachable over the internet (e.g. via the invite/port-forward
// feature), where a non-Secure session cookie is sniffable in transit.
function cookieSecureWarning(publicHost) {
  return Boolean(publicHost) && panelConfig.cookieSecure === false;
}

router.get('/settings', (req, res) => {
  const publicHost = settingsService.getPublicHost();
  res.json({
    ok: true,
    publicHost,
    cookieSecureWarning: cookieSecureWarning(publicHost),
    curseforge: { masked: apiKeys.maskedKey('curseforge') },
  });
});

// ---- The panel's own version: what there is, and changing to it. Admin-only, on-demand:
// the Settings page never hits GitHub at render - the button triggers the first GET.
router.get(
  '/settings/panel-update',
  requireRoleKeys('admin'),
  asyncHandler(async (req, res, next) => {
    res.json({ ok: true, ...(await selfUpdate.overview({ refresh: req.query.refresh === '1' })) });
  })
);
router.get('/settings/panel-update/status', requireRoleKeys('admin'), (req, res) => {
  res.json({ ok: true, ...selfUpdate.status() });
});
router.post(
  '/settings/panel-update',
  requireRoleKeys('admin'),
  asyncHandler(async (req, res, next) => {
    const wanted = z.object({ version: z.string().max(20), snapshot: z.string().max(200).nullish() }).parse(req.body);
    res.json({ ok: true, taskId: await selfUpdate.start(wanted, { actor: req.user.username }) });
  })
);
router.delete('/settings/panel-update/result', requireRoleKeys('admin'), (req, res) => {
  selfUpdate.dismissResult();
  res.json({ ok: true });
});

// ---- Defaults for new servers (admin-configured wizard/blueprint pre-fills) ----
router.get('/settings/defaults', (req, res) => {
  res.json({ ok: true, defaults: settingsService.getDefaults(), base: panelConfig.defaults });
});

router.post(
  '/settings/defaults',
  requireRoleKeys('admin'),
  asyncHandler((req, res, next) => {
    const num = () =>
      z
        .union([z.string(), z.number()])
        // A cleared input means "leave this field untouched", not "force it to 0".
        .transform((v) => (v === '' || v === null ? undefined : Number(v)))
        .optional();
    const { reset, heapMb, containerMemoryMb, cpus, diskQuotaGb, quotaWarnPct, quotaCriticalPct } = z
      .object({
        reset: z.boolean().optional(),
        heapMb: num(),
        containerMemoryMb: num(),
        cpus: num(),
        diskQuotaGb: num(),
        quotaWarnPct: num(),
        quotaCriticalPct: num(),
      })
      .parse(req.body);
    // Less memory than the default starting heap would make the wizard fail on its own defaults.
    const nextHeap = reset ? panelConfig.defaults.heapMb : heapMb;
    if (nextHeap && nextHeap < settingsService.getDefaults().heapMb) {
      require('../../services/wizardDefaults').assertHeapFits(nextHeap);
    }
    const defaults = reset
      ? settingsService.resetDefaults()
      : settingsService.setDefaults({
          heapMb,
          containerMemoryMb,
          cpus,
          diskQuotaGb,
          quotaWarnPct,
          quotaCriticalPct,
        });
    res.json({ ok: true, defaults, base: panelConfig.defaults });
  })
);

// Every other setting the create wizard shows (services/wizardDefaults.js).
router.get('/settings/wizard-defaults', requireRoleKeys('admin'), (req, res) => {
  res.json({ ok: true, ...require('../../services/wizardDefaults').get() });
});

router.post(
  '/settings/wizard-defaults',
  requireRoleKeys('admin'),
  asyncHandler(async (req, res) => {
    const patch = z
      .object({
        values: z.record(z.string().max(64), z.string().max(8000).nullable()).optional(),
        extraEnv: z.string().max(8000).optional(),
        reset: z.boolean().optional(),
      })
      .parse(req.body);
    const saved = await require('../../services/wizardDefaults').update(patch, { actor: req.user.username });
    res.json({ ok: true, ...saved });
  })
);

router.post(
  '/settings',
  requireRoleKeys('admin'),
  asyncHandler((req, res, next) => {
    const { publicHost } = z.object({ publicHost: z.string().max(255).optional() }).parse(req.body);
    const saved = settingsService.setPublicHost(publicHost || '');
    const warn = cookieSecureWarning(saved);
    if (warn) {
      logger.warn(
        'A public host is configured but COOKIE_SECURE is unset, so the session cookie is sent over plain HTTP if the panel is reached that way. Set COOKIE_SECURE=true behind HTTPS, or COOKIE_SECURE=auto together with TRUST_PROXY, in the environment.',
        { publicHost: saved }
      );
    }
    res.json({ ok: true, publicHost: saved, cookieSecureWarning: warn });
  })
);

// ---- Localization: timezone + country (auto-detected from the host by default) ----
router.get('/settings/localization', (req, res) => {
  res.json({ ok: true, localization: settingsService.localization() });
});

router.post(
  '/settings/localization',
  requireRoleKeys('admin'),
  asyncHandler((req, res, next) => {
    const { timezone, country } = z
      .object({
        timezone: z.string().max(64).optional(),
        country: z.string().max(8).optional(),
      })
      .parse(req.body);
    if (timezone !== undefined) {
      settingsService.setTimezone(timezone);
      // Already-armed schedules keep firing on whatever zone they were
      // created with until re-armed - do it now, not just for new ones.
      require('../../services/scheduler').rearmAll();
    }
    if (country !== undefined) settingsService.setCountry(country);
    res.json({ ok: true, localization: settingsService.localization() });
  })
);

// ---- Analytics: how long server events and closed play sessions are kept ----
router.post(
  '/settings/analytics',
  requireRoleKeys('admin'),
  asyncHandler((req, res) => {
    const retentionChoice = z.union([z.literal(30), z.literal(90), z.literal(365), z.literal('forever')]);
    const body = z
      .object({
        eventRetentionDays: retentionChoice.optional(),
        sessionRetentionDays: retentionChoice.optional(),
      })
      .refine((v) => v.eventRetentionDays !== undefined || v.sessionRetentionDays !== undefined, {
        message: 'Choose a retention period to update.',
      })
      .parse(req.body);
    const eventDays =
      body.eventRetentionDays !== undefined
        ? settingsService.setEventRetentionDays(body.eventRetentionDays)
        : settingsService.getEventRetentionDays();
    const sessionDays =
      body.sessionRetentionDays !== undefined
        ? settingsService.setSessionRetentionDays(body.sessionRetentionDays)
        : settingsService.getSessionRetentionDays();
    const fmt = (d) => (d === null ? 'forever' : `${d} days`);
    eventsService.recordEvent({
      actor: req.user.username,
      type: 'config-changed',
      summary: `Analytics retention updated: server events ${fmt(eventDays)}, play sessions ${fmt(sessionDays)}.`,
    });
    logger.info('Changed the analytics retention.', { eventDays, sessionDays, actor: req.user.username });
    res.json({
      ok: true,
      eventRetentionDays: eventDays === null ? 'forever' : eventDays,
      sessionRetentionDays: sessionDays === null ? 'forever' : sessionDays,
    });
  })
);

// ---- Public API tokens (Settings page) - admin only ----
// These manage credentials for /api/v1 (see routes/apiV1.js). The tokens
// themselves are Bearer-only and never touch a session.
const apiTokens = require('../../services/apiTokens');

router.get('/api-tokens', requireRoleKeys('admin'), (req, res) => {
  res.json({ ok: true, enabled: settingsService.isPublicApiEnabled(), tokens: apiTokens.listTokens() });
});

// What a key may do and where. Read-only unless `power` is asked for by name.
const apiTokenGrantShape = {
  power: boolish.default(false), // start, stop and restart; needs serverIds (services/apiTokens.js)
  scopeAll: boolish.default(false),
  serverIds: z
    .array(
      z
        .string()
        .trim()
        .regex(/^srv_[A-Za-z0-9_-]{1,40}$/)
    )
    .max(200)
    .optional(),
};
const hasScope = (v) => v.scopeAll || (v.serverIds && v.serverIds.length > 0);
const SCOPE_MISSING = { message: 'Choose specific servers or grant access to all servers.' };
const apiTokenCreateSchema = z
  .object({
    label: z
      .string()
      .trim()
      .min(1, 'Give the key a name first.')
      .max(60, 'Keep the name to 60 characters or fewer.')
      // The name is the actor in history: one line, nothing that hides or reorders text.
      .regex(/^[^\p{Cc}\p{Cf}\u2028\u2029]*$/u, 'The name has characters that cannot be shown.'),
    ...apiTokenGrantShape,
    expiresAt: z.string().datetime().optional(),
  })
  .refine(hasScope, SCOPE_MISSING);
const apiTokenGrantSchema = z.object(apiTokenGrantShape).refine(hasScope, SCOPE_MISSING);

router.post(
  '/api-tokens',
  requireRoleKeys('admin'),
  asyncHandler((req, res, next) => {
    const input = apiTokenCreateSchema.parse(req.body);
    if (!input.scopeAll) for (const id of input.serverIds) requireServer(id); // 404 on unknown id
    const created = apiTokens.createToken(
      {
        label: input.label,
        power: input.power,
        scopeAll: input.scopeAll,
        serverIds: input.scopeAll ? [] : input.serverIds,
        expiresAt: input.expiresAt || null,
      },
      { actor: req.user.username }
    );
    // A token that can't be used is a footgun - minting one turns the surface
    // on. Turning it back off stays a deliberate, separate action.
    let enabled = settingsService.isPublicApiEnabled();
    if (!enabled) {
      enabled = settingsService.setPublicApiEnabled(true);
      eventsService.recordEvent({
        actor: req.user.username,
        type: 'config-changed',
        summary: 'Public API enabled (first token created).',
      });
      logger.info('Enabled the public API alongside a new token.', { actor: req.user.username });
    }
    // created.token is the plaintext - returned to the caller exactly once.
    res.status(201).json({ ok: true, token: created, enabled });
  })
);

router.put(
  '/api-tokens/:id/access',
  requireRoleKeys('admin'),
  asyncHandler((req, res) => {
    const input = apiTokenGrantSchema.parse(req.body);
    if (!input.scopeAll) for (const id of input.serverIds) requireServer(id); // 404 on unknown id
    const token = apiTokens.updateGrant(req.params.id, input, { actor: req.user.username });
    res.json({ ok: true, token });
  })
);

router.delete(
  '/api-tokens/:id',
  requireRoleKeys('admin'),
  asyncHandler((req, res, next) => {
    apiTokens.revokeToken(req.params.id, { actor: req.user.username }); // throws 404 if unknown/already revoked
    res.json({ ok: true });
  })
);

router.post(
  '/settings/public-api',
  requireRoleKeys('admin'),
  asyncHandler((req, res, next) => {
    const { enabled } = z.object({ enabled: boolish }).parse(req.body);
    const now = settingsService.setPublicApiEnabled(enabled);
    eventsService.recordEvent({
      actor: req.user.username,
      type: 'config-changed',
      summary: `Public API ${now ? 'enabled' : 'disabled'}.`,
    });
    logger.info('Toggled the public API.', { enabled: now, actor: req.user.username });
    res.json({ ok: true, enabled: now });
  })
);

// ---- Discord bot (Settings page, and who may use it per server) - admin only ----
const discordBot = require('../../integrations/discordBot');
const discordId = z
  .string()
  .trim()
  .regex(/^\d{17,20}$/, 'Every Discord ID is a number of 17 to 20 digits.');
const discordIdList = z.array(discordId).max(discordBot.MAX_LISTED, discordBot.TOO_MANY_LISTED);

router.get('/settings/discord-bot', requireRoleKeys('admin'), (req, res) => {
  res.json({ ok: true, bot: discordBot.getState() });
});

router.post(
  '/settings/discord-bot',
  requireRoleKeys('admin'),
  asyncHandler((req, res) => {
    const input = z
      .object({
        enabled: boolish,
        guildId: z.literal('').or(discordId),
        token: z
          .string()
          .trim()
          .max(200, 'That is too long to be a bot token. Copy it again from the Developer Portal.')
          .optional(),
      })
      .parse(req.body);
    res.json({ ok: true, bot: discordBot.setConfig(input, { actor: req.user.username }) });
  })
);

router.post('/settings/discord-bot/reconnect', requireRoleKeys('admin'), (req, res) => {
  discordBot.start();
  res.json({ ok: true, bot: discordBot.getState() });
});

router.delete(
  '/settings/discord-bot/token',
  requireRoleKeys('admin'),
  asyncHandler((req, res) => {
    res.json({ ok: true, bot: discordBot.removeToken({ actor: req.user.username }) });
  })
);

router.get(
  '/settings/discord-bot/roles',
  requireRoleKeys('admin'),
  asyncHandler(async (req, res) => {
    res.json({ ok: true, roles: await discordBot.listRoles() });
  })
);

router.put(
  '/servers/:id/discord-bot',
  requireCap('settings'),
  requireRoleKeys('admin'),
  asyncHandler((req, res) => {
    const server = requireServer(req.params.id);
    const input = z.object({ roleIds: discordIdList, userIds: discordIdList }).parse(req.body);
    res.json({ ok: true, access: discordBot.setAccess(server.id, input, { actor: req.user.username }) });
  })
);

// ---- Modpacks: resolve/preview, install (always pinned), upgrade, rollback ----
const packs = require('../../services/packs');
const upgrade = require('../../updates/upgrade');
const checker = require('../../updates/checker');
const backups = require('../../services/backups');
const selfUpdate = require('../../services/selfUpdate');

router.post(
  '/packs/resolve',
  asyncHandler(async (req, res, next) => {
    const { platform, ref, versionId, mcVersion } = z
      .object({
        platform: z.enum(['curseforge', 'modrinth', 'ftb', 'gtnh']),
        ref: z.string().trim().min(1).max(400),
        versionId: z
          .string()
          .trim()
          .regex(/^[\w.-]{1,64}$/)
          .optional(),
        mcVersion: z.string().trim().max(32).optional(),
      })
      .parse(req.body);
    res.json({ ok: true, pack: await packs.resolvePack(platform, ref, { versionId, mcVersion }) });
  })
);

router.post(
  '/servers/:id/pack',
  requireCap('content'),
  asyncHandler(async (req, res) => {
    const { platform, ref, versionId, force } = z
      .object({
        platform: z.enum(['curseforge', 'modrinth', 'ftb', 'gtnh']),
        ref: z.string().trim().min(1).max(400),
        versionId: z
          .string()
          .trim()
          .regex(/^[\w.-]{1,64}$/)
          .optional(),
        force: z.coerce.boolean().optional(),
      })
      .parse(req.body);
    try {
      const resolved = await packs.resolvePack(platform, ref, { versionId });
      await packs.applyPack(req.params.id, resolved, { actor: req.user.username, force });
      res.json({ ok: true, pack: resolved, note: 'Applied. Rebuild or restart the server to install.' });
    } catch (err) {
      if (err.requiresForce) {
        return res.status(409).json({ ok: false, error: err.message, requiresForce: true, warnings: err.warnings });
      }
      throw err;
    }
  })
);

// Leave the modpack: files stay, the pack stops managing them. Backs up first.
router.post(
  '/servers/:id/pack/unlink',
  requireCap('content'),
  asyncHandler(async (req, res) => {
    const server = requireServer(req.params.id);
    const actor = req.user.username;
    const packUnlink = require('../../services/packUnlink');
    packUnlink.plan(server.id); // a server that can't be unlinked says so right away
    const taskId = tasks.run(
      `Unlinking the modpack of ${server.display_name}…`,
      { serverId: server.id, actor, changesFiles: true },
      (t) => packUnlink.unlinkPack(server.id, { actor, task: t })
    );
    res.status(202).json({ ok: true, taskId });
  })
);

const packVersionIdSchema = z
  .string()
  .trim()
  .regex(/^[\w.-]{1,64}$/);

const UPGRADE_STEP_LABELS = {
  resolving: 'Resolving target version…',
  'backing-up': 'Creating pre-update backup…',
  stopping: 'Stopping server…',
  applying: 'Re-pinning pack version…',
  recreating: 'Rebuilding the server…',
  // No fixed minutes in the label: the window is per-platform (30 min for
  // GTNH, 20 for CurseForge/Modrinth, 10 otherwise - see upgrade.js).
  monitoring: 'Starting & monitoring the new version…',
  overlay: 'Re-applying custom overlay mods…',
};

// The version picker's list: every listable version of the server's pack,
// each tagged with how its Minecraft version relates to the world.
router.get(
  '/servers/:id/pack/versions',
  requireCap('content'),
  asyncHandler(async (req, res) => {
    const server = requireServer(req.params.id);
    res.json({ ok: true, ...(await packs.listPackVersions(server.id)) });
  })
);

// The files of the pack that people changed on this server, which updates leave alone.
router.get(
  '/servers/:id/pack/kept-files',
  requireCap('content'),
  asyncHandler(async (req, res) => {
    const server = requireServer(req.params.id);
    res.json({ ok: true, ...keptFiles.list(server.id) });
  })
);

// Which of them another pack version changes too. Downloads both versions' archives
// the first time, so it is a task: {ok, taskId}.
router.post(
  '/servers/:id/pack/kept-files/compare',
  requireCap('content'),
  asyncHandler(async (req, res) => {
    const { versionId } = z.object({ versionId: packVersionIdSchema }).parse(req.body);
    const server = requireServer(req.params.id);
    const taskId = tasks.run(
      'Comparing your files with the new version…',
      { serverId: server.id, actor: req.user.username },
      () => keptFiles.compare(server.id, versionId)
    );
    res.status(202).json({ ok: true, taskId });
  })
);

// Long operation - returns {ok, taskId}; poll /api/tasks/:id (client: runTask).
// Serves both "upgrade to latest" and the version picker (any version id).
// On failure with a rollback path, the task RESOLVES with
// {ok:false, error, rollbackAvailable:true} so the client can offer rollback;
// a newer-Minecraft target without allowVersionChange resolves with
// {ok:false, requiresVersionConfirm, fromMcVersion, toMcVersion} to confirm.
router.post(
  '/servers/:id/pack/upgrade',
  requireCap('content'),
  asyncHandler((req, res, next) => {
    const { versionId, skipBackup, allowVersionChange, usePackFiles } = z
      .object({
        // Same shape constraint as the other pack versionId fields: this one
        // reaches the exact same GTNH_PACK_VERSION/CF_FILE_ID/etc. container
        // env path via upgradePack.
        versionId: packVersionIdSchema.optional(),
        skipBackup: z.coerce.boolean().optional(),
        // Files the person changed that take the new version's content after all.
        usePackFiles: z.array(z.string().min(1).max(1024)).max(500).optional(),
        // A real boolean, not coerced: "false" must never read as consent to
        // convert a world.
        allowVersionChange: z.boolean().optional(),
      })
      .parse(req.body);
    const server = requireServer(req.params.id);
    const actor = req.user.username;
    const title = `Changing pack version on ${server.display_name}…`;
    const taskId = tasks.run(title, { serverId: server.id, actor }, async (t) => {
      t.step(UPGRADE_STEP_LABELS.resolving);
      try {
        return await upgrade.upgradePack(server.id, {
          versionId,
          skipBackup,
          allowVersionChange,
          usePackFiles,
          actor,
          onStep: (s) => t.step(UPGRADE_STEP_LABELS[s] || s),
        });
      } catch (err) {
        if (err.rollbackAvailable) {
          return { ok: false, error: err.message, rollbackAvailable: true };
        }
        if (err.requiresVersionConfirm) {
          return {
            ok: false,
            error: err.message,
            requiresVersionConfirm: true,
            fromMcVersion: err.fromMcVersion,
            toMcVersion: err.toMcVersion,
          };
        }
        throw err;
      }
    });
    res.status(202).json({ ok: true, taskId });
  })
);

// Long operation - returns {ok, taskId}. Without an explicit backupId the backup
// taken for the last pack change is restored alongside the re-pin.
router.post(
  '/servers/:id/pack/rollback',
  requireCap('content'),
  asyncHandler((req, res, next) => {
    const body = z.object({ backupId: z.string().trim().max(40).optional() }).parse(req.body);
    const server = requireServer(req.params.id);
    const actor = req.user.username;
    const backupId = body.backupId || upgrade.backupForRollback(server.id);
    const taskId = tasks.run(
      `Rolling back pack on ${server.display_name}…`,
      { serverId: server.id, actor, changesFiles: true },
      async (t) => {
        t.step(backupId ? 'Restoring pre-update backup & re-pinning…' : 'Re-pinning previous version…');
        return upgrade.rollbackPack(server.id, { backupId: backupId || undefined, actor });
      }
    );
    res.status(202).json({ ok: true, taskId });
  })
);

// ---- Pack browser - search, details, installed pack mods, one-shot create ----
const curseforgeApi = require('../../services/curseforgeApi');
const modrinthApi = require('../../services/modrinthApi');
const sanitizeHtml = require('sanitize-html');
const { marked } = require('marked');

/** Sanitize platform-provided pack descriptions (Modrinth markdown→HTML, CF raw HTML). */
function sanitizePackHtml(html) {
  return sanitizeHtml(String(html || ''), {
    allowedTags: [
      'p',
      'b',
      'strong',
      'i',
      'em',
      'u',
      's',
      'del',
      'code',
      'pre',
      'a',
      'ul',
      'ol',
      'li',
      'br',
      'hr',
      'blockquote',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'img',
      'span',
      'div',
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td',
      'details',
      'summary',
      'center',
      'figure',
      'figcaption',
    ],
    allowedAttributes: {
      a: ['href', 'rel', 'target'],
      img: ['src', 'alt', 'title', 'width', 'height'],
    },
    allowedSchemes: ['http', 'https'],
    transformTags: { a: sanitizeHtml.simpleTransform('a', { rel: 'noopener', target: '_blank' }) },
  });
}

const popularContent = require('../../services/popularContent');

// Search modpacks on Modrinth (no key) or CurseForge (needs the stored key).
router.get(
  '/packs/search',
  asyncHandler(async (req, res, next) => {
    const { q, platform } = z
      .object({
        q: z.string().trim().min(1).max(120),
        platform: z.enum(['modrinth', 'curseforge']).default('modrinth'),
      })
      .parse({ q: req.query.q, platform: req.query.platform || undefined });
    let results;
    if (platform === 'modrinth') {
      results = (await modrinthApi.search({ query: q, kind: 'modpack' })).map((h) => ({
        platform,
        ref: h.slug,
        name: h.title,
        iconUrl: h.iconUrl,
        downloads: h.downloads,
        description: h.description,
      }));
    } else {
      results = (await curseforgeApi.search({ query: q, kind: 'modpack' })).map((m) => ({
        platform,
        ref: m.slug,
        name: m.name,
        iconUrl: m.iconUrl,
        downloads: m.downloads,
        description: m.summary,
      }));
    }
    res.json({ ok: true, results });
  })
);

// What the Modpacks page shows before a search. An unreachable platform is an empty
// list, not an error: the page then stays as it is without one.
router.get(
  '/packs/popular',
  asyncHandler(async (req, res) => {
    const { platform } = z
      .object({ platform: z.enum(['modrinth', 'curseforge']).default('modrinth') })
      .parse({ platform: req.query.platform || undefined });
    res.json({ ok: true, results: await popularContent.popular({ platform, kind: 'modpack' }) });
  })
);

// Pack details for the shared details modal. Accepts platform+ref OR serverId
// (installed pack - platform/ref come from the server's pin, and the pinned
// version is echoed back so the UI can mark it).
router.get(
  '/packs/details',
  asyncHandler(async (req, res, next) => {
    const query = z
      .object({
        platform: z.enum(['curseforge', 'modrinth']).optional(),
        ref: z.string().trim().min(1).max(400).optional(),
        serverId: z.string().trim().max(40).optional(),
      })
      .refine((v) => Boolean(v.serverId) || (v.platform && v.ref), {
        message: 'Provide either a platform and reference, or a server.',
      })
      .parse({
        platform: req.query.platform || undefined,
        ref: req.query.ref || undefined,
        serverId: req.query.serverId || undefined,
      });

    let { platform, ref } = query;
    let installed = null;
    if (query.serverId) {
      const server = requireServer(query.serverId);
      if (!permissions.can(req.user, server.id, 'view')) throw httpError(404, 'Server not found.');
      const pin = packs.getPack(server.id);
      if (!pin) throw Object.assign(new Error('This server has no managed modpack'), { status: 404 });
      if (pin.platform === 'ftb')
        throw Object.assign(new Error('FTB pack details are not supported yet'), { status: 400 });
      if (pin.platform === 'gtnh')
        throw Object.assign(new Error('GTNH pack details live on the GTNH site'), { status: 400 });
      platform = pin.platform;
      ref = pin.project_ref;
      installed = {
        serverId: server.id,
        serverName: server.display_name,
        versionId: pin.pinned_version_id,
        versionName: pin.pinned_version_name,
        // Gates the popup's "Switch to This Version" (the switch route needs Content).
        canChangeVersion: permissions.can(req.user, server.id, 'content'),
      };
    }

    const resolved = await packs.resolvePack(platform, ref, {});
    let description;
    let downloads;
    let author = null;
    if (platform === 'modrinth') {
      const project = await modrinthApi.getProject(resolved.projectRef);
      downloads = project.downloads ?? null;
      description = sanitizePackHtml(marked.parse(String(project.body || ''), { async: false }));
    } else {
      const project = await curseforgeApi.getMod(Number(resolved.projectId));
      downloads = project.downloads ?? null;
      description = sanitizePackHtml(await curseforgeApi.getDescription(project.modId));
    }
    res.json({
      ok: true,
      pack: {
        platform,
        ref: resolved.projectRef,
        projectId: resolved.projectId,
        name: resolved.projectName,
        iconUrl: resolved.iconUrl || null,
        author,
        downloads,
        description,
        mcVersion: resolved.mcVersion || null,
        loaders: resolved.loaders || null,
        defaultVersionId: resolved.versionId,
        versions: resolved.allVersions || [],
        installed,
      },
    });
  })
);

// Pack-managed content of an installed pack (server_content rows managed_by
// 'pack' + on-disk scan), for the details modal's mod list.
router.get(
  '/servers/:id/pack/mods',
  asyncHandler(async (req, res, next) => {
    requireServer(req.params.id);
    const pin = packs.getPack(req.params.id);
    if (!pin) throw Object.assign(new Error('This server has no managed modpack'), { status: 404 });
    const all = await require('../../services/mods').listContent(req.params.id);
    const rows = all
      .filter((m) => m.source === 'pack')
      .map((m) => ({ name: m.name, file: m.file, kind: m.kind, version: m.version, size: m.size, enabled: m.enabled }));
    res.json({ ok: true, pack: { name: pin.project_name, version: pin.pinned_version_name }, mods: rows });
  })
);

const fromPackSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().max(4000).optional(),
    icon: z.string().max(64).optional(),
    accent: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
    platform: z.enum(['curseforge', 'modrinth', 'ftb', 'gtnh']),
    ref: z.string().trim().min(1).max(400),
    versionId: z
      .string()
      .trim()
      .regex(/^[\w.-]{1,64}$/)
      .optional(),
    heapMb: z.coerce.number().int().min(512).max(262144).optional(),
    containerMemoryMb: z.coerce.number().int().min(1024).max(524288).optional(),
    diskQuotaGb: optNum0(16384),
    ...newServerPortsSchema,
    env: z.record(z.string(), z.string()).optional(),
    ...dockerOverridesSchema,
  })
  .refine((v) => !v.containerMemoryMb || !v.heapMb || v.containerMemoryMb > v.heapMb, {
    message:
      'Container memory limit must be higher than the memory for Minecraft, or the server will be stopped for running out of memory.',
  });

// One-shot "create server from modpack": resolve (pin) → create (image pull
// progress included) → apply pack → start, all inside ONE task so the wizard
// shows real progress end to end. Returns {ok, taskId}; task result {serverId}.
router.post(
  '/servers/from-pack',
  asyncHandler((req, res, next) => {
    const input = fromPackSchema.parse(req.body);
    requireAdminForOverrides(req, input);
    const actor = req.user.username;
    const taskId = tasks.run(`Creating ${input.name} from a ${input.platform} pack…`, { actor }, async (t) => {
      t.step('Resolving pack version (pinned, never "latest")…');
      const resolved = await packs.resolvePack(input.platform, input.ref, { versionId: input.versionId });
      const { TYPE: type, ...pinnedSelectors } = packs.packEnv(resolved);
      t.step('Creating server…');
      const server = await servers.createServer(
        {
          name: input.name,
          description: input.description,
          icon: input.icon,
          accent: input.accent,
          type,
          mcVersion: resolved.mcVersion || 'LATEST',
          env: { ...(input.env || {}), ...pinnedSelectors },
          heapMb: input.heapMb,
          containerMemoryMb: input.containerMemoryMb,
          diskQuotaGb: input.diskQuotaGb,
          ...newServerPorts(input),
          containerName: input.containerName,
          networkName: input.networkName,
          extraPorts: input.extraPorts,
          extraBinds: input.extraBinds,
        },
        // javaTagHint (not persisted as java_tag - that column means "user override"):
        // at create time there's no server_packs row yet, so resolveImage() would
        // otherwise fall back to java17 for GTNH, pull that image, then immediately
        // re-pull the correct one when the applyPack below flags a recreate.
        { actor, start: false, onProgress: (s) => t.step(s), javaTagHint: resolved.javaTag }
      );
      t.step(`Pinning ${resolved.projectName} @ ${resolved.versionName}…`);
      // force: fresh server - there is no world yet to version-guard.
      await packs.applyPack(server.id, resolved, { actor, force: true });
      t.step('Starting the server (the pack downloads and installs on first boot)…');
      await servers.startServer(server.id, { actor });
      return {
        serverId: server.id,
        name: server.display_name,
        pack: { name: resolved.projectName, version: resolved.versionName, mcVersion: resolved.mcVersion },
      };
    });
    res.status(202).json({ ok: true, taskId });
  })
);

// Long operation - returns {ok, taskId}; the task result is the findings array.
router.post(
  '/updates/check',
  asyncHandler((req, res, next) => {
    // The check covers every server; it is there for people who may act on one of them.
    if (!permissions.canOnAnyServer(req.user, 'content')) {
      throw httpError(403, "You don't have the content permission on any server.");
    }
    const actor = req.user.username;
    const taskId = tasks.run('Checking for updates…', { actor }, async (t) => {
      t.step(
        'Querying Modrinth, CurseForge, Hangar, SpigotMC and GitHub for mods/plugins, plus the Minecraft, loader-build and Docker-image registries…'
      );
      const findings = await checker.checkAll({ actor });
      // Nothing about a server this person can't see, not even its name.
      return { findings: findingsOn(findings, permissions.visibleServerIds(req.user)) };
    });
    res.status(202).json({ ok: true, taskId });
  })
);

// The mods ticked on the Updates page, on as many servers as they are on. Each server
// restarts once. Long operation - returns {ok, taskId}; the task result is
// what services/modUpdates.js says about each server.
router.post(
  '/updates/apply',
  asyncHandler((req, res, next) => {
    const wanted = z
      .object({
        servers: z
          .array(
            z.object({
              serverId: z.string().trim().min(1).max(40),
              contentIds: z.array(z.string().trim().min(1).max(40)).min(1).max(5000),
            })
          )
          .min(1)
          .max(500),
      })
      .parse(req.body).servers;
    // Every one of them is asked about first: either all of it may happen, or nothing does.
    const list = wanted.map(({ serverId, contentIds }) => {
      const perms = permissions.effective(req.user, serverId);
      if (!perms.includes('view')) throw httpError(404, 'Server not found.');
      if (!perms.includes('content')) throw httpError(403, "You don't have the content permission on this server.");
      const server = requireServer(serverId);
      return { id: server.id, name: server.display_name, contentIds };
    });
    const actor = req.user.username;
    const title = `Updating mods on ${list.length} ${list.length === 1 ? 'server' : 'servers'}…`;
    // It names servers others may not see, so it is this person's own.
    const taskId = tasks.run(title, { actor, actorOnly: true }, (task) =>
      modUpdates.updateOnServers(list, { actor, task })
    );
    res.status(202).json({ ok: true, taskId });
  })
);

// Ignore / un-ignore the update currently offered for one Updates-page row.
// Content rows route to the per-mod store (server_content.ignored_update_version);
// pack / image / mc_version / loader_build rows to update_checks.ignored_version.
// An ignored row stays visible (greyed) on the Updates page but drops out of the
// sidebar badge and the digest; a genuinely newer build re-surfaces on its own.
router.post(
  '/updates/ignore',
  asyncHandler(async (req, res, next) => {
    const { subjectType, serverId, contentId, ignore } = z
      .object({
        subjectType: z.enum(['content', 'pack', 'image', 'mc_version', 'loader_build']),
        serverId: z.string().trim().max(40).optional(),
        contentId: z.string().trim().max(40).optional(),
        ignore: z.boolean(),
      })
      .parse(req.body);
    const actor = req.user.username;
    // Ignoring an update is a content decision on that server.
    if (serverId) {
      const perms = permissions.effective(req.user, serverId);
      if (!perms.includes('view')) throw httpError(404, 'Server not found.');
      if (!perms.includes('content')) throw httpError(403, "You don't have the content permission on this server.");
    }
    if (subjectType === 'content') {
      if (!serverId || !contentId) {
        throw Object.assign(new Error('serverId and contentId are required for content'), { status: 400 });
      }
      const server = requireServer(serverId);
      const out = mods.setIgnoredUpdate(server.id, { contentId }, { ignore, actor });
      return res.json({ ok: true, ...out });
    }
    if (!serverId) throw Object.assign(new Error('serverId is required'), { status: 400 });
    const server = requireServer(serverId);
    const out = checker.setUpdateIgnored(subjectType, server.id, { ignore, actor });
    res.json({ ok: true, ...out });
  })
);

// Per-server update-check trigger. The checker runs globally (checkAll);
// the task result is scoped to this server's findings.
router.post(
  '/servers/:id/updates/check',
  requireCap('content'),
  asyncHandler((req, res, next) => {
    const server = requireServer(req.params.id);
    const actor = req.user.username;
    const taskId = tasks.run(
      `Checking updates for ${server.display_name}…`,
      { serverId: server.id, actor },
      async (t) => {
        t.step('Querying Modrinth, CurseForge, Hangar, SpigotMC, GitHub and the Minecraft/loader/image registries…');
        const findings = await checker.checkAll({ actor });
        return { findings: findingsOn(findings, new Set([server.id])) };
      }
    );
    res.status(202).json({ ok: true, taskId });
  })
);

// Docker image update: the check already pulled the newer image under the
// server's current tag, so this is just a normal recreate (stop → remove →
// ensureImage [no-op, already local] → create → restart-if-was-running).
// No pre-update backup: the bind-mounted data dir is untouched by an image swap.
router.post(
  '/servers/:id/image/upgrade',
  requireCap('settings'),
  asyncHandler((req, res, next) => {
    const server = requireServer(req.params.id);
    const actor = req.user.username;
    const taskId = tasks.run(
      `Updating container image on ${server.display_name}…`,
      { serverId: server.id, actor, changesFiles: true },
      async (t) => {
        t.step('Rebuilding the server with the newer image…');
        await servers.recreateServer(server.id, { actor });
        return { ok: true };
      }
    );
    res.status(202).json({ ok: true, taskId });
  })
);

// The Change Version dialog (#132): what the server can move to, and, as a task
// because it asks about every mod, what one of those versions would mean for it.
const versionChange = require('../../services/versionChange');
const mcTarget = z
  .string()
  .trim()
  .regex(/^[\w.-]{1,32}$/, 'That is not a valid Minecraft version.');

router.get(
  '/servers/:id/mcversion/options',
  requireCap('settings'),
  asyncHandler(async (req, res) => {
    res.json({ ok: true, ...(await versionChange.listChoices(requireServer(req.params.id))) });
  })
);

router.post(
  '/servers/:id/mcversion/check',
  requireCap('settings'),
  asyncHandler(async (req, res) => {
    const { targetVersion } = z.object({ targetVersion: mcTarget }).parse(req.body);
    const server = requireServer(req.params.id);
    // Refused here rather than inside the task when there is no way to do it.
    await versionChange.assertCanMove(server, targetVersion);
    const taskId = tasks.run(
      `Checking a Minecraft version for ${server.display_name}…`,
      { serverId: server.id, actor: req.user.username },
      (t) => versionChange.describeMove(server, targetVersion, t)
    );
    res.status(202).json({ ok: true, taskId });
  })
);

// Standalone (non-modpack) Minecraft version / loader-build update, from a row
// of the Updates page (which already knows the build variable, envKey) or from
// the Change Version dialog.

router.post(
  '/servers/:id/mcversion/upgrade',
  requireCap('settings'),
  asyncHandler(async (req, res, next) => {
    const input = z
      .object({
        targetVersion: mcTarget.optional(),
        targetLoaderBuild: z
          .string()
          .trim()
          .regex(/^[\w.-]{1,64}$/)
          .optional(),
        envKey: z.enum(versionUpgrade.BUILD_ENV_KEYS).optional(),
        force: z.boolean().optional().default(false),
      })
      .refine((v) => Boolean(v.targetVersion) || Boolean(v.targetLoaderBuild && v.envKey), {
        message: 'Provide a target version, or a target loader build with its env key.',
      })
      .parse(req.body);
    const server = requireServer(req.params.id);
    const actor = req.user.username;
    const move = await versionUpgrade.planMove(server, input);
    let plan;
    try {
      plan = versionUpgrade.assertUpgradable(server, input, move);
    } catch (err) {
      // Answered here rather than rethrown: the client needs the blocking mods
      // to show, and the shared JSON error handler carries only a message.
      const verdict = err.compatVerdict;
      if (!verdict) throw err;
      return res.status(409).json({
        ok: false,
        error: err.message,
        compat: {
          reason: verdict.reason,
          targetVersion: move?.installs || input.targetVersion,
          missing: verdict.missing,
          missingCount: verdict.missingCount,
          unknownCount: verdict.unknownCount,
        },
      });
    }
    // The same override as above: `force` goes past a version the server
    // software has no build for yet.
    if (plan.versionChanging && !input.force)
      await versionUpgrade.assertServerTypeHasBuild(server, input.targetVersion);
    const taskId = tasks.run(
      plan.versionChanging
        ? `Updating Minecraft version on ${server.display_name}…`
        : `Updating the loader build on ${server.display_name}…`,
      { serverId: server.id, actor, changesFiles: true },
      (t) => versionUpgrade.applyUpgrade(server.id, input, { actor, task: t })
    );
    res.status(202).json({ ok: true, taskId });
  })
);

// Versions tab: pin any published loader build (or '' to go back to the
// default), on a plain loader server or as a CurseForge pack override. The
// build is checked against the registry before the task starts, so a typo is
// a 400 here instead of a server that fails to install. `dryRun` runs only
// that check: the page asks it before showing a "back up and rebuild?"
// confirmation, so a build that can't be used is refused up front.
const loaderPin = require('../../services/loaderPin');

router.post(
  '/servers/:id/loader-version',
  requireCap('settings'),
  asyncHandler(async (req, res) => {
    const { version, dryRun } = z
      .object({
        version: z
          .string()
          .trim()
          .regex(/^[\w.+-]{0,64}$/, 'That is not a valid loader version.'),
        dryRun: z.boolean().optional().default(false),
      })
      .parse(req.body);
    const server = requireServer(req.params.id);
    const info = await loaderPin.assertChangeable(server, version);
    if (dryRun) return res.json({ ok: true });
    const actor = req.user.username;
    const taskId = tasks.run(
      `Changing the ${info.loaderName} version on ${server.display_name}…`,
      { serverId: server.id, actor, changesFiles: true },
      (t) => loaderPin.applyLoaderVersion(server.id, version, { actor, task: t })
    );
    res.status(202).json({ ok: true, taskId });
  })
);

// ---- Schedules ----
const scheduler = require('../../services/scheduler');
const { cronText } = require('../../utils/cronText');

// Validate a cron expression and preview the next 3 runs.
router.get('/schedules/preview', (req, res) => {
  const expr = String(req.query.cron || '').trim();
  try {
    if (!expr) throw new Error('Empty expression');
    const { Cron } = require('croner');
    const runs = new Cron(expr, { timezone: settingsService.getTimezone() }).nextRuns(3).map((d) => d.toISOString());
    res.json({ ok: true, cron: expr, text: cronText(expr), runs });
  } catch (err) {
    logger.debug('Rejected an invalid cron expression.', { cron: expr, reason: err.message });
    res.status(400).json({
      ok: false,
      error:
        'That is not a valid cron expression. Use five fields: minute, hour, day of the month, month, and weekday.',
    });
  }
});

// A server-scoped schedule runs an action on that server, so creating,
// toggling, or deleting one needs the capability that action needs.
const TASK_TYPE_KEYS = /** @type {[string, ...string[]]} */ (Object.keys(scheduler.TASK_TYPES));
function requireScheduleAccess(req, serverId, taskType) {
  const meta = scheduler.TASK_TYPES[taskType];
  if (!meta) throw httpError(400, 'Unknown task type.');
  if (meta.adminOnly && req.user.role !== 'admin') {
    // Fleet tasks (back up / restart every server) outrun any per-server grant.
    throw httpError(403, 'Only an admin can schedule a task that acts on every server.');
  }
  if (!meta.serverScoped) {
    // Panel-global work (storage scan, update check, temp cleanup, …) runs
    // against the whole panel whatever serverId is attached, so it follows the
    // global role: a viewer never reaches it, even with per-server grants.
    if (req.user.role === 'viewer') throw httpError(403, 'Your role (Viewer) is read-only.');
    return;
  }
  if (!serverId) return;
  const cap = meta.capability;
  const perms = permissions.effective(req.user, serverId);
  if (!perms.includes('view')) throw httpError(404, 'Server not found.');
  if (!perms.includes(cap)) {
    const label = permissions.CAPABILITY_INFO[cap].label.toLowerCase();
    throw httpError(403, `You don't have the ${label} permission on this server.`);
  }
}

const scheduleInput = z.object({
  serverId: z.string().trim().max(40).nullable().optional(),
  taskType: z.enum(TASK_TYPE_KEYS),
  cron: z.string().trim().min(5).max(60),
  payload: z.record(z.string(), z.any()).optional(),
  enabled: z.coerce.boolean().optional(),
});

router.post(
  '/schedules',
  asyncHandler((req, res, next) => {
    const input = scheduleInput.parse(req.body);
    requireScheduleAccess(req, input.serverId || null, input.taskType);
    const scoped = scheduler.TASK_TYPES[input.taskType] && scheduler.TASK_TYPES[input.taskType].serverScoped;
    res.status(201).json({
      ok: true,
      schedule: scheduler.createSchedule(
        {
          serverId: scoped ? input.serverId || null : null,
          taskType: input.taskType,
          cron: input.cron,
          payload: input.payload,
          enabled: input.enabled !== false,
        },
        { actor: req.user.username }
      ),
    });
  })
);

router.post(
  '/schedules/:id/toggle',
  asyncHandler((req, res, next) => {
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    const job = db.get('SELECT server_id, task_type FROM schedules WHERE id = ?', req.params.id);
    if (job) requireScheduleAccess(req, job.server_id, job.task_type);
    scheduler.setEnabled(req.params.id, enabled, { actor: req.user.username });
    res.json({ ok: true });
  })
);

// Changed in place: the schedule keeps its id, its last run, and its history.
router.put(
  '/schedules/:id',
  asyncHandler((req, res, next) => {
    const input = scheduleInput.parse(req.body);
    const job = db.get('SELECT server_id, task_type FROM schedules WHERE id = ?', req.params.id);
    if (!job) throw httpError(404, 'This schedule no longer exists. Refresh the page.');
    // Both what it is now and what it becomes.
    requireScheduleAccess(req, job.server_id, job.task_type);
    requireScheduleAccess(req, input.serverId || null, input.taskType);
    const { serverScoped } = scheduler.TASK_TYPES[input.taskType];
    const schedule = scheduler.updateSchedule(
      req.params.id,
      { ...input, serverId: serverScoped ? input.serverId || null : null },
      { actor: req.user.username }
    );
    res.json({ ok: true, schedule });
  })
);

router.delete(
  '/schedules/:id',
  asyncHandler((req, res, next) => {
    const job = db.get('SELECT server_id, task_type FROM schedules WHERE id = ?', req.params.id);
    if (job) requireScheduleAccess(req, job.server_id, job.task_type);
    scheduler.deleteSchedule(req.params.id, { actor: req.user.username });
    res.json({ ok: true });
  })
);

// ---- Storage ----
const indexer = require('../../storage/indexer');
const storageCleanup = require('./storageCleanup');

router.post(
  '/storage/scan',
  asyncHandler(async (req, res, next) => {
    res.json({ ok: true, ...(await indexer.scan()) });
  })
);

// Largest files: a bounded filesystem walk, so it runs from an admin-only GET
// the Storage page fires after render instead of blocking every page load (it
// used to run four cleanup dry-runs PLUS this scan on each load).
router.get(
  '/storage/largest-files',
  requireRoleKeys('admin'),
  asyncHandler(async (req, res) => {
    const files = (await storageCleanup.largestFiles({ top: 50, maxScan: 3000 }).catch(() => [])).map((f) => ({
      ...f,
      link: `/files?path=${encodeURIComponent(f.path.split('/').slice(0, -1).join('/'))}`,
    }));
    res.json({ ok: true, files });
  })
);

// One-click cleanup. dryRun:true previews (nothing deleted) - the Storage
// page uses it to show real numbers before the confirm dialog.
router.post(
  '/storage/cleanup',
  requireRoleKeys('admin'),
  asyncHandler(async (req, res, next) => {
    const { action, olderThanDays, dryRun } = z
      .object({
        action: z.enum(['tmp', 'orphans', 'old-logs', 'old-crashes']),
        olderThanDays: z.coerce.number().int().min(1).max(3650).optional(),
        dryRun: z.coerce.boolean().optional(),
      })
      .parse(req.body);
    const result = await storageCleanup.runCleanup(action, {
      olderThanDays,
      dryRun: Boolean(dryRun),
      actor: req.user.username,
    });
    res.json({ ok: true, dryRun: Boolean(dryRun), ...result });
  })
);

// ---- Backups ----
// Long operation - returns {ok, taskId}; task result: {id, filename, size}.
router.post(
  '/servers/:id/backups',
  requireCap('backups'),
  asyncHandler((req, res, next) => {
    const server = requireServer(req.params.id);
    const actor = req.user.username;
    const note = String(req.body?.note || '');
    const shrinkAfter = Boolean(req.body?.shrink);
    const taskId = tasks.run(`Backing up ${server.display_name}…`, { serverId: server.id, actor }, async (t) => {
      t.step('Snapshotting server directory (save-off → save-all → zip → save-on)…');
      const backup = await backups.createBackup(server.id, { reason: 'manual', actor, note, shrinkAfter });
      return { id: backup.id, filename: backup.filename, size: backup.size_bytes };
    });
    res.status(202).json({ ok: true, taskId });
  })
);

/**
 * The backup of a restore. It can be another server's, above all one kept from
 * a deleted server: allowed to whoever manages the backups of both.
 */
function requireBackupFor(req) {
  const backup = db.get('SELECT * FROM backups WHERE id = ?', req.params.backupId);
  if (!backup || !permissions.can(req.user, backup.server_id, 'backups')) throw httpError(404, 'Backup not found.');
  return backup;
}

// Which Minecraft version a backup's world is from, compared with this server's:
// the restore dialog says what that means, and offers to set the server to it.
router.get(
  '/servers/:id/backups/:backupId/version',
  requireCap('backups'),
  asyncHandler(async (req, res) => {
    const server = requireServer(req.params.id);
    const backup = requireBackupFor(req);
    const found = await require('../../services/restoreVersion').compareWithServer(server, backup);
    res.json({ ok: true, ...found, canSet: !found.locked && permissions.can(req.user, server.id, 'settings') });
  })
);

// Long operation - returns {ok, taskId}. Stops the server, takes a safety
// backup, wipes the dir and extracts the archive.
router.post(
  '/servers/:id/backups/:backupId/restore',
  requireCap('backups'),
  asyncHandler((req, res, next) => {
    const server = requireServer(req.params.id);
    const actor = req.user.username;
    const { id: backupId } = requireBackupFor(req);
    const { setVersion } = z.object({ setVersion: z.boolean().optional().default(false) }).parse(req.body || {});
    // The version is a setting, and managing backups doesn't include those.
    if (setVersion && !permissions.can(req.user, server.id, 'settings')) {
      throw httpError(403, "You can restore this backup, but you can't change this server's Minecraft version.");
    }
    const taskId = tasks.run(
      `Restoring backup on ${server.display_name}…`,
      { serverId: server.id, actor, changesFiles: true },
      async (t) => {
        t.step('Stopping server & taking a safety backup…');
        await backups.restoreBackup(server.id, backupId, { actor, fromAnyServer: true, setVersion });
        return { ok: true };
      }
    );
    res.status(202).json({ ok: true, taskId });
  })
);

// A copy of the panel's own database, by hand. No route sends, changes or deletes one
// (src/storage/panelFiles.js); the Backups page lists them for admins.
router.post(
  '/backups/panel-snapshots',
  requireRoleKeys('admin'),
  asyncHandler(async (req, res) => {
    const snapshot = await require('../../storage/panelSnapshots').createManual({ actor: req.user.username });
    res.status(201).json({ ok: true, snapshot });
  })
);

// Download a backup archive. Admin/operator only - the archive contains the
// whole server dir, including server.properties (plaintext rcon.password), so a
// read-only viewer must never be able to pull it.
router.get(
  '/backups/:backupId/download',
  requireCap('backups', { resolve: backupServerId }),
  asyncHandler((req, res, next) => {
    const backup = db.get('SELECT * FROM backups WHERE id = ?', req.params.backupId);
    if (!backup) throw Object.assign(new Error('Backup not found'), { status: 404 });
    const abs = dataPath(backup.rel_path);
    if (!fs.existsSync(abs)) throw Object.assign(new Error('Backup archive is missing on disk'), { status: 404 });
    res.download(abs, backup.filename);
  })
);

// Read-only dry-run restore: reads every entry and checks its checksum. A big
// archive takes minutes, so it returns {ok, taskId} like a restore does.
router.post(
  '/backups/:backupId/verify',
  requireCap('backups', { resolve: backupServerId }),
  asyncHandler((req, res) => {
    const backup = db.get('SELECT id, server_id, filename FROM backups WHERE id = ?', req.params.backupId);
    if (!backup) throw httpError(404, 'Backup not found.');
    const actor = req.user.username;
    const taskId = tasks.run(`Verifying ${backup.filename}…`, { serverId: backup.server_id, actor }, (t) =>
      backups.verifyBackup(backup.id, { actor, task: t })
    );
    res.status(202).json({ ok: true, taskId });
  })
);

router.delete(
  '/backups/:backupId',
  requireCap('backups', { resolve: backupServerId }),
  asyncHandler(async (req, res, next) => {
    res.json({ ok: true, ...(await backups.deleteBackupByUser(req.params.backupId, { actor: req.user.username })) });
  })
);

// Rename a backup archive (display + on-disk filename). Admin/operator only.
router.patch(
  '/backups/:backupId',
  requireCap('backups', { resolve: backupServerId }),
  asyncHandler(async (req, res, next) => {
    const { filename, note } = z
      .object({ filename: z.string().trim().max(120), note: z.string().trim().max(200).optional() })
      .parse(req.body);
    const updated = await backups.renameBackup(req.params.backupId, filename, { actor: req.user.username, note });
    res.json({
      ok: true,
      backup: {
        id: updated.id,
        filename: updated.filename,
        size_bytes: updated.size_bytes,
        reason: updated.reason,
        note: updated.note,
        created_at: updated.created_at,
      },
    });
  })
);

// ---- Backup retention policy (count caps + age / total-size ceilings) ----
const backupRetention = require('../../services/backupRetention');
const retentionPatchSchema = z
  .object({
    keepScheduled: z.coerce.number().int().min(1).max(500).optional(),
    keepPreUpdate: z.coerce.number().int().min(1).max(500).optional(),
    keepManual: z.coerce.number().int().min(1).max(500).optional(),
    keepPreRestore: z.coerce.number().int().min(1).max(500).optional(),
    maxAgeDays: z.coerce.number().int().min(0).max(3650).optional(),
    maxTotalGb: z.coerce.number().int().min(0).max(100000).optional(),
  })
  .strict();
// A server's override is per key: null (or "", a blank form field) removes that
// key, so it follows the panel-wide value again.
const retentionServerPatchSchema = z
  .object(
    Object.fromEntries(
      Object.entries(retentionPatchSchema.shape).map(([key, schema]) => [
        key,
        z.preprocess((v) => (v === '' ? null : v), schema.nullable()),
      ])
    )
  )
  .strict();

router.get('/backups/retention', requireRoleKeys('admin'), (req, res) => {
  res.json({ ok: true, defaults: backupRetention.DEFAULTS, global: backupRetention.globalConfig() });
});

// The panel-wide policy has no blank: z.coerce would quietly turn null into 0
// ("no age limit"), so say so instead.
function parseGlobalRetention(body = {}) {
  if (Object.values(body).some((v) => v === null || v === '')) {
    throw httpError(400, 'Panel-wide retention values cannot be blank. Use 0 for no age or size limit.');
  }
  return retentionPatchSchema.parse(body);
}

// A server's body: { reset: true } clears its limits, anything else is a patch
// ({ reset: false } is just a patch with nothing to reset).
function parseServerRetention(body = {}) {
  const { reset, ...patch } = body;
  // Form posts and older scripts send "true" / 1; all of them mean reset.
  if ([true, 'true', 1, '1'].includes(reset)) return null;
  if (![undefined, false, 'false', 0, '0'].includes(reset)) {
    throw httpError(400, 'Send reset as true or false.');
  }
  return retentionServerPatchSchema.parse(patch);
}

// "Remove now" names what its preview showed - by the preview's token (the UI),
// or the ids themselves (scripts) - and nothing else is deleted. Neither means
// everything over the saved limits.
const applySchema = z
  .object({ token: z.string().max(64).optional(), ids: z.array(z.string().max(64)).max(10000).optional() })
  .strict();
const onlyIdsFrom = (body) => {
  const { token, ids } = applySchema.parse(body || {});
  if (token) {
    const listed = backups.previewIds(token);
    if (!listed) throw httpError(409, 'That check is too old. Save again to see what would be removed now.');
    return listed;
  }
  return ids ? new Set(ids) : null;
};

router.post(
  '/backups/retention',
  requireRoleKeys('admin'),
  asyncHandler((req, res, next) => {
    const patch = parseGlobalRetention(req.body || {});
    res.json({ ok: true, global: backupRetention.setGlobal(patch) });
  })
);

// What a retention change would remove right now, before it is saved, so the
// settings UI can offer "remove now" or "from the next backup". Nothing is
// deleted. A global change is previewed on every server: overrides are
// partial, so it reaches servers with an override for the keys they don't set.
const liveServerIds = () => db.all('SELECT id FROM servers WHERE deleted_at IS NULL').map((r) => r.id);

router.post(
  '/backups/retention/preview',
  requireRoleKeys('admin'),
  asyncHandler((req, res, next) => {
    const patch = parseGlobalRetention(req.body || {});
    res.json({
      ok: true,
      ...backups.previewRetention(liveServerIds(), (id) => backupRetention.effectiveIf(id, { global: patch })),
    });
  })
);

// Apply the saved policy now on every server instead of after each one's next
// backup, limited to the previewed ids when given. Servers busy with another
// action are skipped and counted.
router.post(
  '/backups/retention/apply',
  requireRoleKeys('admin'),
  asyncHandler(async (req, res, next) => {
    const { deleted, skipped } = await backups.applyRetention(liveServerIds(), {
      actor: req.user.username,
      onlyIds: onlyIdsFrom(req.body),
    });
    res.json({ ok: true, deleted, skipped: skipped.length });
  })
);

router.get('/servers/:id/backups/retention', requireRoleKeys('admin'), (req, res) => {
  requireServer(req.params.id);
  res.json({
    ok: true,
    defaults: backupRetention.DEFAULTS,
    global: backupRetention.globalConfig(),
    effective: backupRetention.effective(req.params.id),
    override: backupRetention.overrideFor(req.params.id),
  });
});

router.post(
  '/servers/:id/backups/retention/preview',
  requireRoleKeys('admin'),
  asyncHandler((req, res, next) => {
    requireServer(req.params.id);
    const server = parseServerRetention(req.body || {});
    res.json({
      ok: true,
      ...backups.previewRetention([req.params.id], (id) => backupRetention.effectiveIf(id, { server })),
    });
  })
);

router.post(
  '/servers/:id/backups/retention/apply',
  requireRoleKeys('admin'),
  asyncHandler(async (req, res, next) => {
    requireServer(req.params.id);
    const { deleted, skipped } = await backups.applyRetention([req.params.id], {
      actor: req.user.username,
      onlyIds: onlyIdsFrom(req.body),
    });
    if (skipped.length) {
      throw httpError(409, 'Another action is running on this server. Try again when it finishes.');
    }
    res.json({ ok: true, deleted });
  })
);

router.post(
  '/servers/:id/backups/retention',
  requireRoleKeys('admin'),
  asyncHandler((req, res, next) => {
    requireServer(req.params.id);
    const effective = backupRetention.setServer(req.params.id, parseServerRetention(req.body || {}));
    res.json({ ok: true, effective });
  })
);

// ---- Blueprints ----
router.use('/blueprints', require('./blueprints'));

// ---- World quick controls (Overview tab) - version-tolerant service ----
const worldControls = require('../../services/worldControls');

const WORLD_STATE_LIVE_STATUSES = new Set(['running', 'unhealthy', 'stalled']);

router.get(
  '/servers/:id/world/state',
  asyncHandler(async (req, res, next) => {
    const server = requireServer(req.params.id);
    // ?rules=a,b,c limits the gamerule reads to what the page is showing;
    // ?all=1 forces the full set.
    const all = req.query.all === '1' || req.query.all === 'true';
    const rules = all
      ? undefined
      : String(req.query.rules || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
    const asked = rules && rules.length ? rules : null;
    // An explicit but empty ?rules= means the page has no chips on screen -
    // answer without a single read rather than treating "nothing" as "everything".
    if (!all && req.query.rules !== undefined && rules && rules.length === 0) {
      return res.json({ ok: true, running: WORLD_STATE_LIVE_STATUSES.has(server.status), degraded: false, state: {} });
    }

    // Stopped/crashed: read the last-saved values straight from level.dat so the
    // rail still shows the world clock and gamerule states (read-only - the
    // <fieldset> is disabled offline). starting/updating: the world may be mid
    // (re)generation, so report "not available yet".
    if (!WORLD_STATE_LIVE_STATUSES.has(server.status)) {
      if (server.status === 'starting' || server.status === 'updating') {
        return res.json({ ok: true, running: false, state: {} });
      }
      const { state, unsupported } = splitUnsupported(await worldControls.getStateOffline(req.params.id, { rules }));
      const degraded = asked ? asked.some((r) => !Object.hasOwn(state, r) && !unsupported.includes(r)) : false;
      return res.json({ ok: true, running: false, offline: true, degraded, unsupported, state });
    }

    try {
      const { state, unsupported } = splitUnsupported(await worldControls.getState(req.params.id, { rules }));
      // Flag a partial read so the page can say "some settings couldn't be read"
      // rather than showing stale chips as if they were current. A rule this
      // Minecraft version does not have is not a partial read.
      const degraded = asked ? asked.some((r) => !Object.hasOwn(state, r) && !unsupported.includes(r)) : false;
      res.json({ ok: true, running: true, degraded, unsupported, state });
    } catch (err) {
      // The status says running but RCON isn't answering (just-booted, wedged).
      // Fall back to the on-disk values rather than showing nothing.
      logger.info('Could not read live world state; falling back to level.dat.', {
        serverId: req.params.id,
        err: serializeError(err, { includeStack: false }),
      });
      const { state, unsupported } = splitUnsupported(await worldControls.getStateOffline(req.params.id, { rules }));
      const degraded = asked ? asked.some((r) => !Object.hasOwn(state, r) && !unsupported.includes(r)) : false;
      res.json({ ok: true, running: false, offline: true, degraded, unsupported, state });
    }
  })
);

/** Pull the service's `unsupported` list out of the state object it rides on. */
function splitUnsupported(full) {
  const { unsupported = [], ...state } = full || {};
  return { state, unsupported };
}

router.post(
  '/servers/:id/world/quick',
  requireCap('console'),
  asyncHandler(async (req, res, next) => {
    requireServer(req.params.id);
    const { action } = z.object({ action: z.enum(Object.keys(worldControls.QUICK_ACTIONS)) }).parse(req.body);
    const result = await worldControls.runQuick(req.params.id, action, { actor: req.user.username });
    res.json({ ok: true, ...result });
  })
);

router.post(
  '/servers/:id/world/rule',
  requireCap('console'),
  asyncHandler(async (req, res) => {
    requireServer(req.params.id);
    const { rule, value } = z
      .object({ rule: z.enum(worldControls.NUMBER_RULES), value: z.number().int() })
      .parse(req.body);
    res.json({
      ok: true,
      ...(await worldControls.setNumberRule(req.params.id, rule, value, { actor: req.user.username })),
    });
  })
);

// ---- Shrink world (remove rarely-visited chunks) ----
// dryRun:true previews the numbers synchronously (the modal shows them before
// the confirm); a real run is a task (it can touch thousands of region files).
// Server must be stopped - worldShrink.shrinkWorld enforces that with a 409.
const worldShrink = require('../../services/worldShrink');
const SHRINK_LIVE_STATUSES = new Set(['running', 'starting', 'unhealthy', 'stalled', 'updating']);
router.post(
  '/servers/:id/worlds/:world/shrink',
  requireCap('content'),
  asyncHandler(async (req, res, next) => {
    const server = requireServer(req.params.id);
    const src = { ...req.query, ...req.body };
    const { world, dryRun, minInhabitedTicks, spawnKeepChunks, autoStopStart } = z
      .object({
        world: z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9 _.-]{1,64}$/),
        dryRun: z.coerce.boolean().default(false),
        // "rarely visited" threshold in ticks (20 = 1 s), 1 tick .. 1 game-hour.
        minInhabitedTicks: z.coerce
          .number()
          .int()
          .min(1)
          .max(20 * 60 * 60)
          .optional(),
        // keep overworld chunks within N of the origin; 0 disables spawn protection.
        spawnKeepChunks: z.coerce.number().int().min(0).max(256).optional(),
        // when the server is up: stop it, shrink, then start it again.
        autoStopStart: z.coerce.boolean().default(false),
      })
      .parse({ world: req.params.world, ...src });
    const actor = req.user.username;
    const shrinkOpts = { worldName: world, actor, minInhabitedTicks, spawnKeepChunks };

    if (dryRun) {
      const result = await worldShrink.shrinkWorld(server.id, { ...shrinkOpts, dryRun: true });
      return res.json({ ok: true, ...result });
    }

    const isLive = SHRINK_LIVE_STATUSES.has(server.status);
    if (isLive && !autoStopStart) {
      // Same 409 the service would throw, but decided here so the client can
      // offer the stop/start wrapper instead.
      throw Object.assign(
        new Error('Stop the server before shrinking its world, or choose the stop-and-restart option.'),
        { status: 409 }
      );
    }

    const taskId = tasks.run(
      `Shrinking "${world}" on ${server.display_name}…`,
      { serverId: server.id, actor, changesFiles: true },
      async (t) => {
        // Decide from the CONTAINER's current state, not the DB row above (which
        // is only refreshed by the 60s status poll and can be stale right after a
        // start/stop). A stale "stopped" here would corrupt: shrink would run
        // while the JVM is actually writing region files.
        let wasRunning = false;
        if (autoStopStart && (await worldShrink.isLive(server.id))) {
          await servers.assertCanStartAgain(server.id);
          wasRunning = true;
          t.step('Stopping the server…');
          await servers.stopServer(server.id, { actor });
        }
        t.step('Scanning region files for rarely-visited chunks…');
        let result;
        try {
          result = await worldShrink.shrinkWorld(server.id, shrinkOpts);
        } finally {
          // The user asked for a stop-shrink-start round trip: bring the server
          // back even when the shrink itself failed, never leave it down.
          if (wasRunning) {
            t.step('Starting the server back up…');
            await servers.startServer(server.id, { actor });
          }
        }
        return { ...result, restarted: wasRunning };
      }
    );
    res.status(202).json({ ok: true, taskId });
  })
);

// ---- Admin chat (tellraw / say over RCON) ----
const chat = require('../../services/chat');

// The Chat tab asks for what came since its last answer. Reading needs View, like the console.
router.get('/servers/:id/chat', (req, res) => {
  const server = requireServer(req.params.id);
  const { after } = z
    .object({
      after: z
        .string()
        .regex(/^\d{1,15}\.\d{1,15}$/)
        .optional(),
    })
    .parse(req.query);
  res.json({ ok: true, ...chat.chatLog(server.id, { after, forUser: req.user }) });
});

router.post(
  '/servers/:id/chat',
  requireCap('console'),
  asyncHandler(async (req, res, next) => {
    requireServer(req.params.id);
    const body = z
      .object({
        mode: z.enum(['tellraw', 'say']).default('tellraw'),
        target: z.string().trim().max(32).default('@a'),
        text: z.string().min(1).max(512),
        color: z.string().trim().max(20).optional(),
        bold: z.coerce.boolean().optional(),
        italic: z.coerce.boolean().optional(),
        underlined: z.coerce.boolean().optional(),
        strikethrough: z.coerce.boolean().optional(),
        obfuscated: z.coerce.boolean().optional(),
      })
      .parse(req.body);
    const result = await chat.sendChat(req.params.id, { ...body, actor: req.user.username });
    res.status(201).json({ ok: true, ...result });
  })
);

// ---- Live map (BlueMap) ----
const mapService = require('../../services/map');

router.post(
  '/servers/:id/map/enable',
  requireCap('settings'),
  asyncHandler(async (req, res, next) => {
    res.json({ ok: true, ...(await mapService.enableMap(req.params.id, { actor: req.user.username })) });
  })
);

router.post(
  '/servers/:id/map/disable',
  requireCap('settings'),
  asyncHandler(async (req, res, next) => {
    await mapService.disableMap(req.params.id, { actor: req.user.username });
    res.json({ ok: true });
  })
);

// ---- Worlds & files ----
router.use('/worlds', require('./worlds'));
router.use('/servers/:id/worlds', requireCapForWrites('content'), require('./worlds').serverWorlds);
// `files` capability for the whole tree, reads included: server.properties
// carries the plaintext rcon.password, so a `view`-only user is kept out
// rather than relying on requireWrite, which only blocks their non-GET requests.
router.use('/servers/:id/files', requireCap('files'), require('./files').serverFiles);
router.use('/files', require('../middleware/auth').requireRole('admin'), require('./files').globalFiles);

// ---- Crash reports ----
router.use('/servers/:id/crashes', requireCapForWrites('files'), require('./crashes'));

// ---- Player god-mode ----
router.use('/servers/:id/players', requireCapForWrites('players'), require('./players'));

// ---- Custom chat commands (!rtp2 …) ----
router.use('/servers/:id/chat-commands', requireCapForWrites('console'), require('./chatCommands'));

// ---- Automations (when this happens, do that) ----
router.use('/servers/:id/automations', requireCapForWrites('console'), require('./automations'));
router.use('/automations', require('./sharedAutomations')); // checks every server it is for

// ---- Integrations (Discord, invites, status page) ----
router.use('/servers/:id/integrations', requireCapForWrites('settings'), require('./integrations'));

// ---- Conversational chatbot (legacy /wizard API; configuration + transcripts are admin-only) ----
router.use('/servers/:id/wizard', requireRoleKeys('admin'), require('./wizard'));

// ---- Analytics & activity timeline ----
router.use('/servers/:id/analytics', requireCapForWrites('players'), require('./analytics'));

// ---- Inventory forensics ----
router.use('/servers/:id/inventory', requireCapForWrites('content'), require('./inventory'));
router.use('/inventory', require('./inventory').globalSearch);

// ---- Item registry (JEI-style browser, built from the server's own jars) ----
router.use('/servers/:id/items', requireCapForWrites('content'), require('./items'));

// ---- Mods manager ----
const mods = require('../../services/mods');
const modUpdates = require('../../services/modUpdates');
const modConfigs = require('../../services/modConfigs');
const keptFiles = require('../../services/keptFiles');

router.get(
  '/servers/:id/configs',
  requireCap('files'),
  asyncHandler(async (req, res) => {
    res.json({ ok: true, ...(await modConfigs.list(req.params.id)) });
  })
);

router.get(
  '/servers/:id/configs/file',
  requireCap('files'),
  asyncHandler(async (req, res) => {
    const { path: filePath } = z.object({ path: z.string().min(1).max(1024) }).parse(req.query);
    res.json({ ok: true, ...(await modConfigs.read(req.params.id, filePath)) });
  })
);

router.put(
  '/servers/:id/configs/file',
  requireCap('files'),
  modConfigJsonParser,
  asyncHandler(async (req, res) => {
    const {
      path: filePath,
      content,
      version,
    } = z
      .object({
        path: z.string().min(1).max(1024),
        content: z.string(), // its size is checked in bytes, where it is saved
        version: z.string().max(64).optional(), // from GET: refuse when the file changed since
      })
      .parse(req.body);
    const actor = req.user.username;
    res.json({ ok: true, ...(await modConfigs.write(req.params.id, filePath, content, { actor, version })) });
  })
);

// Give a file somebody changed back to the modpack: the installed version's own
// content. It can mean downloading the pack, so it is a task: {ok, taskId}.
router.post(
  '/servers/:id/configs/use-pack',
  requireCap('files'),
  asyncHandler(async (req, res) => {
    const { path: filePath } = z.object({ path: z.string().min(1).max(1024) }).parse(req.body);
    const server = requireServer(req.params.id);
    keptFiles.assertKept(server.id, [filePath]);
    if (upgrade.upgradeStatus(server.id))
      throw httpError(409, 'An update is running for this server. Try again when it is done.');
    const actor = req.user.username;
    const taskId = tasks.run("Getting the pack's file…", { serverId: server.id, actor }, () =>
      keptFiles.usePackFile(server.id, filePath, { actor })
    );
    res.status(202).json({ ok: true, taskId });
  })
);

router.get(
  '/servers/:id/mods',
  asyncHandler(async (req, res, next) => {
    res.json({ ok: true, mods: await mods.listContent(req.params.id) });
  })
);

router.post(
  '/servers/:id/mods',
  requireCap('content'),
  asyncHandler(async (req, res, next) => {
    const { url, kind, ignoreVersion } = z
      .object({
        url: z.string().trim().min(3).max(500),
        kind: z.enum(['mod', 'plugin', 'datapack', 'resourcepack']).optional(),
        // User explicitly accepted the risk of installing a build not listed
        // as compatible with this server's exact MC version and/or loader.
        ignoreVersion: z.boolean().optional(),
      })
      .parse(req.body);
    const actor = req.user.username;
    const result = await tasks.track(
      'Installing from a link…',
      { serverId: req.params.id, actor, changesFiles: true },
      () => mods.installFromUrl(req.params.id, url, { actor, kind, ignoreVersion })
    );
    res.status(201).json({
      ok: true,
      installed: {
        name: result.library.name,
        filename: result.filename,
        version: result.library.version,
        versionOverridden: result.versionOverridden,
        loaderOverridden: result.loaderOverridden,
      },
    });
  })
);

// Update one overlay mod to its latest checked version. Accepts the
// installed filename ({file}) or the server_content row id ({contentId}).
// Re-downloads through the platform (pinned to the checked version id),
// replaces the old file, preserves the enabled/disabled state, then restarts
// the server if it was running so the new jar is actually loaded.
router.post(
  '/servers/:id/mods/update',
  requireCap('content'),
  asyncHandler(async (req, res, next) => {
    const { file, contentId } = z
      .object({
        file: z.string().min(1).max(200).optional(),
        contentId: z.string().trim().max(40).optional(),
      })
      .refine((v) => Boolean(v.file) || Boolean(v.contentId), { message: 'Provide either a file or a content ID.' })
      .parse(req.body);
    const server = requireServer(req.params.id);
    const actor = req.user.username;

    const result = await mods.applyOverlayUpdate(server.id, { file, contentId }, { actor });
    const restarted = await modUpdates.restartAfterModUpdate(server.id, actor);
    res.json({
      ok: true,
      restarted,
      installed: {
        name: result.name,
        filename: result.filename,
        version: result.version,
        enabled: result.wasEnabled,
      },
    });
  })
);

// Undo an update: put one overlay mod back on the build it came from. The old
// build is still in the library, so this is a local reinstall, and the build
// being left behind is marked ignored so the next daily check does not offer
// it straight back.
router.post(
  '/servers/:id/mods/revert',
  requireCap('content'),
  asyncHandler(async (req, res, next) => {
    const { file, contentId } = z
      .object({
        file: z.string().min(1).max(200).optional(),
        contentId: z.string().trim().max(40).optional(),
      })
      .refine((v) => Boolean(v.file) || Boolean(v.contentId), { message: 'Provide either a file or a content ID.' })
      .parse(req.body);
    const server = requireServer(req.params.id);
    const actor = req.user.username;

    const result = await mods.revertOverlayUpdate(server.id, { file, contentId }, { actor });
    const restarted = await modUpdates.restartAfterModUpdate(server.id, actor);
    res.json({
      ok: true,
      restarted,
      installed: {
        name: result.name,
        filename: result.filename,
        version: result.version,
        enabled: result.wasEnabled,
      },
      revertedFrom: result.revertedFrom,
    });
  })
);

// Ignore / un-ignore the currently-offered update for one overlay mod. An
// ignored build stops showing on the mods tab, the Updates page and the
// sidebar count; a later, genuinely newer build re-surfaces on its own.
router.post(
  '/servers/:id/mods/ignore-update',
  requireCap('content'),
  asyncHandler(async (req, res, next) => {
    const { file, contentId, ignore } = z
      .object({
        file: z.string().min(1).max(200).optional(),
        contentId: z.string().trim().max(40).optional(),
        ignore: z.boolean(),
      })
      .refine((v) => Boolean(v.file) || Boolean(v.contentId), { message: 'Provide either a file or a content ID.' })
      .parse(req.body);
    const server = requireServer(req.params.id);
    const out = mods.setIgnoredUpdate(server.id, { file, contentId }, { ignore, actor: req.user.username });
    res.json({ ok: true, ...out });
  })
);

// Keep one mod or plugin out of automatic updates, or let them include it again.
router.post(
  '/servers/:id/mods/pin',
  requireCap('content'),
  asyncHandler(async (req, res) => {
    const { file, contentId, pinned } = z
      .object({
        file: z.string().min(1).max(200).optional(),
        contentId: z.string().trim().max(40).optional(),
        pinned: z.boolean(),
      })
      .refine((v) => Boolean(v.file) || Boolean(v.contentId), { message: 'Provide either a file or a content ID.' })
      .parse(req.body);
    const server = requireServer(req.params.id);
    const out = mods.setUpdatePinned(server.id, { file, contentId }, { pinned, actor: req.user.username });
    res.json({ ok: true, ...out });
  })
);

// Apply every non-ignored overlay-mod update for this server, then restart it
// once (if it was running). Long operation - returns {ok, taskId}; the task
// result is { updated, failed, restarted }.
router.post(
  '/servers/:id/mods/update-all',
  requireCap('content'),
  asyncHandler((req, res, next) => {
    const server = requireServer(req.params.id);
    const actor = req.user.username;
    // The mods the person was asked about. Without them (another client), all that wait.
    const { files } = z
      .object({ files: z.array(z.string().min(1).max(300)).max(5000).optional() })
      .parse(req.body || {});
    const taskId = tasks.run(
      `Updating ${mods.contentKindOf(server)}s on ${server.display_name}…`,
      { serverId: server.id, actor, changesFiles: true },
      async (t) => {
        const { restartError, ...done } = await modUpdates.updateWaiting(
          server.id,
          (mod) => !files || files.includes(mod.file),
          { actor, step: t.step }
        );
        if (restartError) throw new Error(`The mods were updated, but the server did not restart. ${restartError}`);
        return done;
      }
    );
    res.status(202).json({ ok: true, taskId });
  })
);

router.post(
  '/servers/:id/mods/toggle',
  requireCap('content'),
  asyncHandler(async (req, res, next) => {
    const { file, enabled } = z.object({ file: z.string().min(1).max(200), enabled: z.boolean() }).parse(req.body);
    res.json({ ok: true, ...(await mods.setEnabled(req.params.id, file, enabled, { actor: req.user.username })) });
  })
);

// A pack mod that was left out has no file and so no row to toggle: put it back by name.
router.post(
  '/servers/:id/mods/include',
  requireCap('content'),
  asyncHandler(async (req, res, next) => {
    const { token } = z.object({ token: z.string().min(1).max(300) }).parse(req.body);
    res.json({ ok: true, ...mods.includePackMod(req.params.id, token, { actor: req.user.username }) });
  })
);

router.delete(
  '/servers/:id/mods/:file',
  requireCap('content'),
  asyncHandler(async (req, res, next) => {
    res.json({ ok: true, ...(await mods.removeContent(req.params.id, req.params.file, { actor: req.user.username })) });
  })
);

// ---- Version compatibility (#52) ----
// The per-server Updates tab. A scan reads every jar and asks the registries,
// so it only ever runs when someone asks for it; these routes hand back the
// stored result and its progress, which outlive both the request and the
// process that started the scan.
const compat = require('../../services/compat');

/**
 * The report WITHOUT the per-version mod lists. A 400-mod pack across 30
 * candidate versions is 12,000 entries - the page asks for one version's list
 * at a time instead (route below).
 */
function compatSummary(state) {
  if (!state.report) return state;
  const { versions, unknown, unchecked, ...rest } = state.report;
  return {
    ...state,
    report: {
      ...rest,
      // The unknown / unchecked lists are per server, not per version, and are
      // the short ones that actually need acting on - they ship whole.
      unknown,
      unchecked: unchecked || [],
      versions: versions.map(({ ready, missing, ...v }) => v),
    },
  };
}

router.get(
  '/servers/:id/compat',
  asyncHandler(async (req, res, next) => {
    requireServer(req.params.id);
    res.json({ ok: true, ...compatSummary(compat.getReport(req.params.id)) });
  })
);

router.get(
  '/servers/:id/compat/versions/:version',
  asyncHandler(async (req, res, next) => {
    requireServer(req.params.id);
    const version = z
      .string()
      .regex(/^[\w.-]{1,32}$/)
      .parse(req.params.version);
    const state = compat.getReport(req.params.id);
    const entry = state.report && state.report.versions.find((v) => v.version === version);
    if (!entry) throw httpError(404, 'That Minecraft version was not part of the last version check.');
    res.json({
      ok: true,
      version: entry,
      unknown: state.report.unknown,
      unchecked: state.report.unchecked || [],
      partial: state.report.partial,
    });
  })
);

router.post(
  '/servers/:id/compat/scan',
  requireCap('content'),
  asyncHandler(async (req, res, next) => {
    requireServer(req.params.id);
    const state = await compat.startScan(req.params.id, { actor: req.user.username });
    res.status(202).json({ ok: true, ...compatSummary(state) });
  })
);

// ---- Modpack manual-download resolver ----
// A CurseForge pack can pin mods that can't be auto-downloaded; itzg writes
// MODS_NEED_DOWNLOAD.txt and the install fails. These endpoints turn that into
// one-click Exclude / Modrinth-install / manual-jar upload.
const modUpload = multer({ dest: dataPath('tmp'), limits: { fileSize: 250 * 1024 * 1024, files: 1 } });

router.get(
  '/servers/:id/pending-downloads',
  asyncHandler(async (req, res, next) => {
    requireServer(req.params.id);
    res.json({ ok: true, mods: mods.pendingDownloads(req.params.id) });
  })
);

router.post(
  '/servers/:id/pending-downloads/exclude',
  requireCap('content'),
  asyncHandler(async (req, res, next) => {
    requireServer(req.params.id);
    const { filename } = z.object({ filename: z.string().min(1).max(300) }).parse(req.body);
    const token = mods.pendingExcludeToken(req.params.id, filename);
    mods.excludePackMod(req.params.id, token, { actor: req.user.username });
    mods.clearPendingLine(req.params.id, filename);
    res.json({ ok: true, excluded: token, mods: mods.pendingDownloads(req.params.id) });
  })
);

router.post(
  '/servers/:id/mods/upload',
  requireCap('content'),
  modUpload.single('file'),
  asyncHandler(async (req, res, next) => {
    requireServer(req.params.id);
    if (!req.file) throw Object.assign(new Error('No file uploaded'), { status: 400 });
    const excludeFilename = (req.body && req.body.excludeFilename) || null;
    const excludeToken = excludeFilename ? mods.pendingExcludeToken(req.params.id, excludeFilename) : null;
    try {
      const actor = req.user.username;
      const result = await tasks.track(
        `Importing ${req.file.originalname}…`,
        { serverId: req.params.id, actor, changesFiles: true },
        () => mods.importUploadedMod(req.params.id, req.file.path, req.file.originalname, { excludeToken, actor })
      );
      if (excludeFilename) mods.clearPendingLine(req.params.id, excludeFilename);
      res.status(201).json({ ok: true, ...result, mods: mods.pendingDownloads(req.params.id) });
    } finally {
      fs.promises.rm(req.file.path, { force: true }).catch((e) => {
        logger.debug('Could not remove a temporary upload file.', {
          err: serializeError(e, { includeStack: false }),
        });
      });
    }
  })
);

// ---- Mod-zip importer ----
// One upload, two shapes, auto-detected: a CurseForge modpack export
// (manifest.json of pinned {projectID, fileID} pairs + overrides/) or a
// hand-assembled zip of jars. Two-phase like blueprints: preview (non-mutating,
// returns an uploadToken) → import (runs as a task with per-mod progress).
const contentZip = require('../../services/contentZip');
const { nanoid: zipNanoid } = require('nanoid');
const zipImportUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, dataPath('tmp')),
    filename: (req, file, cb) => cb(null, `modzip-${zipNanoid(10)}.zip`),
  }),
  limits: { fileSize: 8 * 1024 ** 3, files: 1 },
});
const zipTokenSchema = z.string().regex(/^modzip-[A-Za-z0-9_-]{10}\.zip$/, 'Invalid upload token.');
const zipImportBodySchema = z.object({
  uploadToken: zipTokenSchema,
  // pack zips select by fileId (number), jar zips by entry name (string)
  selections: z
    .array(z.union([z.coerce.number(), z.string().max(300)]))
    .max(1500)
    .optional(),
  applyOverrides: z.coerce.boolean().optional(),
});

router.post(
  '/servers/:id/mods/import-zip/preview',
  requireCap('content'),
  zipImportUpload.single('file'),
  asyncHandler(async (req, res, next) => {
    requireServer(req.params.id);
    if (!req.file) throw Object.assign(new Error('No file uploaded'), { status: 400 });
    let preview;
    try {
      preview = await contentZip.previewForServer(req.params.id, req.file.path);
    } catch (err) {
      await fsp.rm(req.file.path, { force: true }).catch(() => {});
      throw err;
    }
    res.json({ ok: true, preview, uploadToken: req.file.filename });
  })
);

router.post(
  '/servers/:id/mods/import-zip',
  requireCap('content'),
  asyncHandler(async (req, res, next) => {
    const server = requireServer(req.params.id);
    const input = zipImportBodySchema.parse(req.body);
    const zipPath = dataPath('tmp', input.uploadToken);
    if (!fs.existsSync(zipPath)) {
      return res.status(404).json({ ok: false, error: 'The uploaded zip expired. Upload it again.' });
    }
    const actor = req.user.username;
    const taskId = tasks.run(
      `Importing mod zip into ${server.display_name}…`,
      { actor, serverId: server.id, changesFiles: true },
      async (t) => {
        try {
          return await contentZip.importForServer(server.id, zipPath, {
            selections: input.selections || null,
            applyOverrides: Boolean(input.applyOverrides),
            actor,
            onStep: (s) => t.step(s),
          });
        } finally {
          await fsp.rm(zipPath, { force: true }).catch(() => {});
        }
      }
    );
    res.status(202).json({ ok: true, taskId });
  })
);

// ---- Mods from a public Modrinth collection ----
const modCollections = require('../../services/modCollections');

const collectionRef = z.string().trim().min(1, 'Paste a collection link first.').max(300);
const collectionOffset = z.number().int().min(0).max(100000).default(0);

// What is in it, and what of that fits this server. Changes nothing, but it tells
// what is installed and asks Modrinth a lot, so it takes the capability of the install.
router.post(
  '/servers/:id/mods/collection/preview',
  requireCap('content'),
  asyncHandler(async (req, res) => {
    requireServer(req.params.id);
    const input = z.object({ collection: collectionRef, offset: collectionOffset }).parse(req.body);
    res.json({ ok: true, preview: await modCollections.previewForServer(req.params.id, input) });
  })
);

// Install the picked ones and what they need. Long operation - returns {ok, taskId};
// the task result is { installed, failed }.
router.post(
  '/servers/:id/mods/collection',
  requireCap('content'),
  asyncHandler((req, res) => {
    const server = requireServer(req.params.id);
    const input = z
      .object({
        collection: collectionRef,
        projects: z
          .array(z.string().regex(/^[0-9A-Za-z]{1,16}$/))
          .min(1, 'Tick at least one mod.')
          .max(modCollections.PAGE_SIZE, `One install takes up to ${modCollections.PAGE_SIZE} mods.`),
      })
      .parse(req.body);
    const actor = req.user.username;
    const taskId = tasks.run(
      `Installing a collection on ${server.display_name}…`,
      { serverId: server.id, actor, changesFiles: true },
      (t) =>
        modCollections.installForServer(server.id, input, {
          actor,
          onStep: (s) => t.step(s),
          onProgress: (done, total) => t.progress(done, total),
        })
    );
    res.status(202).json({ ok: true, taskId });
  })
);

// ---- Events: export, excerpts, retention ----

function sendEventExport(req, res, serverId, filter = null) {
  const { filename, contentType, body } = eventsService.exportEvents(serverId, {
    format: req.query.format,
    q: filter ? '' : String(req.query.q || '').trim(),
    type: String(req.query.type || '').trim(),
    forUser: req.user,
    filter,
  });
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.type(contentType).send(body);
}

// Export builds the whole body in memory and (server-scoped) is a heavier read
// than a plain list - gate it to write-capable roles rather than leaving it open
// to viewers via the method-based requireWrite.
router.get(
  '/events/export',
  requireRoleKeys('admin', 'operator'),
  require('../middleware/auth').rejectCrossSiteGet,
  asyncHandler((req, res, next) => {
    // The same address as the Activity page, so a file holds what the page lists.
    const { activityChoices, readActivityQuery } = require('../../events/activityQuery');
    const known = { ...activityChoices(req.user), timeZone: settingsService.getTimezone() };
    sendEventExport(req, res, String(req.query.server || '') || null, readActivityQuery(req.query, known));
  })
);

router.get(
  '/servers/:id/events/export',
  requireCap('files'),
  require('../middleware/auth').rejectCrossSiteGet,
  asyncHandler((req, res, next) => {
    requireServer(req.params.id);
    sendEventExport(req, res, req.params.id);
  })
);

// Captured log excerpt for one event (text/plain; 404 when none was captured).
router.get(
  '/events/:id/excerpt',
  asyncHandler(async (req, res, next) => {
    const event = eventsService.getEvent(Number(req.params.id));
    if (!event || !permissions.canReadEvent(req.user, event)) {
      throw Object.assign(new Error('Event not found'), { status: 404 });
    }
    const text = await eventsService.readExcerpt(event);
    if (text == null) throw Object.assign(new Error('No captured log for this event'), { status: 404 });
    res.type('text/plain').send(text);
  })
);

// Prune event history older than N days (excerpts included). The prune is a
// global delete (not server-scoped) so it needs the same admin-only gate as
// the retention config that would normally trigger it.
router.post(
  '/events/prune',
  requireRoleKeys('admin'),
  asyncHandler(async (req, res, next) => {
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(3650) }).parse(req.body);
    const { removed } = await eventsService.pruneEvents(days, { actor: req.user.username });
    res.json({ ok: true, removed });
  })
);

// ---- Archived per-server logs (data/logs/<id>/events) ----

// Archived per-event log excerpts, written only by the panel (events/index.js)
// as `${Date.now()}-${type}-${nanoid(4)}.log`. The regex is defense-in-depth on
// top of safeJoin's containment check - require the .log suffix the panel uses
// and keep the character class tight (word chars, dots, parens/brackets, dashes)
// while excluding whitespace and anything a path separator could hide behind.
const archivedFileSchema = z.string().regex(/^[\w.,()[\]-]+\.log$/, 'Invalid archived log name.');

router.get(
  '/servers/:id/logs/archived',
  requireCap('files'),
  asyncHandler(async (req, res, next) => {
    requireServer(req.params.id);
    const dir = dataPath('logs', req.params.id, 'events');
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    const files = [];
    for (const e of entries) {
      if (!e.isFile()) continue;
      const st = await fsp.stat(path.join(dir, e.name)).catch(() => null);
      if (!st) continue;
      files.push({ file: e.name, size: st.size, mtimeMs: st.mtimeMs });
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    res.json({ ok: true, files });
  })
);

router.get(
  '/servers/:id/logs/archived/:file',
  requireCap('files'),
  asyncHandler((req, res, next) => {
    requireServer(req.params.id);
    const file = archivedFileSchema.parse(req.params.file);
    const abs = dataPath('logs', req.params.id, 'events', file);
    if (!fs.existsSync(abs)) throw Object.assign(new Error('Archived log not found'), { status: 404 });
    res.download(abs, file);
  })
);

// ---- Full game logs (the server's own logs/ dir on the bind mount) ----
// The /logs endpoint above is a small in-memory docker tail (capped 2000 lines);
// these serve the complete files Minecraft itself rotates: logs/latest.log and
// the gzipped history next to it.
const gameLogFileSchema = z.string().regex(/^[\w.-]+\.log(\.gz)?$/, 'Invalid log file name.');

async function listGameLogs(serverId) {
  const dir = dataPath('servers', serverId, 'logs');
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  const out = [];
  for (const e of entries) {
    if (!e.isFile() || !/\.log(\.gz)?$/.test(e.name)) continue;
    const st = await fsp.stat(path.join(dir, e.name)).catch(() => null);
    if (st) out.push({ file: e.name, size: st.size, mtimeMs: st.mtimeMs });
  }
  // latest.log first, then newest-rotated first.
  out.sort((a, b) => (a.file === 'latest.log' ? -1 : b.file === 'latest.log' ? 1 : b.mtimeMs - a.mtimeMs));
  return out;
}

router.get(
  '/servers/:id/logs/game',
  requireCap('files'),
  asyncHandler(async (req, res, next) => {
    requireServer(req.params.id);
    res.json({ ok: true, files: await listGameLogs(req.params.id) });
  })
);

router.get(
  '/servers/:id/logs/game/:file',
  requireCap('files'),
  asyncHandler((req, res, next) => {
    requireServer(req.params.id);
    const file = gameLogFileSchema.parse(req.params.file);
    const abs = dataPath('servers', req.params.id, 'logs', file);
    if (!fs.existsSync(abs)) throw Object.assign(new Error('Log file not found'), { status: 404 });
    res.download(abs, file);
  })
);

// Every log file for the server, zipped on the fly. Bounded so a pathological
// logs/ dir can't stream forever.
const LOG_BUNDLE_MAX_BYTES = 512 * 1024 * 1024;
router.get(
  '/servers/:id/logs/bundle.zip',
  requireCap('files'),
  asyncHandler(async (req, res, next) => {
    const server = requireServer(req.params.id);
    const dir = dataPath('servers', req.params.id, 'logs');
    const list = await listGameLogs(req.params.id);
    if (!list.length) throw Object.assign(new Error('This server has no log files yet'), { status: 404 });
    const total = list.reduce((n, f) => n + f.size, 0);
    if (total > LOG_BUNDLE_MAX_BYTES) {
      throw Object.assign(new Error('The log folder is too large to bundle. Download individual files instead.'), {
        status: 413,
      });
    }
    const { ZipArchive } = require('archiver');
    const safeName = String(server.display_name || req.params.id).replace(/[^\w.-]+/g, '_');
    res.attachment(`${safeName}-logs.zip`);
    const zip = new ZipArchive({ zlib: { level: 6 } });
    zip.on('error', (err) => {
      logger.error('Log bundle stream failed.', { serverId: req.params.id, err: serializeError(err) });
      if (res.headersSent) return res.destroy();
      res.status(500).end();
    });
    zip.pipe(res);
    for (const f of list) zip.file(path.join(dir, f.file), { name: f.file });
    zip.finalize();
  })
);

// ---- Custom server icon upload + serving ----

const ICON_MAX_BYTES = 16 * 1024 * 1024;
const ICON_EXTS = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/svg+xml': '.svg' };
const MAX_ICON_DIMENSION = 8192;
const iconUpload = multer({ dest: dataPath('tmp'), limits: { fileSize: ICON_MAX_BYTES, files: 1 } });

// multipart field: 'icon'. Stores data/library/icons/custom/<serverId><ext>
// and sets servers.icon = 'custom:<filename>' (render via /api/icons/custom/<file>).
router.post('/servers/:id/icon', requireCap('settings'), iconUpload.single('icon'), async (req, res, next) => {
  let consumed = false;
  try {
    const server = requireServer(req.params.id);
    if (!req.file) throw Object.assign(new Error('Attach an image (field "icon")'), { status: 400 });
    const ext = ICON_EXTS[req.file.mimetype];
    if (!ext) {
      throw Object.assign(new Error('Icons must be PNG, JPEG, WebP, or SVG (max 16 MB).'), { status: 400 });
    }
    if (!(await matchesImageType(req.file.path, req.file.mimetype))) {
      throw Object.assign(new Error("File contents don't match the declared image type"), { status: 400 });
    }
    if (req.file.mimetype === 'image/svg+xml') {
      const clean = sanitizeSvg(await fsp.readFile(req.file.path, 'utf8'));
      if (!/<svg[\s>]/i.test(clean)) {
        throw Object.assign(new Error('That SVG could not be processed safely'), { status: 400 });
      }
      await fsp.writeFile(req.file.path, clean, 'utf8');
    } else {
      const dims = await imageDimensions(req.file.path, req.file.mimetype);
      if (dims && (dims.width > MAX_ICON_DIMENSION || dims.height > MAX_ICON_DIMENSION)) {
        throw Object.assign(
          new Error(`Image is too large in pixels (max ${MAX_ICON_DIMENSION}x${MAX_ICON_DIMENSION})`),
          { status: 400 }
        );
      }
    }
    const filename = `${server.id}${ext}`;
    const destDir = dataPath('library', 'icons', 'custom');
    await fsp.mkdir(destDir, { recursive: true });
    // Swap the new file in via a single rename off a sibling temp name (atomic
    // on the destination fs) - never rm-then-rename, which leaves a window where
    // a concurrent GET 404s or reads a half-written file.
    const stagePath = path.join(destDir, `.tmp-${server.id}-${crypto.randomBytes(6).toString('hex')}${ext}`);
    await fsp.rename(req.file.path, stagePath).catch(async () => {
      await fsp.copyFile(req.file.path, stagePath);
      await fsp.rm(req.file.path, { force: true });
    });
    await fsp.rename(stagePath, path.join(destDir, filename)).catch(async (e) => {
      await fsp.rm(stagePath, { force: true }).catch(() => {});
      throw e;
    });
    consumed = true;
    // Retire stale variants with a different extension (new file already in place).
    for (const other of Object.values(ICON_EXTS)) {
      if (other !== ext) {
        await fsp.rm(path.join(destDir, `${server.id}${other}`), { force: true }).catch((e) => {
          logger.debug('Could not remove a stale server icon variant.', {
            serverId: server.id,
            err: serializeError(e, { includeStack: false }),
          });
        });
      }
    }
    db.run('UPDATE servers SET icon = ? WHERE id = ?', `custom:${filename}`, server.id);
    eventsService.recordEvent({
      serverId: server.id,
      actor: req.user.username,
      type: 'config-changed',
      summary: 'Custom server icon uploaded.',
    });
    logger.info('Uploaded a custom server icon.', { serverId: server.id, actor: req.user.username });
    res.json({ ok: true, icon: `custom:${filename}`, url: `/api/icons/custom/${filename}` });
  } catch (err) {
    if (req.file && !consumed) {
      await fsp.rm(req.file.path, { force: true }).catch((e) => {
        logger.debug('Could not remove a temporary upload file.', {
          err: serializeError(e, { includeStack: false }),
        });
      });
    }
    next(err);
  }
});

router.get(
  '/icons/custom/:file',
  asyncHandler((req, res, next) => {
    const file = z
      .string()
      .regex(/^srv_[\w-]+\.(png|svg|jpg|webp)$/, 'Invalid icon file.')
      .parse(req.params.file);
    const abs = dataPath('library', 'icons', 'custom', file);
    if (!fs.existsSync(abs)) throw Object.assign(new Error('Icon not found'), { status: 404 });
    // Custom icons may be user-uploaded SVGs (not sanitized). Serve them under a
    // locked-down, sandboxed CSP so a <script> embedded in the SVG can't execute
    // if the file is opened directly, and block content-type sniffing.
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(abs);
  })
);

// Uploaded profile pictures (web/routes/account.js handles the upload itself,
// self-service). Not scoped to req.user - any authenticated user may view any
// other user's avatar image, same openness as the server-icon route above.
router.get(
  '/avatars/custom/:file',
  asyncHandler((req, res, next) => {
    const file = z
      .string()
      .regex(/^usr_[\w-]+\.(png|svg|jpg|webp)$/, 'Invalid avatar file.')
      .parse(req.params.file);
    const abs = dataPath('library', 'icons', 'users', file);
    if (!fs.existsSync(abs)) throw Object.assign(new Error('Avatar not found'), { status: 404 });
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(abs);
  })
);

// Mod/plugin/datapack platform icons are cached locally by library.cacheIcon()
// under data/library/icons/ and served by the authenticated /library/icons
// static mount in app.js (with the same sandbox CSP this route used to set,
// so a registry-supplied .svg still cannot run script). listContent emits the
// icon URL from icon_rel_path.

// ---- Users (admin only) ----
const authService = require('../../services/auth');
const { requireRole } = require('../middleware/auth');

router.get('/users', requireRole('admin'), (req, res) => {
  res.json({ ok: true, users: authService.listUsers() });
});

// ---- Per-server permissions (Settings → Permissions) ----
router.get('/permissions', requireRole('admin'), (req, res) => {
  res.json({ ok: true, ...permissions.listMatrix() });
});

router.put(
  '/permissions/:userId/:serverId',
  requireRole('admin'),
  asyncHandler((req, res, next) => {
    if (!req.body || !('perms' in req.body)) {
      throw httpError(400, 'Send a list of permissions, or null to use the role default.');
    }
    const { perms } = z.object({ perms: z.array(z.string().max(20)).max(32).nullable() }).parse(req.body);
    const result = permissions.setGrant(req.params.userId, req.params.serverId, perms, {
      actor: req.user.username,
    });
    res.json({ ok: true, ...result });
  })
);

// ---- Sign-in lockouts (in-memory; admin visibility + manual unlock) ----
const authMw = require('../middleware/auth');

router.get('/auth/lockouts', requireRole('admin'), (req, res) => {
  res.json({ ok: true, lockouts: authMw.listActiveLockouts() });
});

router.post(
  '/auth/lockouts/clear',
  requireRole('admin'),
  asyncHandler((req, res, next) => {
    const { username, ip, all } = z
      .object({
        username: z.string().trim().min(1).max(64).optional(),
        ip: z.string().trim().max(64).optional(),
        all: boolish.optional(),
      })
      .parse(req.body || {});
    if (!all && !username) throw Object.assign(new Error('Pass a username, or all:true'), { status: 400 });
    const removed = authMw.clearLockouts({ username, ip, all: Boolean(all) });
    eventsService.recordEvent({
      actor: req.user.username,
      type: 'login-unlocked',
      summary: all
        ? `${req.user.username} cleared all sign-in lockouts.`
        : `${req.user.username} cleared the sign-in lockout for "${username}".`,
      details: { username: username || null, ip: ip || null, all: Boolean(all), removed },
    });
    res.json({ ok: true, removed, lockouts: authMw.listActiveLockouts() });
  })
);

router.post(
  '/users',
  requireRole('admin'),
  asyncHandler(async (req, res, next) => {
    const { username, password, role } = z
      .object({
        username: z.string().trim().min(2).max(32),
        password: z.string().min(8).max(200),
        role: z.enum(['admin', 'operator', 'viewer']),
      })
      .parse(req.body);
    res.status(201).json({
      ok: true,
      user: await authService.createUser({ username, password, role }, { actor: req.user.username }),
    });
  })
);

router.post(
  '/users/:id/role',
  requireRole('admin'),
  asyncHandler((req, res, next) => {
    const { role } = z.object({ role: z.enum(['admin', 'operator', 'viewer']) }).parse(req.body);
    authService.setRole(req.params.id, role, { actor: req.user.username });
    res.json({ ok: true });
  })
);

router.post(
  '/users/:id/password',
  requireRole('admin'),
  asyncHandler(async (req, res, next) => {
    const { password, currentPassword } = z
      .object({
        password: z.string().min(8).max(200),
        currentPassword: z.string().min(1).max(200),
      })
      .parse(req.body);
    const isSelf = req.params.id === req.user.id;
    // Re-verify the acting admin's own password (shared login lockout), mirroring
    // the account 2FA routes - a hijacked-but-live session can't set any
    // password, including its own, without knowing the real one.
    authMw.checkLoginAllowed(req.user.username, req.ip);
    try {
      // Self password change rotates the ACTING session away too (exceptSid=null):
      // the attacker's preserved session must not survive adopting the new password.
      await authService.changePassword(req.user.id, req.params.id, currentPassword, password, {
        actor: req.user.username,
        exceptSid: isSelf ? null : req.sessionID,
      });
    } catch (err) {
      if (err.status === 401) {
        authMw.recordLoginFailure(req.user.username, req.ip);
        logger.warn('Rejected a password change with a wrong admin password.', { userId: req.user.id, ip: req.ip });
      }
      throw err;
    }
    authMw.clearLoginFailures(req.user.username, req.ip);
    if (isSelf) {
      // Drop the acting session's server-side row + clear its cookie so the
      // client must re-authenticate with the new password.
      req.session.destroy(() => {});
    }
    logger.info('Admin changed a password.', { actor: req.user.username, targetId: req.params.id, isSelf });
    res.json({ ok: true, signedOutAll: isSelf });
  })
);

router.delete(
  '/users/:id',
  requireRole('admin'),
  asyncHandler(async (req, res, next) => {
    authService.deleteUser(req.params.id, { actor: req.user.username });
    // The users.avatar row is gone with the user; drop any uploaded file too so
    // it isn't left orphaned on disk and still fetchable by its stable URL.
    await removeAvatarFiles(req.params.id);
    res.json({ ok: true });
  })
);

// Recovery path when a user loses both their authenticator and their backup
// codes - an admin can force-clear 2FA without knowing their password (same
// trust level as the admin password-reset above). The user re-enrolls fresh.
// Deliberately refuses to target the caller's own account: that would be a
// password-free way to strip your own 2FA that /api/account/totp/disable
// (which does re-check the password) exists specifically to prevent.
router.post(
  '/users/:id/totp/disable',
  requireRole('admin'),
  asyncHandler((req, res, next) => {
    if (req.params.id === req.user.id) {
      return res.status(400).json({ ok: false, error: "Use your own account's two-factor settings to turn it off." });
    }
    authService.adminDisableTotp(req.params.id, { actor: req.user.username });
    res.json({ ok: true });
  })
);

// ---- Unified mod browser (wizard "From mods" + per-server mods tab) ----
const modBrowser = require('../../services/modBrowser');
const loaderVersions = require('../../services/loaderVersions');

const MOD_LOADERS = ['fabric', 'forge', 'neoforge', 'quilt'];
// Plugin servers report 'paper' as their loader; the browser strips it for
// plugin searches server-side, but the schema must let it through.
// Cleanroom has builds of its own, and runs the mods of Forge.
const BUILD_LOADERS = [...MOD_LOADERS, 'cleanroom'];
const BROWSER_LOADERS = [...MOD_LOADERS, 'paper'];
const CONTENT_KINDS = ['mod', 'plugin', 'datapack', 'resourcepack'];

// Loader build versions to pin (fabric/quilt are MC-independent; neoforge/forge need mc).
router.get(
  '/loaders/versions',
  asyncHandler(async (req, res, next) => {
    const { loader, mc } = z
      .object({ loader: z.enum(BUILD_LOADERS), mc: z.string().trim().max(32).optional() })
      .parse({ loader: req.query.loader, mc: req.query.mc || undefined });
    res.json({ ok: true, ...(await loaderVersions.getBuilds(loader, mc)) });
  })
);

// Unified mod/plugin search across Modrinth / CurseForge, filtered to loader + MC.
router.get(
  '/mods/search',
  asyncHandler(async (req, res, next) => {
    const { q, platform, kind, loader, mc } = z
      .object({
        q: z.string().trim().max(120).default(''),
        platform: z.enum(['modrinth', 'curseforge', 'hangar', 'spiget']).default('modrinth'),
        kind: z.enum(CONTENT_KINDS).default('mod'),
        loader: z.enum(BROWSER_LOADERS).optional(),
        mc: z.string().trim().max(32).optional(),
      })
      .parse({
        q: req.query.q || '',
        platform: req.query.platform || undefined,
        kind: req.query.kind || undefined,
        loader: req.query.loader || undefined,
        mc: req.query.mc || undefined,
      });
    res.json({ ok: true, results: await modBrowser.search({ query: q, platform, kind, loader, mc }) });
  })
);

// What a mod browser shows before a search: the most downloaded content that fits.
router.get(
  '/mods/popular',
  asyncHandler(async (req, res) => {
    const what = z
      .object({
        platform: z.enum(['modrinth', 'curseforge']).default('modrinth'),
        kind: z.enum(CONTENT_KINDS).default('mod'),
        loader: z.enum(BROWSER_LOADERS).optional(),
        mc: z
          .string()
          .trim()
          .regex(/^[\w.+ -]{1,32}$/)
          .optional(),
      })
      .parse({
        platform: req.query.platform || undefined,
        kind: req.query.kind || undefined,
        loader: req.query.loader || undefined,
        mc: req.query.mc || undefined,
      });
    res.json({ ok: true, results: await popularContent.popular(what) });
  })
);

// A Modrinth collection for the wizard: judged against the picked loader + version.
router.post(
  '/mods/collection/preview',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        collection: collectionRef,
        offset: collectionOffset,
        loader: z.enum(MOD_LOADERS),
        mc: z.string().trim().min(1).max(32),
      })
      .parse(req.body);
    res.json({ ok: true, preview: await modCollections.previewForWizard(input) });
  })
);

// A mod's builds for the chosen loader + MC, newest first (for its version picker).
router.get(
  '/mods/versions',
  asyncHandler(async (req, res, next) => {
    const { platform, ref, kind, loader, mc } = z
      .object({
        platform: z.enum(['modrinth', 'curseforge', 'hangar', 'spiget']),
        ref: z.string().trim().min(1).max(200),
        kind: z.enum(CONTENT_KINDS).default('mod'),
        loader: z.enum(BROWSER_LOADERS).optional(),
        mc: z.string().trim().max(32).optional(),
      })
      .parse({
        platform: req.query.platform,
        ref: req.query.ref,
        kind: req.query.kind || undefined,
        loader: req.query.loader || undefined,
        mc: req.query.mc || undefined,
      });
    res.json({ ok: true, versions: await modBrowser.versions({ platform, ref, kind, loader, mc }) });
  })
);

// Required-dependency closure of the current selection ("added as dependency" rows).
router.post(
  '/mods/deps',
  asyncHandler(async (req, res, next) => {
    const { loader, mc, selection } = z
      .object({
        loader: z.enum(MOD_LOADERS),
        mc: z.string().trim().max(32).optional(),
        selection: z
          .array(
            z.object({
              platform: z.enum(['modrinth', 'curseforge', 'hangar', 'spiget']),
              ref: z.string().trim().min(1).max(200),
              versionId: z.string().trim().min(1).max(60),
            })
          )
          .max(100), // as many as /servers/from-mods takes
      })
      .parse(req.body);
    res.json({ ok: true, ...(await modBrowser.resolveDependencies({ loader, mc, selection })) });
  })
);

const fromModsSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().max(4000).optional(),
    icon: z.string().max(64).optional(),
    accent: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
    // 'paper' is accepted for the Auto-detect (solver) path, which can pick a
    // plugin loader; the browse UI only offers the four mod loaders.
    loader: z.enum([...BUILD_LOADERS, 'paper']),
    mcVersion: z.string().trim().min(1).max(32),
    loaderVersion: z.string().trim().max(40).optional(),
    mods: z
      .array(
        z.object({
          platform: z.enum(['modrinth', 'curseforge', 'hangar', 'spiget']),
          ref: z.string().trim().min(1).max(200),
          versionId: z.string().trim().min(1).max(60).optional(),
        })
      )
      .max(100)
      .default([]),
    heapMb: z.coerce.number().int().min(512).max(262144).optional(),
    containerMemoryMb: z.coerce.number().int().min(1024).max(524288).optional(),
    diskQuotaGb: optNum0(16384),
    ...newServerPortsSchema,
    env: z.record(z.string(), z.string()).optional(),
    ...dockerOverridesSchema,
  })
  .refine((v) => !v.containerMemoryMb || !v.heapMb || v.containerMemoryMb > v.heapMb, {
    message:
      'Container memory limit must be higher than the memory for Minecraft, or the server will be stopped for running out of memory.',
  });

// One-shot "create server from mods": create (no start) → install each mod
// pinned to its chosen build → start, all inside ONE task with real progress.
// Individual mod failures are tolerated and reported; the server still comes up.
router.post(
  '/servers/from-mods',
  asyncHandler((req, res, next) => {
    const input = fromModsSchema.parse(req.body);
    requireAdminForOverrides(req, input);
    const actor = req.user.username;
    const type = input.loader.toUpperCase(); // fabric → FABRIC, etc. (all valid TYPEs)
    const taskId = tasks.run(`Creating ${input.name} (${input.loader})…`, { actor }, async (t) => {
      const env = { ...(input.env || {}) };
      const envKey = loaderVersions.envKeyFor(input.loader);
      if (input.loaderVersion && envKey) env[envKey] = input.loaderVersion;
      t.step('Creating server…');
      const server = await servers.createServer(
        {
          name: input.name,
          description: input.description,
          icon: input.icon,
          accent: input.accent,
          type,
          mcVersion: input.mcVersion,
          env,
          heapMb: input.heapMb,
          containerMemoryMb: input.containerMemoryMb,
          diskQuotaGb: input.diskQuotaGb,
          ...newServerPorts(input),
          containerName: input.containerName,
          networkName: input.networkName,
          extraPorts: input.extraPorts,
          extraBinds: input.extraBinds,
        },
        { actor, start: false, onProgress: (s) => t.step(s) }
      );
      // Install mods BEFORE first boot so a loader server starts with them present.
      const failed =
        type === 'CLEANROOM'
          ? await require('../../services/cleanroom').installCompanions(server.id, {
              actor,
              step: (s) => t.step(s),
              chosen: input.mods.map((m) => m.ref),
            })
          : [];
      const companionsFailed = failed.length;
      for (let i = 0; i < input.mods.length; i += 1) {
        const m = input.mods[i];
        // With a versionId the build is pinned; without one (the solver path)
        // installFromUrl picks the newest build matching this server's loader+MC.
        const base =
          m.platform === 'curseforge'
            ? `https://www.curseforge.com/minecraft/mc-mods/${m.ref}`
            : m.platform === 'hangar'
              ? `https://hangar.papermc.io/p/${m.ref}` // owner segment is decorative
              : m.platform === 'spiget'
                ? `https://www.spigotmc.org/resources/${m.ref}`
                : `https://modrinth.com/mod/${m.ref}`;
        const url = m.versionId
          ? m.platform === 'curseforge'
            ? `${base}/files/${m.versionId}`
            : m.platform === 'hangar'
              ? `${base}/versions/${encodeURIComponent(m.versionId)}`
              : m.platform === 'spiget'
                ? `${base}?version=${m.versionId}`
                : `${base}/version/${m.versionId}`
          : base;
        t.step(`Installing mod ${i + 1}/${input.mods.length}: ${m.ref}…`);
        try {
          await mods.installFromUrl(server.id, url, { actor });
        } catch (err) {
          failed.push(`${m.ref} (${err.message})`);
          logger.warn('A mod failed to install during create-from-mods.', {
            serverId: server.id,
            mod: m.ref,
            platform: m.platform,
            err: serializeError(err, { includeStack: false }),
          });
        }
      }
      if (failed.length) {
        // The wizard's message is gone with the page change, so the history keeps it.
        const names = failed.map((entry) => entry.split(' (')[0]);
        eventsService.recordEvent({
          serverId: server.id,
          actor,
          type: 'mod-install-failed',
          summary: `Not installed while the server was created: ${names.join(', ')}. You can add ${names.length === 1 ? 'it' : 'them'} on the Mods tab.`,
          details: { failed },
        });
      }
      t.step('Starting server…');
      await servers.startServer(server.id, { actor });
      return {
        serverId: server.id,
        name: server.display_name,
        installed: input.mods.length - (failed.length - companionsFailed),
        total: input.mods.length,
        failed,
      };
    });
    res.status(202).json({ ok: true, taskId });
  })
);

// Server-less zip preview for the wizard's "create from zip" flow — same
// two-phase token contract as the per-server preview.
router.post(
  '/mods/zip-preview',
  zipImportUpload.single('file'),
  asyncHandler(async (req, res, next) => {
    if (!req.file) throw Object.assign(new Error('No file uploaded'), { status: 400 });
    let preview;
    try {
      preview = await contentZip.previewStandalone(req.file.path);
    } catch (err) {
      await fsp.rm(req.file.path, { force: true }).catch(() => {});
      throw err;
    }
    res.json({ ok: true, preview, uploadToken: req.file.filename });
  })
);

const fromZipSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().max(4000).optional(),
    icon: z.string().max(64).optional(),
    accent: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
    // 'paper' covers zips of plugins — the digester infers the kind.
    loader: z.enum([...MOD_LOADERS, 'paper']),
    mcVersion: z.string().trim().min(1).max(32),
    loaderVersion: z.string().trim().max(40).optional(),
    // Native-loader mode: the zip already contains a complete, installed
    // loader (a locally-prepared server pack) - the detected loader build is
    // used to pin the container instead of asking the user to type one.
    nativeLoader: z.coerce.boolean().optional(),
    uploadToken: zipTokenSchema,
    selections: z
      .array(z.union([z.coerce.number(), z.string().max(300)]))
      .max(1500)
      .optional(),
    applyOverrides: z.coerce.boolean().optional(),
    heapMb: z.coerce.number().int().min(512).max(262144).optional(),
    containerMemoryMb: z.coerce.number().int().min(1024).max(524288).optional(),
    diskQuotaGb: optNum0(16384),
    ...newServerPortsSchema,
    env: z.record(z.string(), z.string()).optional(),
    ...dockerOverridesSchema,
  })
  .refine((v) => !v.containerMemoryMb || !v.heapMb || v.containerMemoryMb > v.heapMb, {
    message:
      'Container memory limit must be higher than the memory for Minecraft, or the server will be stopped for running out of memory.',
  });

// What detectNativeLoader() may hand the create path: plain version tokens only.
const nativeLoaderSchema = z.object({
  loader: z
    .enum([...MOD_LOADERS, 'paper'])
    .nullable()
    .optional(),
  mcVersion: z
    .string()
    .regex(/^[A-Za-z0-9][\w.+-]{0,31}$/)
    .nullable()
    .optional(),
  loaderVersion: z
    .string()
    .regex(/^[A-Za-z0-9][\w.+-]{0,39}$/)
    .nullable()
    .optional(),
});

// One-shot "create server from an uploaded zip": create (no start) → bulk
// install the zip's mods → optional overrides → start, all inside ONE task.
// Same tolerance contract as from-mods: per-mod failures are reported, the
// server still comes up.
router.post(
  '/servers/from-zip',
  asyncHandler(async (req, res, next) => {
    const input = fromZipSchema.parse(req.body);
    requireAdminForOverrides(req, input);
    const zipPath = dataPath('tmp', input.uploadToken);
    if (!fs.existsSync(zipPath)) {
      return res.status(404).json({ ok: false, error: 'The uploaded zip expired. Upload it again.' });
    }
    const actor = req.user.username;
    const env = { ...(input.env || {}) };
    // Native-loader mode: reconcile the container to the loader that's already
    // installed inside the zip (detected server-side - the client's numbers are
    // never trusted for this) rather than requiring an explicit loader version.
    // itzg's start script then reuses the installed build instead of laying
    // down a fresh loader over the pack's files.
    let loader = input.loader;
    let mcVersion = input.mcVersion;
    let loaderVersion = input.loaderVersion;
    if (input.nativeLoader) {
      const native = await contentZip.detectNativeLoader(zipPath).catch(() => null);
      if (native) {
        // Detected from zip entry names, so hold them to the same shape the
        // typed fields get before they reach the env / DB.
        const detected = nativeLoaderSchema.safeParse(native);
        if (!detected.success) {
          throw Object.assign(
            new Error(
              'The loader inside this zip could not be read safely. Untick the native-loader option and pick the loader by hand.'
            ),
            { status: 422 }
          );
        }
        if (detected.data.loader) loader = detected.data.loader;
        if (detected.data.mcVersion) mcVersion = detected.data.mcVersion;
        if (detected.data.loaderVersion) loaderVersion = detected.data.loaderVersion;
      }
    }
    const type = loader.toUpperCase();
    const taskId = tasks.run(`Creating ${input.name} from zip…`, { actor }, async (t) => {
      try {
        const envKey = loader !== 'paper' ? loaderVersions.envKeyFor(loader) : null;
        if (loaderVersion && envKey) env[envKey] = loaderVersion;
        t.step('Creating server…');
        const server = await servers.createServer(
          {
            name: input.name,
            description: input.description,
            icon: input.icon,
            accent: input.accent,
            type,
            mcVersion,
            env,
            heapMb: input.heapMb,
            containerMemoryMb: input.containerMemoryMb,
            diskQuotaGb: input.diskQuotaGb,
            ...newServerPorts(input),
            containerName: input.containerName,
            networkName: input.networkName,
            extraPorts: input.extraPorts,
            extraBinds: input.extraBinds,
          },
          { actor, start: false, onProgress: (s) => t.step(s) }
        );
        // Install BEFORE first boot so the loader server starts with mods present.
        const report = await contentZip.importForServer(server.id, zipPath, {
          selections: input.selections || null,
          applyOverrides: Boolean(input.applyOverrides),
          actor,
          onStep: (s) => t.step(s),
        });
        t.step('Starting server…');
        await servers.startServer(server.id, { actor });
        return { serverId: server.id, name: server.display_name, report };
      } finally {
        await fsp.rm(zipPath, { force: true }).catch(() => {});
      }
    });
    res.status(202).json({ ok: true, taskId });
  })
);

/** A server as an answer has it. The admin settings (permissions.ADMIN_SETTINGS) only go to admins. */
function publicServer(s, user) {
  if (!s) return null;
  const { rcon_password_cipher, env_json, notes, env, ...rest } = s;
  if (user.role === 'admin') return rest;
  const { container_name, network_name, extra_ports_json, extra_binds_json, ...open } = rest;
  for (const key of permissions.ADMIN_SETTINGS) delete open[key];
  return open;
}

router.use(makeJsonErrorHandler('api', { fileTooLarge: 'That image is too large (max 16 MB).' }));

module.exports = router;
