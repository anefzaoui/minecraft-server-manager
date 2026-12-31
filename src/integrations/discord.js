// @ts-nocheck - dynamic Docker/NBT/HTTP-JSON interop; not yet under checkJs (incremental typing).
'use strict';

// Discord webhook notifications (MP6, webhook mode only - no bot).
// The webhook URL is a secret and lives encrypted in integrations.config_cipher;
// per-event toggles live in plain config_json. Delivery is fire-and-forget:
// a broken webhook must never break panel operations.

const path = require('node:path');
const httpError = require('../utils/httpError');
const db = require('../db');
const secrets = require('../services/secrets');
const settings = require('../services/settings');
const logger = require('../logger')(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');
const { makeFailureThrottle } = require('../logger');

const bridgeThrottle = makeFailureThrottle();

const KIND = 'discord-webhook';

const DEFAULT_EVENTS = {
  lifecycle: true,
  crashes: true,
  backups: true,
  updates: true,
  players: true,
  alerts: true, // OOM, stalled boot, failed scheduled task, quota stop, unhealthy
};

const WEBHOOK_RE = /^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//;

// Embed accent color per notification kind (decimal RGB, matches panel palette).
const COLORS = {
  crash: 0xe5484d, // red
  start: 0x3fa62b, // green
  stop: 0x8b8f98, // grey
  backup: 0x3b82f6, // blue
  update: 0xe99417, // gold
  player: 0x21a7ab, // teal
  alert: 0xe5484d, // red - something needs a human
};

// History event type → [notification kind, toggle category]
const EVENT_MAP = {
  started: ['start', 'lifecycle'],
  stopped: ['stop', 'lifecycle'],
  asleep: ['stop', 'lifecycle'],
  crashed: ['crash', 'crashes'],
  'crash-loop': ['crash', 'crashes'],
  'backup-created': ['backup', 'backups'],
  'backup-restored': ['backup', 'backups'],
  'update-applied': ['update', 'updates'],
  'update-rolled-back': ['update', 'updates'],
  'update-failed': ['update', 'updates'],
  'auto-update-skipped': ['update', 'updates'],
  'player-ban': ['player', 'players'],
  'player-kick': ['player', 'players'],
  // Things that silently left a server broken before nothing forwarded them.
  oom: ['alert', 'alerts'],
  unhealthy: ['alert', 'alerts'],
  'startup-stalled': ['alert', 'alerts'],
  'stop-failed': ['alert', 'alerts'],
  'schedule-failed': ['alert', 'alerts'],
  'quota-exceeded': ['alert', 'alerts'],
  'offline-after-restart': ['alert', 'alerts'],
  // A port change that could not even put the server back, and a crash restart
  // that gave up: both leave the server down. (A port change the server was
  // put back from is 'port-change-reverted': not an alert.)
  'port-change-failed': ['alert', 'alerts'],
  'auto-restart-gave-up': ['alert', 'alerts'],
  // A sleeping server that a join can't start: players are locked out until someone looks.
  'wake-failed': ['alert', 'alerts'],
  'wake-paused': ['alert', 'alerts'],
  // An automatic update failed and so did putting the server back.
  'auto-update-failed': ['alert', 'alerts'],
  'crash-report': ['crash', 'crashes'],
};

function row(serverId) {
  return db.get('SELECT * FROM integrations WHERE server_id = ? AND kind = ?', serverId, KIND);
}

/**
 * Masked, UI-safe view of the config. Never returns the webhook URL. The id in it, which
 * tells an editor which webhook is stored, is left out for whoever can't edit it.
 */
function getConfig(serverId, { canEdit = true } = {}) {
  const r = row(serverId);
  const cfg = r ? JSON.parse(r.config_json || '{}') : {};
  return {
    enabled: Boolean(r && r.enabled),
    hasWebhook: Boolean(r && r.config_cipher),
    webhookMasked: r && r.config_cipher ? (canEdit ? maskWebhook(webhookUrl(serverId)) : MASKED_WEBHOOK) : null,
    events: { ...DEFAULT_EVENTS, ...(cfg.events || {}) },
  };
}

/** Decrypted webhook URL (internal use only - never expose over HTTP). */
function webhookUrl(serverId) {
  const r = row(serverId);
  if (!r || !r.config_cipher) return null;
  try {
    return JSON.parse(secrets.decrypt(r.config_cipher)).webhookUrl || null;
  } catch {
    return null; // SESSION_SECRET changed - treat as unset
  }
}

const MASKED_WEBHOOK = 'https://discord.com/api/webhooks/••••••••';

function maskWebhook(url) {
  if (!url) return null;
  // Keep scheme/host/webhook id, hide the token entirely.
  const m = /^(https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/\d+)\//.exec(url);
  return m ? `${m[1]}/••••••••` : MASKED_WEBHOOK;
}

/**
 * Upsert the config. webhookUrl: undefined = keep current, '' or null = clear,
 * string = validate + encrypt. events merges over the stored toggles.
 */
function setConfig(serverId, { enabled, webhookUrl: url, events } = {}) {
  const existing = row(serverId);
  const cfg = existing ? JSON.parse(existing.config_json || '{}') : {};
  const nextEvents = { ...DEFAULT_EVENTS, ...(cfg.events || {}), ...(events || {}) };

  let cipher = existing ? existing.config_cipher : null;
  if (url !== undefined) {
    if (url === null || url === '') {
      cipher = null;
    } else {
      if (!WEBHOOK_RE.test(url))
        throw httpError(400, 'The webhook URL must start with https://discord.com/api/webhooks/.');
      cipher = secrets.encrypt(JSON.stringify({ webhookUrl: url }));
    }
  }

  db.run(
    `INSERT INTO integrations (server_id, kind, enabled, config_cipher, config_json, updated_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(server_id, kind) DO UPDATE SET
       enabled = excluded.enabled, config_cipher = excluded.config_cipher,
       config_json = excluded.config_json, updated_at = excluded.updated_at`,
    serverId,
    KIND,
    (enabled === undefined ? Boolean(existing && existing.enabled) : Boolean(enabled)) ? 1 : 0,
    cipher,
    JSON.stringify({ events: nextEvents })
  );
  return getConfig(serverId);
}

/** Send a test embed so the user can confirm the webhook works. Throws on failure. */
async function testWebhook(serverId) {
  const url = webhookUrl(serverId);
  if (!url) throw httpError(400, 'No webhook URL is saved for this server yet.');
  const server = db.get('SELECT display_name FROM servers WHERE id = ?', serverId);
  const res = await post(
    url,
    buildEmbed('start', {
      title: 'Minecraft Server Manager test notification',
      description: `Webhook is wired up for **${server ? server.display_name : serverId}**. You will receive the event types you enabled.`,
    })
  );
  if (!res.ok) throw httpError(502, 'Discord rejected the request. Check that the webhook URL is correct.');
  return { ok: true };
}

/**
 * Send a notification if the integration is enabled and has a webhook.
 * Never throws; the same failure is logged at most once per hour per server.
 */
async function notify(serverId, kind, payload = {}) {
  const r = row(serverId);
  if (!r || !r.enabled || !r.config_cipher) return false;
  const url = webhookUrl(serverId);
  if (!url) return false;
  try {
    const res = await post(url, buildEmbed(kind, payload));
    if (!res.ok) throw new Error(`Discord HTTP ${res.status}`);
    return true;
  } catch (err) {
    logThrottled(serverId, err);
    return false;
  }
}

function buildEmbed(kind, { title, description, fields } = {}) {
  return {
    username: 'Minecraft Server Manager',
    embeds: [
      {
        title: title || 'Server event',
        description: description || undefined,
        color: COLORS[kind] || COLORS.stop,
        fields: (fields || []).slice(0, 10).map((f) => ({
          name: String(f.name).slice(0, 256),
          value: String(f.value).slice(0, 1024),
          inline: f.inline !== false,
        })),
        timestamp: new Date().toISOString(),
        footer: { text: 'Minecraft Server Manager' },
      },
    ],
  };
}

function post(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
}

// One log line per server, reason and hour: a dead webhook must not spam the panel log,
// and a new reason (first a timeout, then a deleted webhook) must not go unsaid.
const lastErrorLog = new Map(); // serverId -> { reason, at }
function logThrottled(serverId, err) {
  const last = lastErrorLog.get(serverId);
  const reason = String(err.message);
  if (last && last.reason === reason && Date.now() - last.at < 60 * 60 * 1000) return;
  lastErrorLog.set(serverId, { reason, at: Date.now() });
  logger.warn('Could not deliver a Discord notification.', {
    serverId,
    err: serializeError(err, { includeStack: false }),
  });
}

// ---------------------------------------------------------------------------
// Event bridge: polls the events table (the single source of truth for panel
// history) and forwards mapped rows to Discord. Polling instead of hooking
// recordEvent keeps this module fully decoupled from every event producer.

let pollTimer = null;
let polling = false;
let lastSeenId = 0;
let persistedMark = 0; // last value written to settings; avoids redundant writes
// When a deliverable row fails to send, we hold the high-water mark at the row
// before it and retry on later polls - a transient network blip must not
// silently drop an OOM / unhealthy / stop-failed alert. Bounded so a
// permanently-dead webhook can't wedge the queue for every server forever.
let retryId = 0;
let retryCount = 0;
const MAX_DELIVERY_RETRIES = 4;

// The high-water mark is persisted so a panel restart doesn't silently skip
// alerts (OOM, crash, stop-failed) raised while it was down. But a long outage
// must not dump hours of stale history into the channel on boot, so replay is
// clamped to this window.
const MARK_KEY = 'discord_bridge_last_seen_id';
const REPLAY_WINDOW_HOURS = 2;

function persistMark() {
  if (lastSeenId === persistedMark) return;
  try {
    settings.set(MARK_KEY, lastSeenId);
    persistedMark = lastSeenId;
  } catch (err) {
    logger.debug('Could not persist the Discord bridge high-water mark.', {
      err: serializeError(err, { includeStack: false }),
    });
  }
}

function initialMark() {
  const maxId = db.get('SELECT COALESCE(MAX(id), 0) AS id FROM events')?.id || 0;
  const stored = Number(settings.get(MARK_KEY, 0)) || 0;
  // First run / never persisted: start at the tip, exactly as before.
  if (!stored) return maxId;
  // Don't replay further back than the window: find the newest event that is
  // already too old to replay and never look before it.
  const cutoff =
    db.get(
      `SELECT COALESCE(MAX(id), 0) AS id FROM events WHERE created_at < datetime('now', ?)`,
      `-${REPLAY_WINDOW_HOURS} hours`
    )?.id || 0;
  const from = Math.max(stored, cutoff);
  if (from < maxId) {
    logger.info('Discord bridge resuming after restart; replaying undelivered events.', {
      fromEventId: from,
      throughEventId: maxId,
    });
  }
  return Math.min(from, maxId);
}

function startEventBridge({ intervalMs = 15000 } = {}) {
  if (pollTimer) return;
  lastSeenId = initialMark();
  persistedMark = lastSeenId;
  pollTimer = setInterval(() => {
    // Re-entrancy guard: a poll that outruns the interval (slow-but-responsive
    // webhook) must not start a second concurrent pass - two passes would read
    // the same lastSeenId, re-deliver the same rows, and stomp the retry state.
    if (polling) return;
    polling = true;
    pollOnce()
      .then(() => bridgeThrottle.ok(logger.info, 'The Discord event bridge recovered.'))
      .catch((err) =>
        bridgeThrottle.fail(logger.warn, 'A Discord event bridge poll failed.', {
          err: serializeError(err, { includeStack: false }),
        })
      )
      .finally(() => {
        polling = false;
      });
  }, intervalMs);
  if (pollTimer.unref) pollTimer.unref();
  logger.debug('Started the Discord event bridge.', { intervalMs });
}

function stopEventBridge() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

async function pollOnce() {
  const rows = db.all('SELECT * FROM events WHERE id > ? ORDER BY id LIMIT 100', lastSeenId);
  if (!rows.length) return;

  // Batch-load per-server configs and display names once per poll instead of
  // re-querying the DB for every row (up to 100 events can fan out to a single
  // server, and config row lookups dominate the poll's DB cost).
  const integRows = db.all('SELECT * FROM integrations WHERE kind = ?', KIND);
  const integById = new Map(integRows.map((r) => [r.server_id, r]));
  const nameRows = db.all('SELECT id, display_name FROM servers WHERE deleted_at IS NULL');
  const nameById = new Map(nameRows.map((r) => [r.id, r.display_name]));
  const cfgFor = (serverId) => {
    const r = integById.get(serverId);
    const cfg = r ? JSON.parse(r.config_json || '{}') : {};
    return {
      enabled: Boolean(r && r.enabled),
      hasWebhook: Boolean(r && r.config_cipher),
      events: { ...DEFAULT_EVENTS, ...(cfg.events || {}) },
    };
  };

  for (const evt of rows) {
    const mapped = EVENT_MAP[evt.type];
    const cfg = mapped && evt.server_id ? cfgFor(evt.server_id) : null;
    const deliverable = Boolean(cfg && cfg.enabled && cfg.hasWebhook && cfg.events[mapped[1]]);

    if (deliverable) {
      const [kind] = mapped;
      const serverName = nameById.get(evt.server_id) || evt.server_id;
      const ok = await notify(evt.server_id, kind, {
        title: titleFor(evt.type),
        description: evt.summary,
        fields: [
          { name: 'Server', value: serverName },
          { name: 'By', value: evt.actor || 'system' },
        ],
      });
      if (!ok) {
        retryCount = retryId === evt.id ? retryCount + 1 : 1;
        retryId = evt.id;
        if (retryCount < MAX_DELIVERY_RETRIES) {
          persistMark(); // keep whatever we did deliver before this row
          return; // hold the mark here; retry next poll
        }
        logger.warn('Gave up forwarding an event to Discord after repeated delivery failures.', {
          eventId: evt.id,
          attempts: retryCount,
        });
      }
    }

    lastSeenId = evt.id;
    if (retryId) {
      retryId = 0;
      retryCount = 0;
    }
  }
  persistMark();
}

function titleFor(type) {
  const map = {
    started: 'Server started',
    stopped: 'Server stopped',
    asleep: 'Server went to sleep',
    crashed: 'Server crashed',
    'crash-loop': 'Crash loop detected',
    'backup-created': 'Backup created',
    'backup-restored': 'Backup restored',
    'update-applied': 'Update applied',
    'update-rolled-back': 'Update rolled back',
    'update-failed': 'Update failed',
    'auto-update-skipped': 'Update skipped',
    'player-ban': 'Player banned',
    'player-kick': 'Player kicked',
    oom: 'Out of memory',
    unhealthy: 'Server unhealthy',
    'startup-stalled': 'Startup stalled',
    'stop-failed': 'Stop failed',
    'schedule-failed': 'Scheduled task failed',
    'quota-exceeded': 'Disk quota exceeded',
    'offline-after-restart': 'Offline after panel restart',
    'port-change-failed': 'Port change left the server down',
    'auto-restart-gave-up': 'Gave up restarting after a crash',
    'wake-failed': 'Joining cannot wake the server',
    'wake-paused': 'Joining does not wake the server for now',
    'auto-update-failed': 'An update left the server down',
    'crash-report': 'New crash report',
  };
  return map[type] || type;
}

module.exports = {
  getConfig,
  setConfig,
  testWebhook,
  notify,
  startEventBridge,
  stopEventBridge,
  WEBHOOK_RE,
  EVENT_MAP, // exported for tests
  // Exported for tests: drive one poll cycle / resolve the boot mark deterministically.
  _pollOnce: pollOnce,
  _initialMark: initialMark,
  _MARK_KEY: MARK_KEY,
};
