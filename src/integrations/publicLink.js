'use strict';

// A public address a server's owner can switch on: /<somewhere>/<slug>. The
// status page and the public map are both one of these. Stored in the
// `integrations` table; the slug is the only thing exposed, so config_json is
// plain (nothing secret here).

const httpError = require('../utils/httpError');
const db = require('../db');

const SLUG_RE = /^[a-z0-9-]{3,40}$/;

/**
 * @param {{ kind: string, noun: string, pathFor: (slug: string) => string }} options
 *   kind: the `integrations.kind` value. noun: what messages call it, as in "page address".
 *   pathFor: the public path of a slug.
 */
function createPublicLink({ kind, noun, pathFor }) {
  /** @param {string} serverId */
  function get(serverId) {
    const r = db.get('SELECT * FROM integrations WHERE server_id = ? AND kind = ?', serverId, kind);
    const cfg = r ? JSON.parse(r.config_json || '{}') : {};
    return {
      enabled: Boolean(r && r.enabled),
      slug: cfg.slug || null,
      path: cfg.slug ? pathFor(cfg.slug) : null,
    };
  }

  /**
   * @param {string} serverId
   * @param {{ enabled: boolean, slug?: string | null }} input
   */
  function set(serverId, { enabled, slug }) {
    // Switching off never needs a slug - keep the stored one so switching it on
    // again restores the same address.
    if (!enabled && !slug) {
      const existing = get(serverId);
      db.run(
        `INSERT INTO integrations (server_id, kind, enabled, config_json, updated_at)
         VALUES (?, ?, 0, ?, datetime('now'))
         ON CONFLICT(server_id, kind) DO UPDATE SET enabled = 0, updated_at = excluded.updated_at`,
        serverId,
        kind,
        JSON.stringify({ slug: existing.slug || null })
      );
      return get(serverId);
    }
    if (!slug || !SLUG_RE.test(slug))
      throw httpError(400, `The ${noun} address must be 3 to 40 lowercase letters, numbers, or dashes.`);
    const clash = db
      .all('SELECT server_id, config_json FROM integrations WHERE kind = ?', kind)
      .find((r) => r.server_id !== serverId && JSON.parse(r.config_json || '{}').slug === slug);
    if (clash) throw httpError(409, `That ${noun} address is already in use by another server.`);

    db.run(
      `INSERT INTO integrations (server_id, kind, enabled, config_json, updated_at)
       VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT(server_id, kind) DO UPDATE SET
         enabled = excluded.enabled, config_json = excluded.config_json, updated_at = excluded.updated_at`,
      serverId,
      kind,
      enabled ? 1 : 0,
      JSON.stringify({ slug })
    );
    return get(serverId);
  }

  /**
   * The server behind a switched-on address, or null.
   * @param {unknown} slug
   * @returns {string | null}
   */
  function findBySlug(slug) {
    if (!SLUG_RE.test(String(slug))) return null;
    const r = db
      .all('SELECT server_id, config_json FROM integrations WHERE kind = ? AND enabled = 1', kind)
      .find((row) => JSON.parse(row.config_json || '{}').slug === slug);
    return r ? r.server_id : null;
  }

  return { get, set, findBySlug };
}

module.exports = { createPublicLink, SLUG_RE };
