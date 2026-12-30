'use strict';

// "Popular on Modrinth / CurseForge": the most downloaded modpacks, mods or
// plugins, for the pages that have nothing to show before a search. Kept in
// memory, since the lists hardly move within hours, and asked for once however
// many people open the page together. When a platform can't be reached the answer
// is an empty list and the page stays as it is without one.

const path = require('node:path');
const modrinth = require('./modrinthApi');
const curseforge = require('./curseforgeApi');
const apiKeys = require('./apiKeys');
const modBrowser = require('./modBrowser');
const logger = require('../logger')(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');

const FRESH_MS = 3 * 60 * 60 * 1000;
const RETRY_MS = 60 * 1000; // after a failure, before the platform is asked again
const MAX_LISTS = 100; // one per platform + kind + loader + version looked at
const HOW_MANY = 20;

/** @typedef {{platform: string, ref: string, name: string, iconUrl: string|null, downloads: number, description: string, projectId: string}} PopularItem */

/** @type {Map<string, {items: PopularItem[], askAgainAt: number, asking: Promise<PopularItem[]>|null}>} */
const lists = new Map();

/** @returns {Promise<PopularItem[]>} */
async function ask({ platform, kind, loader, mc }) {
  const mcVersion = modBrowser.normMc(mc);
  const loaderFilter = modBrowser.effectiveLoader(kind, loader);
  const search = { kind, loader: loaderFilter, mcVersion, limit: HOW_MANY };
  if (platform === 'curseforge') {
    const hits = await curseforge.search({ ...search, sort: 'downloads' });
    return hits.map(modBrowser.fromCurseforge);
  }
  // What only runs in the player's game is no use to a server, and would fill most of the list.
  const hits = await modrinth.search({ ...search, index: 'downloads', forServer: true });
  return hits.map(modBrowser.fromModrinth);
}

/**
 * The most downloaded content of a kind, best first; empty when there is
 * nothing to show (platform unreachable, no CurseForge key).
 * @param {{platform?: string, kind: string, loader?: string, mc?: string}} what
 * @returns {Promise<PopularItem[]>}
 */
async function popular({ platform = 'modrinth', kind, loader, mc }) {
  if (platform === 'curseforge' && !apiKeys.getKey('curseforge')) return [];
  const key = JSON.stringify([platform, kind, loader || '', mc || '']);
  let list = lists.get(key);
  if (list && list.asking) return list.asking;
  if (list && Date.now() < list.askAgainAt) return list.items;

  if (!list) {
    list = { items: [], askAgainAt: 0, asking: null };
    // Oldest first out: a Map keeps insertion order.
    if (lists.size >= MAX_LISTS) lists.delete(/** @type {string} */ (lists.keys().next().value));
    lists.set(key, list);
  }
  const entry = list;
  entry.asking = ask({ platform, kind, loader, mc })
    .then((items) => {
      entry.items = items;
      entry.askAgainAt = Date.now() + FRESH_MS;
      return items;
    })
    .catch((err) => {
      // An older list is still a good list; without one the page shows nothing.
      entry.askAgainAt = Date.now() + RETRY_MS;
      logger.debug('A list of popular content could not be loaded.', {
        platform,
        kind,
        err: serializeError(err, { includeStack: false }),
      });
      return entry.items;
    })
    .finally(() => {
      entry.asking = null;
    });
  return entry.asking;
}

/** Forget every list (tests). */
function clear() {
  lists.clear();
}

module.exports = { popular, clear };
