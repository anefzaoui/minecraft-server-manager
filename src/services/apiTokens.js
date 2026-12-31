'use strict';

// Public API tokens (Bearer) for /api/v1, called "access keys" in the panel.
// Admin-generated, scopable, revocable, optionally time-limited. Two kinds:
//
//   - read (`["read"]`, the default): status, players and backup history of every
//     server, or of the picked ones.
//   - power (`["read","power"]`): the same, plus start, stop and restart, and only
//     ever for servers picked one by one. "Every server, including future ones" is
//     refused when such a key is made or changed, and mayPower() below refuses it
//     again when it is used.
//
// Storage is `api_tokens`
// (migration 015) - NOT `api_keys`, which is the outbound CurseForge key.
//
// Only the sha256 hash of the secret is stored. The token is 256-bit
// high-entropy, so a fast hash is the right choice here: it allows an indexed
// O(1) lookup by hash. bcrypt (used for USER PASSWORDS in services/auth.js)
// would force a full-table scan on every request and buys nothing against a
// value that cannot be guessed. The verify lookup below is a plain SQL equality
// on that hash, not a constant-time compare - acceptable because a fixed-length
// hex compare of a non-guessable digest is ~constant work and there is no
// per-candidate loop to time.

const crypto = require('node:crypto');
const nodePath = require('node:path');
const { nanoid } = require('nanoid');
const db = require('../db');
const httpError = require('../utils/httpError');
const { recordEvent } = require('../events');
const { generatePassword } = require('./secrets');
const { serializeError } = require('../utils/logSanitize');
const logger = require('../logger')(nodePath.basename(__filename));

const TOKEN_PREFIX = 'msm_';
const TOKEN_BYTES = 32; // 256-bit secret
const PREFIX_STORE_LEN = 12; // 'msm_' + 8 chars kept for display
const LAST_USED_THROTTLE_MS = 60_000;

/**
 * @typedef {{ all: boolean, serverIds: string[] }} ApiTokenScope
 * @typedef {{
 *   id: string, label: string, tokenPrefix: string, scope: ApiTokenScope,
 *   permissions: string[], createdAt: string, createdBy: string,
 *   lastUsedAt: string | null, expiresAt: string | null, revokedAt: string | null,
 *   status: 'active' | 'revoked' | 'expired'
 * }} PublicApiToken
 * @typedef {{ ok: true, token: PublicApiToken, scope: ApiTokenScope, permissions: string[] }} VerifiedApiToken
 */

/**
 * @param {string} plaintext
 * @returns {string} sha256 hex digest
 */
function hashToken(plaintext) {
  return crypto.createHash('sha256').update(String(plaintext)).digest('hex');
}

/** Parse a stored timestamp to epoch ms. Accepts the SQLite `datetime('now')`
 *  "YYYY-MM-DD HH:MM:SS" (UTC, no marker) form AND the ISO-8601 "…T…Z" value
 *  the UI sends for an expiry; a naive `T` vs space compare would rank one
 *  always above the other and make expiries never fire. */
function sqlTimeToMs(ts) {
  const s = String(ts);
  return Date.parse(/^\d{4}-\d{2}-\d{2} /.test(s) ? s.replace(' ', 'T') + 'Z' : s);
}

/** True when an absolute expiry has passed. Fails closed: a value that does
 *  not parse counts as expired, so a malformed row can never disable expiry. */
function isExpired(expiresAt) {
  if (!expiresAt) return false;
  const ms = sqlTimeToMs(expiresAt);
  if (!Number.isFinite(ms)) return true;
  return ms <= Date.now();
}

/**
 * Shape a DB row for callers. Never includes `token_hash`.
 * @param {Record<string, any>} row
 * @returns {PublicApiToken}
 */
function toPublic(row) {
  const expired = isExpired(row.expires_at);
  return {
    id: row.id,
    label: row.label,
    tokenPrefix: row.token_prefix,
    scope: {
      all: Boolean(row.scope_all),
      serverIds: safeJsonArray(row.scope_server_ids_json),
    },
    permissions: safeJsonArray(row.permissions_json),
    createdAt: row.created_at,
    createdBy: row.created_by,
    lastUsedAt: row.last_used_at || null,
    expiresAt: row.expires_at || null,
    revokedAt: row.revoked_at || null,
    status: row.revoked_at ? 'revoked' : expired ? 'expired' : 'active',
  };
}

/** @returns {string[]} */
function safeJsonArray(json) {
  try {
    const v = JSON.parse(json || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/**
 * What a key may do and where, in the form it is stored. The one place that
 * decides which combinations exist.
 * @param {{ power?: boolean, scopeAll?: boolean, serverIds?: string[] }} spec
 */
function grantFor({ power = false, scopeAll = false, serverIds = [] }) {
  const ids = scopeAll ? [] : [...new Set(serverIds)];
  if (power && (scopeAll || ids.length === 0)) {
    throw httpError(400, 'A key that can start and stop servers needs the servers picked one by one.');
  }
  return { ids, permissions: power ? ['read', 'power'] : ['read'] };
}

/** "It can start, stop, and restart 2 servers." for history. */
function grantSentence({ ids, permissions }, scopeAll) {
  const where = scopeAll ? 'every server' : `${ids.length} server${ids.length === 1 ? '' : 's'}`;
  return permissions.includes('power') ? `It can start, stop, and restart ${where}.` : `It can only read ${where}.`;
}

/**
 * Mint a new token. The plaintext `token` is returned exactly once here and
 * never stored or logged.
 * @param {{ label: string, power?: boolean, scopeAll?: boolean, serverIds?: string[], expiresAt?: string | null }} spec
 * @param {{ actor: string }} ctx
 * @returns {PublicApiToken & { token: string }}
 */
function createToken({ label, power = false, scopeAll = false, serverIds = [], expiresAt = null }, { actor }) {
  const grant = grantFor({ power, scopeAll, serverIds });
  const { ids, permissions } = grant;
  const secret = TOKEN_PREFIX + generatePassword(TOKEN_BYTES);
  const id = `pat_${nanoid(8)}`;
  db.run(
    `INSERT INTO api_tokens
       (id, label, token_hash, token_prefix, scope_all, scope_server_ids_json, permissions_json, created_by, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    label,
    hashToken(secret),
    secret.slice(0, PREFIX_STORE_LEN),
    scopeAll ? 1 : 0,
    JSON.stringify(ids),
    JSON.stringify(permissions),
    actor,
    expiresAt || null
  );
  recordEvent({
    actor,
    type: 'api-token-created',
    summary: `Public API token "${label}" created. ${grantSentence(grant, scopeAll)}`,
    details: { tokenId: id, permissions, scopeAll: Boolean(scopeAll), serverIds: ids, serverCount: ids.length },
  });
  logger.info('Created an API token.', {
    tokenId: id,
    permissions,
    scopeAll: Boolean(scopeAll),
    serverCount: ids.length,
    actor,
  });
  const row = db.get('SELECT * FROM api_tokens WHERE id = ?', id);
  return { ...toPublic(row), token: secret };
}

/**
 * Change what an existing key may do and where. The secret, the name and the
 * expiry stay. Only a key that still works can be changed.
 * @param {string} id
 * @param {{ power?: boolean, scopeAll?: boolean, serverIds?: string[] }} spec
 * @param {{ actor: string }} ctx
 * @returns {PublicApiToken}
 */
function updateGrant(id, { power = false, scopeAll = false, serverIds = [] }, { actor }) {
  const row = db.get('SELECT * FROM api_tokens WHERE id = ?', id);
  if (!row || toPublic(row).status !== 'active') {
    throw httpError(404, 'That key no longer works, so it cannot be changed. Make a new one.');
  }
  const grant = grantFor({ power, scopeAll, serverIds });
  db.run(
    'UPDATE api_tokens SET permissions_json = ?, scope_all = ?, scope_server_ids_json = ? WHERE id = ?',
    JSON.stringify(grant.permissions),
    scopeAll ? 1 : 0,
    JSON.stringify(grant.ids),
    id
  );
  recordEvent({
    actor,
    type: 'api-token-changed',
    summary: `Public API token "${row.label}" changed. ${grantSentence(grant, scopeAll)}`,
    details: { tokenId: id, permissions: grant.permissions, scopeAll: Boolean(scopeAll), serverIds: grant.ids },
  });
  logger.info('Changed what an API token may do.', {
    tokenId: id,
    permissions: grant.permissions,
    scopeAll: Boolean(scopeAll),
    serverCount: grant.ids.length,
    actor,
  });
  return toPublic(db.get('SELECT * FROM api_tokens WHERE id = ?', id));
}

/** @returns {PublicApiToken[]} newest first */
function listTokens() {
  return db.all('SELECT * FROM api_tokens ORDER BY created_at DESC').map(toPublic);
}

/**
 * Soft-revoke a token. Throws a 404-tagged error when the id is unknown or the
 * token is already revoked.
 * @param {string} id
 * @param {{ actor: string }} ctx
 */
function revokeToken(id, { actor }) {
  const res = db.run("UPDATE api_tokens SET revoked_at = datetime('now') WHERE id = ? AND revoked_at IS NULL", id);
  if (Number(res.changes) === 0) {
    throw Object.assign(new Error('API token not found'), { status: 404 });
  }
  recordEvent({ actor, type: 'api-token-revoked', summary: 'Public API token revoked.', details: { tokenId: id } });
  logger.info('Revoked an API token.', { tokenId: id, actor });
}

/**
 * Look a presented Bearer value up by hash and check it is live.
 * @param {unknown} plaintext
 * @returns {null | VerifiedApiToken | { ok: false, reason: 'revoked' | 'expired' }}
 */
function verifyToken(plaintext) {
  if (typeof plaintext !== 'string' || !plaintext) return null;
  const row = db.get('SELECT * FROM api_tokens WHERE token_hash = ?', hashToken(plaintext));
  if (!row) return null;
  if (row.revoked_at) return { ok: false, reason: 'revoked' };
  if (isExpired(row.expires_at)) return { ok: false, reason: 'expired' };
  const pub = toPublic(row);
  return { ok: true, token: pub, scope: pub.scope, permissions: pub.permissions };
}

/**
 * Record that a token was just used. Throttled to at most one write per minute
 * per token and swallows its own errors - a failed bookkeeping write must never
 * fail the request.
 * @param {string} id
 * @param {string | null} currentLastUsedAt  the value from the verified token
 */
function touchLastUsed(id, currentLastUsedAt) {
  if (currentLastUsedAt) {
    const age = Date.now() - sqlTimeToMs(currentLastUsedAt);
    if (Number.isFinite(age) && age < LAST_USED_THROTTLE_MS) return;
  }
  try {
    db.run("UPDATE api_tokens SET last_used_at = datetime('now') WHERE id = ?", id);
  } catch (err) {
    logger.debug('Could not update API token last-used timestamp.', {
      tokenId: id,
      err: serializeError(err, { includeStack: false }),
    });
  }
}

/**
 * @param {ApiTokenScope | null | undefined} scope
 * @param {string} serverId
 * @returns {boolean}
 */
function scopeAllowsServer(scope, serverId) {
  return Boolean(scope) && (scope.all || scope.serverIds.includes(serverId));
}

/**
 * May this key start, stop and restart the server? Only with the permission AND
 * the server named in its list: an "every server" scope never counts here, even
 * if a row says both.
 * @param {{ permissions: string[], scope: ApiTokenScope }} token
 * @param {string} serverId
 */
function mayPower(token, serverId) {
  return token.permissions.includes('power') && !token.scope.all && token.scope.serverIds.includes(serverId);
}

module.exports = {
  createToken,
  updateGrant,
  listTokens,
  revokeToken,
  verifyToken,
  touchLastUsed,
  scopeAllowsServer,
  mayPower,
};
