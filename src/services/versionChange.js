'use strict';

// Which Minecraft versions an existing server can move to, and what moving to
// one would mean: the questions behind the Change Version button (#132).
// Applying the change is versionUpgrade.js, which asks assertCanMove here again.
//
// One rule can't be overridden: a world never goes to an older version, because
// Minecraft can't load it there. Everything else (early builds, mods that have
// not caught up) is the person's own choice, once they have been told.

const httpError = require('../utils/httpError');
const { serializeError } = require('../utils/logSanitize');
const logger = require('../logger')(require('node:path').basename(__filename));
const compat = require('./compat');
const loaderVersions = require('./loaderVersions');
const mojang = require('./mojang');
const { pickJavaTag } = require('./javaMatrix');
const versionPins = require('./versionPins');
const { installedMc, worldMc, hasWorld, followsNewest, compareMc, FIXED_MC } = require('./installedVersion');

/** @typedef {import('./installedVersion').VersionedServer & { env: Record<string, string>, java_tag?: string }} Server */

const SNAPSHOT_TYPES = new Set(['VANILLA', 'FABRIC', 'QUILT']);
const NO_MC_TYPES = new Set(['LIMBO', 'NANOLIMBO']);
// Versions whose builds are looked at one by one for an "early build" note.
const MAX_CHANNEL_PROBES = 8;
// Versions older than the world are listed so it is clear why they can't be
// picked. A few are enough for that.
const MAX_OLDER_SHOWN = 3;

const flavorOf = (/** @type {Server} */ server) => require('../web/viewModels').flavorLabel(server.type);

/** Mojang's list, or an empty one while it can't be reached: numbers still compare. */
async function manifestVersions() {
  try {
    return /** @type {{ id: string, type: string }[]} */ ((await mojang.getVersionManifest()).versions);
  } catch {
    return [];
  }
}

/** Why this server's Minecraft version isn't its own to change, or null. @param {Server} server */
function lockedReason(server) {
  if (require('./mods').isPackServer(server) || require('./packs').getPack(server.id)) {
    return 'The modpack decides the Minecraft version of this server. Change the modpack version instead.';
  }
  if (server.type === 'CUSTOM') {
    return 'This server runs your own server jar, and that jar decides the Minecraft version. Replace the jar to change it.';
  }
  if (FIXED_MC[server.type]) {
    return `${flavorOf(server)} only exists for Minecraft ${FIXED_MC[server.type]}, so there is no other version to change to.`;
  }
  if (NO_MC_TYPES.has(server.type)) return `${flavorOf(server)} has no Minecraft version to change.`;
  return null;
}

/** The oldest version this server can run: its world's, or what is installed when the world doesn't say. @param {Server} server */
function oldestAllowed(server) {
  if (!hasWorld(server)) return null; // nothing to protect
  return (
    worldMc(server) || installedMc(server) || (followsNewest(server.mc_version) ? null : server.mc_version || null)
  );
}

/** A build number pinned in the settings, which LATEST would fight with. @param {Server} server */
const hasPinnedBuild = (server) => versionPins.VERSION_PIN_KEYS.some((key) => /^\s*\d/.test(server.env[key] || ''));

/** @type {Record<string, string>} */
const CHANNEL_OF = { PAPER: 'PAPER_CHANNEL', FOLIA: 'FOLIA_CHANNEL' };

/**
 * The variable that makes LATEST mean Paper's or Folia's early builds, when it
 * is set to that. Such a LATEST goes back to an older version by itself: once
 * the newest version is finished, the newest one with early builds is another.
 * @param {Server} server
 */
function earlyChannel(server) {
  const key = CHANNEL_OF[server.type];
  const value = (key && server.env[key]) || '';
  return value && !/^\s*(default|stable)?\s*$/i.test(value) ? key : null;
}

// A server jar somebody chose themselves, or a version worked out from a list of
// mods while the server starts: nobody can say beforehand which version that is.
/** @type {Record<string, string[]>} */
const OWN_JAR = {
  PAPER: ['PAPER_CUSTOM_JAR', 'PAPER_DOWNLOAD_URL'],
  FOLIA: ['PAPER_CUSTOM_JAR', 'PAPER_DOWNLOAD_URL', 'FOLIA_DOWNLOAD_URL'],
  PURPUR: ['PURPUR_DOWNLOAD_URL'],
  FORGE: ['FORGE_INSTALLER', 'FORGE_INSTALLER_URL'],
  NEOFORGE: ['NEOFORGE_INSTALLER'],
};

/** The version setting as the image gets it (see assembleEnv in servers.js). @param {Server} server */
const settingOf = (server) =>
  (/^latest$/i.test(server.mc_version || 'LATEST') ? server.env.VERSION : server.mc_version) || 'LATEST';

/** The Minecraft version a pinned NeoForge build is for. It wins over the version setting. @param {Server} server */
const neoforgeBuildMc = (server) =>
  server.type === 'NEOFORGE' &&
  settingOf(server) !== '1.20.1' &&
  /^\d+\.\d+\.\d/.test(server.env.NEOFORGE_VERSION || '')
    ? loaderVersions.neoforgeMc(server.env.NEOFORGE_VERSION)
    : null;

/**
 * The version a start would install with these settings, all of them together.
 * @param {Server} server
 * @param {{ fresh?: boolean }} [opts] see latestMcFor
 * @returns {Promise<{ mc: string|null, why?: 'own'|'unreachable' }>} without a version, `why` says
 *   whether it is somebody's own choice, or could not be looked up
 */
async function wouldInstall(server, { fresh = false } = {}) {
  if (FIXED_MC[server.type]) return { mc: FIXED_MC[server.type] };
  if (server.type === 'CUSTOM' || (OWN_JAR[server.type] || []).some((key) => server.env[key])) {
    return { mc: null, why: 'own' };
  }
  if (/^(true|yes|1|on)$/i.test(server.env.VERSION_FROM_MODRINTH_PROJECTS || '') && server.env.MODRINTH_PROJECTS) {
    return { mc: null, why: 'own' };
  }
  const setting = settingOf(server);
  const build = neoforgeBuildMc(server);
  if (build) return { mc: build };
  if (!followsNewest(setting)) return { mc: setting };
  if (require('./mods').isPackServer(server)) return { mc: null, why: 'own' };
  try {
    const mc =
      setting.toUpperCase() === 'SNAPSHOT'
        ? (await mojang.getVersionManifest()).latest.snapshot
        : await loaderVersions.latestMcFor(server.type, server.env, { fresh });
    return mc ? { mc } : { mc: null, why: 'unreachable' };
  } catch (err) {
    logger.debug('Could not tell which Minecraft version the newest one is right now.', {
      serverId: server.id,
      type: server.type,
      err: serializeError(err, { includeStack: false }),
    });
    return { mc: null, why: 'unreachable' };
  }
}

/** The server as it would be with another version setting. @param {Server} server @param {string} target */
const installsNow = async (server, target) => (await wouldInstall(afterMove(server, { targetVersion: target }))).mc;

/** LATEST picked on a server that is on it already: a move only when something newer came out. @param {Server} server @param {string} target */
const isRefresh = (server, target) => followsNewest(target) && target === server.mc_version && !hasPinnedBuild(server);

/**
 * The server as a change would leave it. A new version takes everything along
 * that would work against it: a VERSION variable, a build made for the old
 * version, and for LATEST the early builds setting (see earlyChannel).
 * @param {Server} server
 * @param {{ targetVersion?: string, targetLoaderBuild?: string, envKey?: string }} change
 * @returns {Server}
 */
function afterMove(server, { targetVersion, targetLoaderBuild, envKey }) {
  let env = { ...server.env };
  if (targetVersion) delete env.VERSION;
  if (targetVersion && !isRefresh(server, targetVersion)) {
    env = versionPins.dropStalePins(env, { from: server.mc_version, to: targetVersion }).env;
    const channel = followsNewest(targetVersion) && earlyChannel(server);
    if (channel) delete env[channel];
  }
  if (targetLoaderBuild && envKey) env[envKey] = targetLoaderBuild;
  return { ...server, mc_version: targetVersion || server.mc_version, env };
}

const levelOf = (/** @type {Server} */ server) => require('./worlds').activeLevelName(server);

/**
 * Refuse settings that would open the world with a version older than itself.
 * @param {Server} next   the server as it would be
 * @param {Server} [before]  as it is, to say which of the settings is in the way
 * @returns {Promise<{ installs: string|null, unsure: boolean }>} what a start would install;
 *   `unsure` when nobody can say whether that is older than the world
 */
async function assertNotOlder(next, before = next) {
  const oldest = oldestAllowed(next);
  const setting = settingOf(next);
  // Without a world there is nothing to compare, so nobody has to be asked either.
  if (!oldest) return { installs: followsNewest(setting) ? null : setting, unsure: false };
  const versions = await manifestVersions();
  const switched = levelOf(next) !== levelOf(before);
  let { mc, why } = await wouldInstall(next);
  // Another world on the same settings: what is installed answers as well.
  if (!mc && switched) mc = installedMc(before);
  if (!mc) {
    if (why === 'own') return { installs: null, unsure: true };
    // 424, not 5xx: the API error handler replaces every 5xx message.
    throw httpError(424, `Couldn't check which Minecraft version ${setting} is right now. Try again in a minute.`);
  }
  const order = compareMc(mc, oldest, versions);
  if (order === null) return { installs: mc, unsure: true };
  if (order >= 0) return { installs: mc, unsure: false };
  const cannot = "Minecraft can't open a world on an older version";
  if (switched) {
    throw httpError(
      409,
      `The world "${levelOf(next)}" was last saved on Minecraft ${oldest}, and this server installs ${mc}. ${cannot}. Change the server to ${oldest} first, then switch to that world.`
    );
  }
  if (followsNewest(setting) && !neoforgeBuildMc(next)) {
    throw httpError(
      409,
      `${setting} would install Minecraft ${mc} right now, and this world is already on ${oldest}. You can pick ${setting} again once ${flavorOf(next)} has caught up.`
    );
  }
  if (mc !== setting) {
    throw httpError(409, `That build is for Minecraft ${mc}, and this world is already on ${oldest}. ${cannot}.`);
  }
  throw httpError(
    409,
    `This world is on Minecraft ${oldest}, and ${cannot}. To go back to ${mc}, first restore a backup from before the world was updated.`
  );
}

/**
 * Everything that refuses a move no matter what, before any task starts.
 * @param {Server} server
 * @param {string} target
 * @param {{ targetLoaderBuild?: string, envKey?: string }} [build] a build to pin along with it
 * @returns {Promise<{ installs: string|null, from: string|null, refresh: boolean, unsure: boolean }>} `from`
 *   is what is installed now; `refresh` marks a server on LATEST that moves on to a newer version and
 *   stays on LATEST; `unsure` one that may be older than the world, for all the panel can tell
 */
async function assertCanMove(server, target, build = {}) {
  const locked = lockedReason(server);
  if (locked) throw httpError(409, locked);
  const from = installedMc(server);
  const next = afterMove(server, { targetVersion: target, ...build });
  if (!isRefresh(server, target)) return { ...(await assertNotOlder(next, server)), from, refresh: false };
  const { installs, unsure } = from ? await assertNotOlder(next, server) : { installs: null, unsure: false };
  const order = installs && from ? compareMc(installs, from, await manifestVersions()) : 0;
  return { installs, from, refresh: order === null || order > 0, unsure };
}

// Everything besides the version itself that decides which version is installed.
const DECIDERS = [
  'VERSION',
  'NEOFORGE_VERSION',
  'VERSION_FROM_MODRINTH_PROJECTS',
  'MODRINTH_PROJECTS',
  ...Object.values(CHANNEL_OF),
  ...new Set(Object.values(OWN_JAR).flat()),
];

/**
 * Judge a settings save: refuse one after which the server would open its world
 * with an older version, whichever setting does it (the version, a build, a
 * channel, another world). Settings that decide nothing are never held.
 * @param {Server} before
 * @param {{ mcVersion?: string, env?: Record<string, string> }} changes
 * @returns {Promise<{ warning: string }>} what the panel could not check, or ''
 */
async function assertSettingsFit(before, changes) {
  const mc = changes.mcVersion === undefined ? before.mc_version : changes.mcVersion;
  if (changes.env?.VERSION && changes.env.VERSION !== before.env.VERSION) {
    throw httpError(
      400,
      "The VERSION variable can't be set here. Use Change Version on the server's Overview: it checks your world and mods first."
    );
  }
  const { env } = versionPins.dropStalePins(changes.env || before.env, {
    from: before.mc_version,
    to: mc,
    previousEnv: before.env,
  });
  // A world name that is cleared goes back to the default one (updateServer).
  if (before.env.LEVEL && !env.LEVEL) env.LEVEL = 'world';
  const next = { ...before, mc_version: mc, env };
  if (mc !== before.mc_version && FIXED_MC[before.type] && mc !== FIXED_MC[before.type]) {
    throw httpError(409, lockedReason(before) || '');
  }
  const key = (/** @type {Server} */ s) =>
    JSON.stringify([settingOf(s), levelOf(s), ...DECIDERS.map((name) => s.env[name] || '')]);
  if (key(next) === key(before)) return { warning: '' };
  const channel = followsNewest(settingOf(next)) && earlyChannel(next);
  if (channel && hasWorld(next) && !(followsNewest(settingOf(before)) && next.env[channel] === before.env[channel])) {
    throw httpError(
      409,
      `LATEST and early builds (${channel}) don't go together on a server with a world: once the newest version is finished, LATEST would go back to an older one. Pick the version itself instead.`
    );
  }
  const { unsure } = await assertNotOlder(next, before);
  return { warning: unsure ? unsureText(next) : '' };
}

/** @param {Server} server */
const unsureText = (server) =>
  `The panel can't tell whether this installs a Minecraft version older than your world (${oldestAllowed(server)}). Minecraft can't open a world on an older version, so take a backup first.`;

/**
 * The build to pin along with a version that only has early builds, where the
 * image would otherwise install nothing (NeoForge). Null when none is needed.
 * @param {Server} server
 * @param {string} mcVersion
 */
async function earlyBuildPin(server, mcVersion) {
  if (server.type !== 'NEOFORGE' || followsNewest(mcVersion)) return null;
  if (/^beta$/i.test(server.env.NEOFORGE_VERSION || '')) return null;
  return (await loaderVersions.mcBuildState(server.type, mcVersion)).pin || null;
}

/**
 * The settings that keep a server on one version, for updateServer: where a
 * world has to stay on it, or go back to it with its backup.
 * @param {Server} server
 * @param {string} mc
 */
async function settingsFor(server, mc) {
  const next = afterMove(server, { targetVersion: mc });
  // The version can be right already, with a build of another one pinned.
  if (neoforgeBuildMc(next) && neoforgeBuildMc(next) !== mc) delete next.env.NEOFORGE_VERSION;
  const pin = await earlyBuildPin(next, mc);
  if (pin) next.env[pin.envKey] = pin.build;
  // Named in the history as a change of its own, so only when it is one.
  const same = JSON.stringify(next.env) === JSON.stringify(server.env);
  return same ? { mcVersion: mc } : { mcVersion: mc, env: next.env };
}

/**
 * Asked before every start: whether it would open the world with an older
 * version, and what to do about it. A server that follows the newest version
 * stays on the one its world is on. One set to an older version by hand is not
 * started, because only its owner knows which of the two is wrong.
 * @param {Server} server
 * @returns {Promise<{ refuse?: string, changes?: { mcVersion: string, env?: Record<string, string> },
 *   installs?: string, world?: string }|null>} null when the start is fine, or nobody can tell
 */
async function holdForWorld(server) {
  if (lockedReason(server)) return null;
  const world = oldestAllowed(server);
  if (!world) return null;
  const setting = settingOf(server);
  // Asked fresh where the answer can go back to an older version from one hour to the next.
  const { mc } = await wouldInstall(server, { fresh: followsNewest(setting) && Boolean(earlyChannel(server)) });
  if (!mc) return null;
  let order = compareMc(mc, world);
  if (order === null) order = compareMc(mc, world, await manifestVersions());
  if (order === null || order >= 0) return null;
  if (mc === setting && setting === server.mc_version) {
    return {
      refuse: `This server is set to Minecraft ${mc}, and its world was last saved on ${world}. Minecraft can't open a world on an older version, so the server was not started. Change its version to ${world}, or restore a backup from ${mc}.`,
    };
  }
  return { changes: await settingsFor(server, world), installs: mc, world };
}

/**
 * Whether the server's own choice of Java is too old for a version. The
 * automatic choice always fits, so that is what it goes back to.
 * @param {Server} server
 * @param {string} mc
 */
function javaTooOld(server, mc) {
  // `latest` is the newest Java the image ships.
  const number = (/** @type {string} */ tag) =>
    Number((/^java(\d+)/.exec(tag) || [])[1]) || (tag === 'latest' ? 25 : 0);
  const chosen = number(server.java_tag || '');
  return Boolean(chosen) && chosen < number(pickJavaTag(mc, server.type));
}

/**
 * @typedef {object} VersionChoice
 * @property {string} value       a version, LATEST or SNAPSHOT
 * @property {boolean} current    what the server is set to now
 * @property {boolean} disabled
 * @property {string} note        why it can't be picked, or what to know about it ('' for nothing)
 * @property {'beta'|'alpha'|null} early  only early builds exist for it
 * @property {string|null} installs  the version it installs now
 */

const CANT_COMPARE = "The panel can't tell whether this is older than your world";

/**
 * What the version picker shows.
 * @param {Server} server
 * @returns {Promise<{ flavor: string, setting: string, installed: string|null, world: string|null,
 *   locked: string|null, unchecked: boolean, choices: VersionChoice[] }>} `unchecked`: nobody
 *   says which versions this server type has, so any of them may turn out to be missing
 */
async function listChoices(server) {
  const installed = installedMc(server);
  const oldest = oldestAllowed(server);
  const setting = server.mc_version || 'LATEST';
  const base = { flavor: flavorOf(server), setting, installed, world: oldest, locked: lockedReason(server) };
  if (base.locked) return { ...base, unchecked: false, choices: [] };

  const [versions, built, latest] = await Promise.all([
    manifestVersions(),
    loaderVersions.mcVersionsOf(server.type),
    installsNow(server, 'LATEST'),
  ]);
  if (!versions.length) {
    throw httpError(424, "Couldn't reach Mojang's list of Minecraft versions. Try again in a minute.");
  }
  const newer = (/** @type {string} */ a, /** @type {string|null} */ b) => !b || (compareMc(a, b, versions) || 0) > 0;
  const order = (/** @type {string} */ a) => (oldest ? compareMc(a, oldest, versions) : 1);
  const older = (/** @type {string} */ a) => (order(a) || 0) < 0;

  /** @param {'LATEST'|'SNAPSHOT'} value @param {string|null} installs @returns {VersionChoice} */
  const following = (value, installs) => {
    const current = setting === value;
    let note = installs ? `Installs ${installs} now, then follows newer versions` : '';
    let disabled = false;
    if (!installs && oldest) {
      note = "The panel can't tell which version this is right now";
      disabled = true;
    } else if (installs && older(installs)) {
      note = `Would install ${installs}, which is older than this world`;
      disabled = true;
    } else if (current && !(installs && installed && newer(installs, installed) && !hasPinnedBuild(server))) {
      note = installed ? `Set now, ${installed} is installed` : 'Set now';
      disabled = true;
    } else if (installs && order(installs) === null) {
      note = `Installs ${installs} now. ${CANT_COMPARE}`;
    }
    return { value, current, disabled, note, early: null, installs };
  };

  const choices = [following('LATEST', latest)];
  if (SNAPSHOT_TYPES.has(server.type)) choices.push(following('SNAPSHOT', await installsNow(server, 'SNAPSHOT')));

  const ids = versions.filter((v) => v.type === 'release').map((v) => v.id);
  // A server on a snapshot, or a version Mojang's list doesn't have.
  for (const known of [installed, followsNewest(setting) ? null : setting]) {
    if (known && !ids.includes(known)) ids.push(known);
  }
  ids.sort((a, b) => compareMc(b, a, versions) || 0);

  const probe = ids.filter((id) => (!built || built.has(id)) && newer(id, installed)).slice(0, MAX_CHANNEL_PROBES);
  const states = new Map(
    await Promise.all(
      probe.map(async (id) => /** @type {const} */ ([id, await loaderVersions.mcBuildState(server.type, id)]))
    )
  );
  let olderShown = 0;
  for (const id of ids) {
    const state = states.get(id);
    const missing = state ? state.state === 'none' : Boolean(built) && !(/** @type {Set<string>} */ (built).has(id));
    const current = id === setting;
    /** @type {VersionChoice} */
    const choice = { value: id, current, disabled: false, note: '', early: null, installs: id };
    if (older(id)) {
      if (missing || olderShown === MAX_OLDER_SHOWN) continue;
      olderShown += 1;
      Object.assign(choice, { disabled: true, note: 'Older than this world' });
    } else if (current) {
      Object.assign(choice, {
        disabled: true,
        note: installed && installed !== id ? `Set now, ${installed} is installed until the next start` : 'Set now',
      });
    } else if (missing) {
      // Worth a line only when it is ahead: "not yet", rather than "never was".
      if (!newer(id, installed) || !newer(id, latest)) continue;
      Object.assign(choice, { disabled: true, note: `No ${base.flavor} build yet` });
    } else if (id === installed) {
      choice.note = 'Installed now, and stays on it';
    } else if (state && state.state === 'early') {
      choice.early = state.channel || 'beta';
      choice.note = `Only ${choice.early} builds so far`;
    } else if (order(id) === null) {
      choice.note = CANT_COMPARE;
    }
    choices.push(choice);
  }
  return { ...base, unchecked: !built && server.type !== 'VANILLA', choices };
}

/**
 * What a move would mean, for the confirmation: the early build, the mods or
 * plugins that would be left behind, the Java and the pinned build that change
 * with it. Refuses what can't be done at all. Reads every mod and asks their
 * registries, so it runs inside a task.
 * @param {Server} server
 * @param {string} target
 * @param {{ step?: (label: string) => void, progress?: (done: number, total: number) => void }} [task]
 */
async function describeMove(server, target, task = {}) {
  task.step?.('Checking the version…');
  const { installs, from, refresh, unsure } = await assertCanMove(server, target);
  const next = afterMove(server, { targetVersion: target });
  if (target === server.mc_version && !refresh) throw httpError(409, 'This server is already on that version.');
  // A server without a world isn't compared with anything, so LATEST is still open.
  const version = installs || (await installsNow(server, target));
  const build = version && !followsNewest(version) ? await loaderVersions.mcBuildState(server.type, version) : null;
  if (build && build.state === 'none' && !followsNewest(target)) {
    throw httpError(409, `${flavorOf(server)} has not published a Minecraft ${version} build yet.`);
  }
  const sameGame = Boolean(version) && version === from;
  const content =
    version && !sameGame
      ? await compat.checkTarget(server.id, version, {
          onPhase: (label) => task.step?.(label),
          onProgress: (done, total) => task.progress?.(done, total),
        })
      : null;
  return {
    target,
    version,
    from,
    setting: server.mc_version || 'LATEST',
    flavor: flavorOf(server),
    sameGame,
    convertsWorld: Boolean(hasWorld(server) && !sameGame),
    unchecked: Boolean(build && build.state === 'unknown'),
    early: build && build.state === 'early' && !followsNewest(target) ? build.channel : null,
    followsEarly: Boolean(followsNewest(target) && build && build.state === 'early'),
    unsure,
    clearedPins: versionPins.VERSION_PIN_KEYS.filter((key) => server.env[key] && !next.env[key]).map(
      (key) => server.env[key]
    ),
    clearedChannel: Boolean(earlyChannel(server) && !earlyChannel(next)),
    newerWorlds: version ? await worldsNewerThan(server, version) : [],
    javaReset: version && javaTooOld(server, target === 'LATEST' ? 'LATEST' : version) ? server.java_tag || null : null,
    content,
  };
}

/**
 * The other worlds of a server that a version could not open.
 * @param {Server} server
 * @param {string} mc
 * @returns {Promise<{ name: string, version: string }[]>}
 */
async function worldsNewerThan(server, mc) {
  const versions = await manifestVersions();
  const worlds = await require('./worlds')
    .listServerWorlds(server.id, { sizesFromIndex: true })
    .catch(() => []);
  return worlds
    .filter((w) => !w.active)
    .map((w) => ({ name: w.name, version: worldMc({ ...server, env: { ...server.env, LEVEL: w.name } }) }))
    .filter((w) => w.version && (compareMc(w.version, mc, versions) || 0) > 0);
}

/**
 * The version line of the Overview: "LATEST (26.3 installed, 26.4.1 available
 * as beta)". The page never waits long for a registry: `ahead` is left out then.
 * @param {Server} server
 * @returns {Promise<{ text: string, note: string, locked: boolean }>}
 */
async function overviewVersion(server) {
  const installed = installedMc(server);
  const setting = FIXED_MC[server.type] || server.mc_version || 'LATEST';
  const locked = Boolean(lockedReason(server));
  const shown = await require('../web/viewModels').displayVersion({ ...server, mc_version: setting });
  if (!followsNewest(setting)) {
    const pending = !locked && installed && installed !== setting;
    return { text: shown, note: pending ? `${installed} is installed until the next start.` : '', locked };
  }
  if (!installed) return { text: shown, note: 'It is installed on the first start.', locked };
  if (locked) return { text: shown, note: '', locked };
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  const giveUp = new Promise((resolve) => (timer = setTimeout(resolve, 2500, null)));
  try {
    const ahead = /** @type {Awaited<ReturnType<typeof newestAhead>>} */ (
      await Promise.race([newestAhead(server, installed).catch(() => null), giveUp])
    );
    if (!ahead) return { text: shown, note: '', locked };
    const available = `${ahead.version} available${ahead.early ? ` as ${ahead.early}` : ''}`;
    return { text: `${setting} (${installed} installed, ${available})`, note: '', locked };
  } finally {
    clearTimeout(timer);
  }
}

/** The newest release with any build that is newer than what is installed. @param {Server} server @param {string} installed */
async function newestAhead(server, installed) {
  const versions = await manifestVersions();
  for (const { id } of versions.filter((v) => v.type === 'release').slice(0, MAX_CHANNEL_PROBES)) {
    if ((compareMc(id, installed, versions) || 0) <= 0) return null;
    const build = await loaderVersions.mcBuildState(server.type, id);
    if (build.state === 'early') return { version: id, early: build.channel || 'beta' };
    if (build.state === 'ready') return { version: id, early: null };
  }
  return null;
}

module.exports = {
  lockedReason,
  oldestAllowed,
  installsNow,
  wouldInstall,
  afterMove,
  assertNotOlder,
  assertCanMove,
  assertSettingsFit,
  unsureText,
  earlyBuildPin,
  settingsFor,
  holdForWorld,
  hasPinnedBuild,
  javaTooOld,
  listChoices,
  describeMove,
  overviewVersion,
};
