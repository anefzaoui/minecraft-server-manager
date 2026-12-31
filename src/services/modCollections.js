// @ts-nocheck - dynamic HTTP-JSON interop with Modrinth (incremental typing).
'use strict';

// Mods from a public Modrinth collection: what is in it, what of that fits a
// server (or the loader + Minecraft version picked in the wizard), what else it
// needs, and installing the picked ones through the normal install path.
//
// A collection is a plain list of project ids, up to 1024 of them and of any
// kind (mods, plugins, datapacks, but also modpacks, shaders, resource packs).
// It is read one page at a time: whether a project has a build for this exact
// loader + version takes one request per project, and Modrinth allows 300 a minute.

const path = require('node:path');
const httpError = require('../utils/httpError');
const { recordEvent } = require('../events');
const { loaderAccepts } = require('../utils/loaderCompat');
const modrinth = require('./modrinthApi');
const { PLUGIN_LOADERS } = require('./modIdentify');
const logger = require('../logger')(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');

/** How many projects of a collection one page shows, and one install takes. */
const PAGE_SIZE = 100;
const MAX_DEPS = 100; // dependencies one page may pull in on top
const LOOKUPS_AT_ONCE = 6;
const BUILDS_FOR_PICKER = 15;
const LOADER_NAMES = { fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge', quilt: 'Quilt', paper: 'Paper' };
const GAME_ONLY = new Set(['client_only', 'singleplayer_only']);

/** The collection id in a pasted link or bare id, or null. */
function parseCollectionRef(input) {
  const text = String(input || '').trim();
  const link = /^(?:https?:\/\/)?(?:www\.)?modrinth\.com\/collection\/([0-9A-Za-z]{8})(?:[/?#].*)?$/.exec(text);
  if (link) return link[1];
  return /^[0-9A-Za-z]{8}$/.test(text) ? text : null;
}

/**
 * A Modrinth call that fails says so, instead of reading as a fault of the panel.
 * 424 (a service this needs has failed) and not 502: the JSON error handler hides
 * the text of every 5xx.
 */
async function reach(promise) {
  try {
    return await promise;
  } catch (err) {
    if (err.status && err.status < 500) throw err;
    logger.debug('Modrinth could not be reached for a collection.', {
      err: serializeError(err, { includeStack: false }),
    });
    throw httpError(
      424,
      err.status
        ? err.message
        : "Modrinth can't be reached right now. Check the panel's internet connection and try again in a minute."
    );
  }
}

async function readCollection(input) {
  const id = parseCollectionRef(input);
  if (!id) {
    throw httpError(400, 'Paste a Modrinth collection link, like https://modrinth.com/collection/AbCd1234.');
  }
  try {
    return await reach(modrinth.getCollection(id));
  } catch (err) {
    if (err.status !== 404) throw err;
    throw httpError(
      404,
      'Modrinth shows no collection there. It may be private, empty, or deleted. If it is yours, set it to public on Modrinth and check the link.'
    );
  }
}

/** Run fn over items, a few at a time, keeping their order. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** A name two sites (or a file name) would agree on: "Jade 🔍 [Fabric]", "jade fabric" and "Jade" are the same. */
function plainName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\[[^\]]*\]|\([^)]*\)/g, '')
    .replace(/[\s_-]+(fabric|forge|neoforge|quilt|paper|spigot|bukkit)\s*$/, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

// ---- What the mods have to fit --------------------------------------------

/** What a server has, by three ways to recognise it. Each maps to whether it is turned on. */
const nothingInstalled = () => ({ ids: new Map(), files: new Map(), names: new Map() });

/** A server as an install target, with everything that is on it already. */
async function serverTarget(serverId) {
  const mods = require('./mods');
  const server = require('./servers').getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  const resolved = await require('../integrations/invites').resolvedMcVersion(server);
  const installed = nothingInstalled();
  // A pack mod being left out is still there until the next start, and gone after it.
  const leaving = new Set();
  const add = (item) => {
    const on = item.enabled !== false && !leaving.has(item.file);
    // With two copies, one of them turned on is enough.
    const note = (map, key) => map.set(key, map.get(key) || on);
    if (item.platform === 'modrinth' && item.projectId) note(installed.ids, String(item.projectId));
    note(installed.files, item.file);
    // A mod from elsewhere (a CurseForge pack, an upload) has no Modrinth id to
    // compare, and a second copy of a mod can keep a server from starting.
    if (plainName(item.name)) note(installed.names, plainName(item.name));
  };
  for (const item of await mods.listContent(serverId)) {
    if (item.leavingOut) leaving.add(item.file);
    if (!item.missing) add(item);
  }
  // Mods a pack brought are recognised by their content, not by a panel record.
  if (mods.isPackServer(server) || server.pack) {
    for (const item of await require('./compat').inventory(serverId)) add(item);
  }
  return {
    server,
    kind: mods.contentKindOf(server),
    loader: mods.loaderOf(server),
    type: server.type,
    mc: resolved === 'LATEST' || resolved === 'SNAPSHOT' ? undefined : resolved,
    installed,
  };
}

/** The wizard's target: a loader and version, nothing installed yet. */
function plannedTarget({ loader, mc }) {
  return { server: null, kind: 'mod', loader, mc, installed: nothingInstalled() };
}

function targetLabel(target) {
  // PURPUR → Purpur: plugin servers are named after what they run, not after a loader.
  const loader =
    target.kind === 'plugin' ? target.type[0] + target.type.slice(1).toLowerCase() : LOADER_NAMES[target.loader];
  return [loader, target.mc && `Minecraft ${target.mc}`].filter(Boolean).join(' on ') || 'this server';
}

// ---- One project against the target ----------------------------------------

/** 'mod' | 'plugin' | 'datapack' when this project is something the target runs, else the reason it isn't. */
function kindFor(project, target) {
  if (project.project_type === 'modpack')
    return { reason: 'A modpack runs as its own server. Create one from the Modpacks page.' };
  if (project.project_type === 'shader') return { reason: "Shaders only run in the player's game." };
  if (project.project_type === 'resourcepack')
    return { reason: "Resource packs belong in the player's game, not on the server." };

  const loaders = (project.loaders || []).map((l) => String(l).toLowerCase());
  const isPlugin = loaders.some((l) => PLUGIN_LOADERS.has(l));
  if (target.kind === 'plugin' && isPlugin) return { kind: 'plugin' };
  if (target.kind === 'mod' && target.loader && loaderAccepts(target.loader, loaders)) return { kind: 'mod' };
  if (loaders.includes('datapack')) return { kind: 'datapack' };

  const modLoaders = loaders.filter((l) => LOADER_NAMES[l] && l !== 'paper').map((l) => LOADER_NAMES[l]);
  if (target.kind === 'plugin') return { reason: 'This is a mod, and this server runs plugins.' };
  if (!target.loader) {
    return target.type === 'VANILLA'
      ? { reason: 'A Vanilla server runs datapacks, but no mods or plugins.' }
      : { reason: "The panel can't tell this server's mod loader yet. Start the server once, then try again." };
  }
  if (modLoaders.length)
    return { reason: `Made for ${modLoaders.join(', ')}, not for ${LOADER_NAMES[target.loader]}.` };
  if (isPlugin) return { reason: 'This is a plugin, and this server runs mods.' };
  return { reason: `Not made for ${LOADER_NAMES[target.loader]}.` };
}

/** Whether a build only runs in the player's game, by its own label or the project's older one. */
function onlyInGame(version, project) {
  const own = version.environment || null;
  if (own && own !== 'unknown') return GAME_ONLY.has(own);
  return project.server_side === 'unsupported';
}

/**
 * Judge one project: state 'ready' (with the build to install), 'installed',
 * 'blocked' (with the reason) or 'unchecked' (Modrinth didn't answer).
 * needed: another mod depends on it, so a label that says "client only" is not
 * a reason to leave it out.
 * asking: shared by one round of lookups; stopped once Modrinth refuses or hangs.
 */
async function judge(projectId, project, target, { needed = false, builds = false, asking = {} } = {}) {
  if (!project) {
    return {
      projectId,
      slug: projectId,
      name: 'Unknown project',
      iconUrl: null,
      state: 'blocked',
      reason: 'No longer on Modrinth.',
      requires: [],
    };
  }
  const item = {
    projectId,
    slug: project.slug || projectId,
    name: project.title || project.slug || projectId,
    description: project.description || '',
    iconUrl: project.icon_url || null,
    requires: [],
  };
  const { ids, names, files } = target.installed;
  const name = plainName(item.name);
  // off: it is there, but the server doesn't load it.
  if (ids.has(projectId)) return { ...item, state: 'installed', off: !ids.get(projectId) && !names.get(name) };

  const { kind, reason } = kindFor(project, target);
  if (!kind) return { ...item, state: 'blocked', reason };
  item.kind = kind;
  if (kind !== 'datapack' && names.has(name)) return { ...item, state: 'installed', off: !names.get(name) };

  const label = kind === 'datapack' ? `Minecraft ${target.mc || 'versions this server runs'}` : targetLabel(target);
  const noBuild = { ...item, state: 'blocked', reason: `No version for ${label}.` };
  // The project lists every Minecraft version it ever had a build for: a version
  // that isn't there needs no request of its own.
  if (target.mc && Array.isArray(project.game_versions) && !project.game_versions.includes(target.mc)) return noBuild;

  const gameOnly = {
    ...item,
    state: 'blocked',
    gameOnly: true,
    reason: "Only runs in the player's game, so the server doesn't need it.",
  };
  const everywhere = Array.isArray(project.environment) ? project.environment : [];
  // Nor does a project whose every build is for the player's game.
  if (kind === 'mod' && !needed && everywhere.length && everywhere.every((e) => GAME_ONLY.has(e))) return gameOnly;

  const noAnswer = {
    ...item,
    state: 'unchecked',
    reason: 'Modrinth did not answer for this one. Try again in a minute.',
  };
  if (asking.stopped) return noAnswer;

  let versions;
  try {
    versions = await modrinth.getVersions(projectId, {
      // Plugin builds carry any of several tags, so those are sorted out below.
      loader: { mod: target.loader, datapack: 'datapack' }[kind],
      mcVersion: target.mc,
    });
  } catch (err) {
    // Refused for asking too much (429), or no answer at all: the next ones would
    // fare the same, and each could take 15 seconds to find out.
    if (!err.status || err.status === 429) asking.stopped = true;
    logger.debug('A project of a collection could not be checked.', {
      projectId,
      err: serializeError(err, { includeStack: false }),
    });
    return noAnswer;
  }
  const mods = require('./mods');
  versions = mods.buildsForKind(versions, kind, target.type);
  const version = versions[0];
  const file = version && mods.pickDownloadFile(version, kind);
  if (!file) return noBuild;
  if (files.has(file.filename)) return { ...item, state: 'installed', off: !files.get(file.filename) };
  if (kind === 'mod' && !needed && onlyInGame(version, project)) return gameOnly;
  return {
    ...item,
    state: 'ready',
    versionId: version.id,
    version: version.version_number,
    size: Number(file.size) || 0,
    requires: [
      ...new Set(
        (version.dependencies || [])
          .filter((d) => d.dependency_type === 'required' && d.project_id && d.project_id !== projectId)
          .map((d) => String(d.project_id))
      ),
    ],
    ...(builds
      ? {
          builds: versions.slice(0, BUILDS_FOR_PICKER).map((v) => ({
            versionId: v.id,
            name: v.name || v.version_number,
            versionNumber: v.version_number,
            versionType: v.version_type || 'release',
          })),
        }
      : {}),
    build: { version, file }, // for the installer; never sent to the browser
  };
}

/**
 * Judge projects and everything they need, level by level.
 * @returns {Promise<{items: object[], deps: Map<string, object>}>} items in the
 *   order asked for; deps holds the needed projects that aren't among them.
 */
async function judgeAll(ids, target, { builds = false } = {}) {
  const projects = await reach(modrinth.getProjectsBulk(ids));
  const asking = { stopped: false };
  const items = await mapLimit(ids, LOOKUPS_AT_ONCE, (id) => judge(id, projects[id], target, { builds, asking }));
  const byId = new Map(items.map((i) => [i.projectId, i]));
  const deps = new Map();
  let level = items;
  while (level.length && !asking.stopped) {
    const wanted = [...new Set(level.flatMap((i) => i.requires))].filter((id) => {
      // A mod left out as "only for the player's game" comes back when a picked one needs it.
      const known = byId.get(id);
      return !deps.has(id) && (!known || known.state === 'blocked');
    });
    const room = wanted.slice(0, Math.max(0, MAX_DEPS - deps.size));
    if (!room.length) break;
    let found = {};
    try {
      found = await modrinth.getProjectsBulk(room);
    } catch (err) {
      logger.debug('The dependencies of a collection could not be looked up.', {
        count: room.length,
        err: serializeError(err, { includeStack: false }),
      });
      break; // whatever needs them reads as not checked below
    }
    level = await mapLimit(room, LOOKUPS_AT_ONCE, (id) =>
      judge(id, found[id], target, { needed: true, builds, asking })
    );
    for (const dep of level) deps.set(dep.projectId, dep);
  }
  return { items, deps };
}

/**
 * Take back "ready" from anything whose required dependency can't be had: a mod
 * without the library it needs stops the server from starting.
 */
function blockUnmetNeeds(items, deps) {
  const all = new Map([...items.map((i) => [i.projectId, i]), ...deps]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of [...items, ...deps.values()]) {
      if (item.state !== 'ready') continue;
      for (const id of item.requires) {
        const need = all.get(id);
        if (need && (need.state === 'ready' || (need.state === 'installed' && !need.off))) continue;
        // Still "only for the player's game": the lookups ended before it was judged as a needed one.
        const unchecked = !need || need.state === 'unchecked' || need.gameOnly;
        item.state = unchecked ? 'unchecked' : 'blocked';
        item.reason = unchecked
          ? 'Something this one needs could not be checked. Try again in a minute.'
          : need.off
            ? `Needs ${need.name}, which is turned off on this server. Turn it on first.`
            : `Needs ${need.name}, which can't be installed here: ${lowerFirst(need.reason)}`;
        changed = true;
        break;
      }
    }
  }
}

/** "No version for…" → "no version for…", but "Needs Create" inside a sentence keeps its name. */
const lowerFirst = (s) =>
  String(s || '').replace(/^(No|Only|Made|This|Not|Needs|A|The|Something)\b/, (w) => w.toLowerCase());

const forBrowser = ({ build: _build, gameOnly: _gameOnly, ...item }) => item;

async function review(input, offset, target, { builds = false } = {}) {
  const collection = await readCollection(input);
  const start = Math.min(offset, Math.max(0, collection.projects.length - 1));
  const ids = collection.projects.slice(start, start + PAGE_SIZE);
  const { items, deps } = await judgeAll(ids, target, { builds });
  blockUnmetNeeds(items, deps);
  return {
    collection: {
      id: collection.id,
      name: collection.name,
      iconUrl: collection.iconUrl,
      total: collection.projects.length,
    },
    offset: start,
    pageSize: PAGE_SIZE,
    label: targetLabel(target),
    items: items.map(forBrowser),
    deps: [...deps.values()].map(forBrowser),
  };
}

/** What a collection holds and what of it fits this server. */
async function previewForServer(serverId, { collection, offset = 0 }) {
  return review(collection, offset, await serverTarget(serverId));
}

/** The same for a server that doesn't exist yet: the wizard's loader + version. */
async function previewForWizard({ collection, offset = 0, loader, mc }) {
  return review(collection, offset, plannedTarget({ loader, mc }), { builds: true });
}

// ---- Install ----------------------------------------------------------------

/**
 * Install picked projects of a collection, each after what it needs. One that
 * fails is reported and the rest go on, except those that need it.
 * @returns {Promise<{installed: {name, version, dependency}[], failed: {name, reason}[]}>}
 */
async function installForServer(
  serverId,
  { collection: ref, projects },
  { actor = 'system', onStep, onProgress } = {}
) {
  onStep?.('Reading the collection…');
  const collection = await readCollection(ref);
  const inCollection = new Set(collection.projects);
  const picked = [...new Set(projects)].filter((id) => inCollection.has(id)).slice(0, PAGE_SIZE);
  if (!picked.length) {
    throw httpError(409, 'None of these mods are in the collection any more. Open it again to see what it holds now.');
  }

  onStep?.(`Finding the right version of ${picked.length} ${picked.length === 1 ? 'mod' : 'mods'}…`);
  const target = await serverTarget(serverId);
  const { items, deps } = await judgeAll(picked, target);
  blockUnmetNeeds(items, deps);
  // A needed project wins over the same project judged as a pick (it may have been
  // left out there as "only for the player's game").
  const all = new Map([...items.map((i) => [i.projectId, i]), ...deps]);

  const queue = [];
  const seen = new Set();
  const visit = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    const item = all.get(id);
    if (!item || item.state !== 'ready') return;
    item.requires.forEach(visit);
    queue.push(item);
  };
  picked.forEach(visit);

  const report = { installed: [], failed: [] };
  for (const item of items) {
    if (item.state === 'blocked' || item.state === 'unchecked') {
      if (!queue.some((q) => q.projectId === item.projectId))
        report.failed.push({ name: item.name, reason: item.reason });
    }
  }

  // The whole set is checked against the disk quota before the first download, so
  // it isn't found out halfway through. Each file is checked again as it lands.
  const bytes = queue.reduce((sum, item) => sum + item.size, 0);
  if (queue.length) require('../storage/indexer').assertUnderQuota(target.server, bytes);

  const mods = require('./mods');
  const pickedIds = new Set(picked);
  const notInstalled = new Map(); // projectId -> name
  for (let i = 0; i < queue.length; i += 1) {
    const item = queue[i];
    onStep?.(`Installing ${i + 1} of ${queue.length}: ${item.name}…`);
    onProgress?.(i, queue.length);
    const lost = item.requires.find((id) => notInstalled.has(id));
    if (lost) {
      notInstalled.set(item.projectId, item.name);
      report.failed.push({
        name: item.name,
        reason: `Left out because ${notInstalled.get(lost)}, which it needs, failed.`,
      });
      continue;
    }
    const { version, file } = item.build;
    try {
      await mods.installResolved(
        serverId,
        {
          downloadUrl: file.url,
          kind: item.kind,
          meta: {
            category: item.kind,
            platform: 'modrinth',
            projectId: item.projectId,
            fileId: version.id,
            name: item.name,
            filename: file.filename,
            version: version.version_number,
            iconUrl: item.iconUrl,
            mcVersions: version.game_versions,
            loaders: version.loaders,
            expectedHashes: file.hashes || {},
          },
        },
        { actor }
      );
      report.installed.push({
        name: item.name,
        version: version.version_number,
        dependency: !pickedIds.has(item.projectId),
      });
    } catch (err) {
      notInstalled.set(item.projectId, item.name);
      report.failed.push({
        name: item.name,
        reason: err.status ? err.message : 'The download did not finish. Try again.',
      });
      logger.warn('A mod of a collection could not be installed.', {
        serverId,
        projectId: item.projectId,
        err: serializeError(err, { includeStack: false }),
      });
    }
  }

  recordEvent({
    serverId,
    actor,
    type: 'mod-installed',
    summary: `Modrinth collection "${collection.name}": ${report.installed.length} installed, ${report.failed.length} not installed.`,
    details: {
      collectionId: collection.id,
      installed: report.installed.length,
      failed: report.failed.slice(0, PAGE_SIZE),
    },
  });
  return report;
}

module.exports = {
  parseCollectionRef,
  previewForServer,
  previewForWizard,
  installForServer,
  // What is on a server already, also for automatic mod updates (updates/contentTargets.js).
  serverTarget,
  plainName,
  PAGE_SIZE,
};
