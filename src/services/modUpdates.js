'use strict';

// Several mod updates in one go: all of them on a server first, then one restart.

const path = require('node:path');
const logger = require('../logger')(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');
const mods = require('./mods');
const servers = require('./servers');
const tasks = require('./tasks');

// Applying a mod update only swaps the jar on disk; the running JVM keeps the
// old classes until the server restarts. Restart only when it's actually up -
// a stopped server picks the new jars up on its next start.
const MOD_RESTART_STATES = new Set(['running', 'starting', 'unhealthy', 'stalled']);
async function restartAfterModUpdate(serverId, actor) {
  const server = servers.getServer(serverId);
  if (!server || !MOD_RESTART_STATES.has(server.status)) return false;
  await servers.restartServer(serverId, { actor });
  return true;
}

/**
 * Update the mods that wait on one server, then restart it once. A restart that fails is
 * an answer (`restartError`), not a throw: by then the new files are in place.
 * @param {string} serverId
 * @param {(mod: any) => boolean} wanted which of the waiting ones
 * @param {{ actor: string, step: (label: string) => void }} opts
 */
async function updateWaiting(serverId, wanted, { actor, step }) {
  const rows = mods.waitingUpdates(await mods.listContent(serverId)).filter(wanted);
  const updated = [];
  const failed = [];
  for (const row of rows) {
    step(`Updating ${row.name}…`);
    try {
      const r = await mods.applyOverlayUpdate(serverId, { file: undefined, contentId: row.id }, { actor });
      updated.push({ id: row.id, name: r.name, version: r.version });
    } catch (err) {
      failed.push({ id: row.id, name: row.name, error: err.message });
    }
  }
  if (!updated.length) return { updated, failed, restarted: false, restartError: null };
  step('Restarting server…');
  try {
    return { updated, failed, restarted: await restartAfterModUpdate(serverId, actor), restartError: null };
  } catch (err) {
    logger.warn('Could not restart a server after updating its mods.', { serverId, err: serializeError(err) });
    return { updated, failed, restarted: false, restartError: err.message };
  }
}

/**
 * The same on several servers, one after the other, so they are never all down at once.
 * What goes wrong on one server doesn't stop the next. Each server's part is a task of its
 * own as well: whoever looks at that server sees it, and joining can't start it meanwhile.
 * @param {{ id: string, name: string, contentIds: string[] }[]} list
 * @param {{ actor: string, task: { step: Function, progress: Function } }} opts
 */
async function updateOnServers(list, { actor, task }) {
  const results = [];
  for (const [i, { id, name, contentIds }] of list.entries()) {
    const step = (label) => {
      task.step(`${name}: ${label}`);
      task.progress(i, list.length);
    };
    step('Looking at its mods…');
    try {
      const one = await tasks.track(
        `Updating mods on ${name}…`,
        { serverId: id, actor, changesFiles: true, part: true },
        (t) =>
          updateWaiting(id, (mod) => contentIds.includes(mod.id), {
            actor,
            step: (label) => {
              t.step(label);
              step(label);
            },
          })
      );
      results.push({ serverId: id, server: name, ...one });
    } catch (err) {
      logger.warn('Could not finish the mod updates on a server.', { serverId: id, err: serializeError(err) });
      results.push({
        serverId: id,
        server: name,
        updated: [],
        failed: [],
        restarted: false,
        restartError: null,
        error: err.message,
      });
    }
  }
  return { results };
}

module.exports = { restartAfterModUpdate, updateWaiting, updateOnServers };
