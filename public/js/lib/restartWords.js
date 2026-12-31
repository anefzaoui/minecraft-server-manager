// What an update means for the people on a server right now, in words for a question.

import { liveNow, people } from './playing.js';

const UP = new Set(['running', 'starting', 'unhealthy', 'stalled']);

/**
 * @param {{ status: string, players?: { online: number } | null } | null} live from /api/servers/live, null when it
 *   gave no answer
 * @param {string} [when] ends the sentence "The server restarts …"
 * @returns {string} '' for a server that is off
 */
export function restartWords(live, when = 'now') {
  if (!live) return `If the server is running, it restarts ${when}.`;
  if (!UP.has(live.status)) return '';
  const online = live.players?.online;
  const playing = online > 0 ? ` ${people(online)}` : online === 0 ? ' Nobody is playing.' : '';
  return `The server restarts ${when}.${playing}`;
}

/** The same for a server by its ID, as it is at this moment. */
export const askRestartWords = async (serverId, when) => restartWords(await liveNow(serverId), when);
