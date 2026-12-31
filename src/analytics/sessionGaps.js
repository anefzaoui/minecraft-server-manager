// @ts-nocheck - dynamic Docker interop; not yet under checkJs (incremental typing).
'use strict';

// Play sessions whose end the panel didn't see: the computer lost power, or
// players left while the panel itself was off. Without this they stay open, and
// a player from months ago is "online" with a session that grows every day.

const db = require('../db');
const containers = require('../docker/containers');
const { cleanText } = require('../utils/ansi');
const { parsePlayerList } = require('../utils/rconList');

/** Milliseconds of a time the panel or Docker wrote, or NaN for none (Docker's year 1). */
function ms(time) {
  if (!time) return NaN;
  const text = String(time);
  const value = Date.parse(text.includes('T') ? text : `${text.replace(' ', 'T')}Z`); // SQLite's datetime() is UTC
  return value > 0 ? value : NaN;
}

const openSessions = (serverId) =>
  db.all('SELECT id, player, started_at FROM player_sessions WHERE server_id = ? AND ended_at IS NULL', serverId);

const end = (id, time) =>
  db.run('UPDATE player_sessions SET ended_at = ? WHERE id = ?', new Date(time).toISOString(), id);

/** Servers that have somebody "online" according to their sessions. */
function serversWithOpenSessions() {
  return db.all('SELECT DISTINCT server_id AS id FROM player_sessions WHERE ended_at IS NULL').map((r) => r.id);
}

/**
 * End the sessions of runs that are over: at the first stop the history or
 * Docker knows after they began, or, with no trace of one, at the player's last
 * sign of life. Sessions of the run that is up now are left alone. Throws when
 * Docker can't be asked.
 * @param {string} serverId
 * @returns {Promise<number>} how many sessions it ended
 */
async function closeEndedRuns(serverId) {
  if (!openSessions(serverId).length) return 0;
  const info = await containers.inspectStatus(serverId);
  const runBegan = ms(info.startedAt);
  let closed = 0;
  // Read again: a player may have left while Docker answered.
  for (const session of openSessions(serverId)) {
    const began = ms(session.started_at);
    if (runBegan && began >= runBegan) continue;
    const stop = db.get(
      `SELECT MIN(created_at) AS at FROM events
       WHERE server_id = ? AND type IN ('stopped', 'crashed', 'killed', 'asleep') AND created_at >= ?`,
      serverId,
      new Date(began).toISOString().slice(0, 19).replace('T', ' ')
    );
    const ends = [ms(stop.at), ms(info.finishedAt), runBegan].filter((time) => time >= began);
    end(session.id, ends.length ? Math.min(...ends) : lastSeen(serverId, session.player, began));
    closed += 1;
  }
  return closed;
}

function lastSeen(serverId, player, began) {
  const last = db.get('SELECT MAX(ts) AS ts FROM player_events WHERE server_id = ? AND player = ?', serverId, player);
  return Math.max(began, ms(last.ts) || began);
}

/**
 * The panel was off while this server ran on. Ask who is there: end the
 * sessions of players who left meanwhile, and open one for players who came.
 * A list with names the panel never saw join (a nickname plugin) is not trusted.
 * @param {string} serverId
 * @returns {Promise<boolean>} false when the server couldn't be asked yet
 */
async function matchOnlinePlayers(serverId, now = Date.now()) {
  const { stdout, exitCode } = await containers.execCaptureChecked(serverId, ['rcon-cli', 'list']);
  if (exitCode) return false;
  const list = parsePlayerList(cleanText(stdout));
  if (!list || list.names.length !== list.online) return true;
  const known = (name) => db.get('SELECT 1 FROM player_events WHERE server_id = ? AND player = ?', serverId, name);
  if (!list.names.every(known)) return true;

  const online = new Set(list.names);
  for (const session of openSessions(serverId)) {
    // Whoever joined since the question was asked isn't in the answer.
    if (online.delete(session.player) || ms(session.started_at) >= now) continue;
    end(session.id, now);
  }
  for (const name of online) {
    db.run(
      'INSERT OR IGNORE INTO player_sessions (server_id, player, started_at) VALUES (?, ?, ?)',
      serverId,
      name,
      new Date(now).toISOString()
    );
  }
  return true;
}

module.exports = { serversWithOpenSessions, closeEndedRuns, matchOnlinePlayers };
