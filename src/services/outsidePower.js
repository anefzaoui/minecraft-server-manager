'use strict';

// Power actions asked for from outside the panel: an API key (/api/v1) or a
// Discord member (integrations/discordBot). Neither is a panel user, so none of
// the panel's role and per-server checks ran for them. The rules live here once:
//
//   1. only start, stop and restart. Never kill, rebuild or delete.
//   2. a low budget per actor, taken before anything else, so guessing server
//      names costs the same as acting.
//   3. a server the actor doesn't cover answers exactly like one that doesn't
//      exist.
//   4. the request goes into the server's history before anything happens, with
//      the actor's name, and so does its failure.
//   5. the action itself is the panel's own service function: same lock, same
//      port checks, same crash handling.

const config = require('../config');
const httpError = require('../utils/httpError');
const { recordEvent } = require('../events');
const servers = require('./servers');
const tasks = require('./tasks');
const logger = require('../logger')(require('node:path').basename(__filename));

/** @typedef {'start' | 'stop' | 'restart'} PowerAction */

/** @type {Record<PowerAction, { title: string, asked: string, refused: string, failed: string }>} */
const ACTIONS = {
  start: {
    title: 'Starting',
    asked: 'Start asked for',
    refused: 'The start was refused because another action was running on this server.',
    failed: 'The start that was asked for did not work.',
  },
  stop: {
    title: 'Stopping',
    asked: 'Stop asked for',
    refused: 'The stop was refused because another action was running on this server.',
    failed: 'The stop that was asked for did not work.',
  },
  restart: {
    title: 'Restarting',
    asked: 'Restart asked for',
    refused: 'The restart was refused because another action was running on this server.',
    failed: 'The restart that was asked for did not work.',
  },
};
const ACTION_NAMES = /** @type {PowerAction[]} */ (Object.keys(ACTIONS));

const WINDOW_MS = 60_000;
/** @type {Map<string, { startedAt: number, count: number }>} */
const turns = new Map();

/**
 * Take one turn from an actor's budget for this minute, or throw a 429 that
 * says how long to wait (`retryAfterSec`).
 * @param {string} key    who is asking, e.g. `key:pat_x` or `discord:123`
 * @param {number} [limit]  turns per minute; 0 = no limit
 */
function takeTurn(key, limit = config.rateLimit.outsidePowerPerMin) {
  if (!limit) return;
  const now = Date.now();
  let turn = turns.get(key);
  if (!turn || now - turn.startedAt >= WINDOW_MS) {
    // Drop finished windows as new ones open, so the map stays as small as the
    // number of actors of the last minute.
    for (const [k, t] of turns) if (now - t.startedAt >= WINDOW_MS) turns.delete(k);
    turn = { startedAt: now, count: 0 };
    turns.set(key, turn);
  }
  turn.count += 1;
  if (turn.count <= limit) return;
  const retryAfterSec = Math.max(1, Math.ceil((turn.startedAt + WINDOW_MS - now) / 1000));
  throw Object.assign(
    httpError(
      429,
      `That is too many requests in a short time. Try again in ${retryAfterSec} second${retryAfterSec === 1 ? '' : 's'}.`
    ),
    { retryAfterSec }
  );
}

/**
 * Start, stop or restart a server for somebody outside the panel. Resolves with
 * the server's row afterwards; rejects with an error whose `status` says why. A
 * message below 500 is written here and safe to pass on; from 500 up it is not.
 * @param {object} request
 * @param {string} request.action
 * @param {string} request.serverId
 * @param {string} request.actor      the name history shows, e.g. `API key "Home"`
 * @param {string} request.via        how it arrived, as history words it: 'with an API key', 'from Discord'
 * @param {string} request.turnKey    who the budget belongs to
 * @param {(serverId: string) => boolean} request.covers   may this actor see and use the server? Asked again on every call
 * @param {() => void} [request.assertMayAct]  throws when the actor sees the server but may not act on it
 * @param {Record<string, unknown>} [request.details]  ids for the history entry, never a secret
 */
async function requestPower({ action, serverId, actor, via, turnKey, covers, assertMayAct, details = {} }) {
  if (!ACTION_NAMES.includes(/** @type {PowerAction} */ (action))) {
    throw httpError(400, 'Only start, stop, and restart can be asked for.');
  }
  const words = ACTIONS[/** @type {PowerAction} */ (action)];
  takeTurn(turnKey);

  const server = servers.getServer(serverId);
  if (!server || covers(serverId) !== true) {
    logger.debug('Refused an outside power action on a server that is missing or not covered.', { action, actor });
    throw httpError(404, 'Server not found.');
  }
  if (assertMayAct) assertMayAct();

  recordEvent({
    serverId,
    actor,
    type: 'outside-power',
    summary: `${words.asked} ${via}.`,
    details: { action, ...details },
  });
  logger.info('Accepted a power action from outside the panel.', { serverId, action, actor });

  try {
    await tasks.track(`${words.title} ${server.display_name}…`, { serverId, actor }, () =>
      servers[/** @type {'startServer' | 'stopServer' | 'restartServer'} */ (`${action}Server`)](serverId, { actor })
    );
  } catch (err) {
    const busy = Boolean(err && err.code === 'BUSY');
    recordEvent({
      serverId,
      actor,
      type: 'outside-power-failed',
      summary: busy ? words.refused : words.failed,
      details: { action, ...details },
    });
    if (busy) {
      throw Object.assign(
        httpError(409, 'Another action is already running on this server. Try again when it has finished.'),
        { code: 'BUSY' }
      );
    }
    if (err && err.code === 'PORT_TAKEN') {
      throw httpError(
        409,
        'The port of this server is in use by something else, so it cannot start. Somebody with access to the panel can pick another port.'
      );
    }
    // Everything else becomes a 502, which callers answer with a general sentence.
    // Even the panel's own messages can name what only its admins may know, like
    // a custom container name, so none of them goes out as it is.
    throw Object.assign(new Error(err && err.message ? err.message : String(err)), { status: 502, cause: err });
  }
  return servers.getServer(serverId) || server;
}

module.exports = { ACTION_NAMES, requestPower, takeTurn, _turns: turns };
