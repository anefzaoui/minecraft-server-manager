'use strict';

// Addresses for the signed-in live map. The map runs in a closed-off frame that
// has no session, so /map/<id>/frame, which checks the session, sends the frame on
// to /map-view/<token>/. A token is random, short-lived, and good for one session
// and one server. The page around the frame keeps it alive while it is open.
//
// The session and the right to see the server are looked up on every request, so
// signing out, or losing the right, ends the map at once.

const crypto = require('node:crypto');
const db = require('../db');
const authService = require('../services/auth');
const permissions = require('../services/permissions');

/** Without a word from the page around it, a token ends after this long. The page speaks up once a minute. */
const TTL_MS = 3 * 60 * 1000;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** @typedef {{ token: string, sid: string, userId: any, serverId: string, expiresAt: number }} Frame */
/** @type {Map<string, Frame>} */
const frames = new Map();

/** @param {Frame} frame */
const alive = (frame) => frame.expiresAt > Date.now();

function find(sid, serverId) {
  for (const f of frames.values()) if (f.sid === sid && f.serverId === serverId && alive(f)) return f;
  return null;
}

/**
 * The token for a session's view of a server's map: the one it has, or a new one.
 * The caller has checked that the user may see the server.
 * @param {{ sid: string, userId: any, serverId: string }} who
 * @returns {string}
 */
function open({ sid, userId, serverId }) {
  for (const f of frames.values()) if (!alive(f)) frames.delete(f.token);
  let frame = find(sid, serverId);
  if (!frame || frame.userId !== userId) {
    frame = { token: crypto.randomBytes(32).toString('base64url'), sid, userId, serverId, expiresAt: 0 };
    frames.set(frame.token, frame);
  }
  frame.expiresAt = Date.now() + TTL_MS;
  return frame.token;
}

/**
 * Keep a session's view of a map alive.
 * @returns {boolean} false when it has ended, so the frame needs a new address
 */
function renew(sid, serverId) {
  const frame = find(sid, serverId);
  if (!frame) return false;
  frame.expiresAt = Date.now() + TTL_MS;
  return true;
}

/**
 * The server a token shows, when its session still stands and may still see it.
 * @param {unknown} token
 * @returns {string | null}
 */
function serverFor(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const frame = frames.get(token);
  if (!frame) return null;
  const session = alive(frame) && db.get('SELECT user_id, expires_at FROM sessions WHERE sid = ?', frame.sid);
  const user =
    session && Date.parse(session.expires_at) > Date.now() && String(session.user_id) === String(frame.userId)
      ? authService.getUser(frame.userId)
      : null;
  if (!user) {
    frames.delete(token);
    return null;
  }
  return permissions.can(user, frame.serverId, 'view') ? frame.serverId : null;
}

module.exports = { open, renew, serverFor, TTL_MS };
