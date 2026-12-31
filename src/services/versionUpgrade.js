'use strict';

// Moving an existing server to another Minecraft version, another loader
// build, or both: what the Updates page applies. assertUpgradable refuses a
// change before any task starts; applyUpgrade backs up, writes and rebuilds.
// Picking any build of a mod loader by hand is loaderPin.js, and a server that
// runs a modpack changes version with its pack (src/updates/upgrade.js). Which
// versions a server can move to, and what the move would mean, is versionChange.js.

const httpError = require('../utils/httpError');
const compat = require('./compat');
const servers = require('./servers');
const backups = require('./backups');
const containers = require('../docker/containers');
const { recordEvent } = require('../events');
const logger = require('../logger')(require('node:path').basename(__filename));
const { serializeError } = require('../utils/logSanitize');
const loaderVersions = require('./loaderVersions');
const versionChange = require('./versionChange');
const { followsNewest } = require('./installedVersion');

// The build variables an update may write. The checker names the one it means
// (it already knows the server's loader), so it is checked against this list
// rather than worked out again.
const BUILD_ENV_KEYS = /** @type {const} */ ([
  'PAPER_BUILD',
  'FORGE_VERSION',
  'NEOFORGE_VERSION',
  'FABRIC_LOADER_VERSION',
  'QUILT_LOADER_VERSION',
  'CLEANROOM_LOADER_VERSION',
]);

/**
 * @typedef {object} UpgradeInput
 * @property {string} [targetVersion]      the Minecraft version to move to
 * @property {string} [targetLoaderBuild]  the build to pin, with its variable in envKey
 * @property {string} [envKey]             one of BUILD_ENV_KEYS
 * @property {boolean} [force]             go past the mod compatibility check
 *
 * What planMove found out about the version, never taken from a request.
 * @typedef {{ installs: string|null, from: string|null, refresh: boolean, unsure: boolean }} Move
 */

/**
 * @typedef {{ id: string, type: string, mc_version: string, env: Record<string, string> }} UpgradableServer
 * @typedef {ReturnType<typeof compat.upgradeVerdict>} CompatVerdict
 */

/**
 * Refuse a Minecraft version this server can never go to (`force` included):
 * one older than its world, or any at all when something else decides it. A
 * NeoForge build decides the version too, so changing only that is judged as well.
 * @param {UpgradableServer} server
 * @param {UpgradeInput} input
 * @returns {Promise<Move|undefined>} undefined when the version isn't part of the change
 */
async function planMove(server, { targetVersion, targetLoaderBuild, envKey }) {
  if (targetVersion && (targetVersion !== server.mc_version || followsNewest(targetVersion))) {
    return versionChange.assertCanMove(server, targetVersion, { targetLoaderBuild, envKey });
  }
  if (targetLoaderBuild && envKey === 'NEOFORGE_VERSION') {
    await versionChange.assertNotOlder(versionChange.afterMove(server, { targetLoaderBuild, envKey }), server);
  }
  return undefined;
}

/**
 * Refuse a change the server can't take, before any task starts, and say what
 * the change consists of. When the mods hold it back, the error carries the
 * verdict as `compatVerdict`, so the caller can name the mods.
 * @param {UpgradableServer} server
 * @param {UpgradeInput} input
 * @param {Move} [move]  what planMove answered
 * @returns {{ versionChanging: boolean, buildChanging: boolean }}
 */
function assertUpgradable(server, { targetVersion, targetLoaderBuild, envKey, force = false }, move) {
  const versionChanging = Boolean(targetVersion) && (targetVersion !== server.mc_version || Boolean(move?.refresh));
  const buildChanging = Boolean(targetLoaderBuild && envKey) && server.env[envKey] !== targetLoaderBuild;
  // A Minecraft version change on a modded server has to be earned: every
  // installed mod needs a build for the target, established by a version
  // check (#52). `force` is the deliberate override - it is only ever sent
  // after the panel has shown which mods would be left behind.
  // Going between LATEST and the version it already installed moves no mod.
  const game = move?.installs || targetVersion;
  // Never taken for "not older": the person has to say so, after the panel said it can't tell.
  if (versionChanging && !force && move?.unsure) throw httpError(409, versionChange.unsureText(server));
  if (versionChanging && !force && !(move?.from && move.from === game)) {
    const verdict = compat.upgradeVerdict(server.id, game);
    if (!verdict.allowed) {
      throw Object.assign(httpError(409, verdict.message), { compatVerdict: verdict });
    }
  }
  // A stale row (applied elsewhere since the check) changes nothing: refuse
  // it rather than rebuild without the backup the Updates page promises.
  if (!versionChanging && !buildChanging) throw httpError(409, 'This server is already on that version.');
  return { versionChanging, buildChanging };
}

/**
 * Refuse a Minecraft version the server's software has no build for. Paper,
 * Purpur and Paper's forks publish each version some time after Mojang does,
 * and a server moved too early fails to start. LATEST is the image's own
 * choice, so it is never held; neither is anything while the registry is down.
 * @param {UpgradableServer} server
 * @param {string} mcVersion
 */
async function assertServerTypeHasBuild(server, mcVersion) {
  if (mcVersion === server.mc_version || mcVersion === 'LATEST' || mcVersion === 'SNAPSHOT') return;
  const flavor = require('../web/viewModels').flavorLabel(server.type);
  if (['FORGE', 'NEOFORGE', 'FABRIC', 'QUILT'].includes(server.type)) {
    const build = await loaderVersions.mcBuildState(server.type, mcVersion);
    if (build.state === 'none') throw httpError(409, `${flavor} has not published a Minecraft ${mcVersion} build yet.`);
    if (build.state === 'early' && build.pin && !server.env[build.pin.envKey]) {
      throw httpError(
        409,
        `${flavor} only has ${build.channel} builds for Minecraft ${mcVersion} so far. To use one, choose Change Version on the server's Overview.`
      );
    }
    return;
  }
  if (server.type === 'PURPUR' && (await loaderVersions.mcBuildState('PURPUR', mcVersion)).state === 'early') {
    throw httpError(
      409,
      `${flavor} only has early builds for Minecraft ${mcVersion} so far. To use one, choose Change Version on the server's Overview.`
    );
  }
  const channel = server.env.PAPER_CHANNEL || 'default';
  const { supported } = await loaderVersions.mcAvailableOnServerType(server.type, mcVersion, { channel });
  if (supported) return;
  const early =
    server.type !== 'PURPUR' && channel !== 'experimental'
      ? ' To try an early build, switch this server to the experimental channel first.'
      : '';
  throw httpError(409, `${flavor} has not published a Minecraft ${mcVersion} build yet.${early}`);
}

/** "LATEST (26.3)", or the version alone. @param {string} setting @param {string|null|undefined} version */
const named = (setting, version) => (followsNewest(setting) && version ? `${setting} (${version})` : setting);

const UP = ['running', 'starting', 'unhealthy'];

/** What Docker says the server is doing; without an answer it isn't running. @param {string} id @returns {Promise<string>} */
async function statusOf(id) {
  const info = await containers.inspectStatus(id).catch(() => null);
  return info && info.exists ? info.status : 'stopped';
}

/**
 * Back up, write the new version and/or build, and rebuild the server. Runs
 * inside a task. It checks the change again, so it is safe to call on its own.
 *
 * A server that is starting may be converting its world to a newer version that
 * very moment, so nothing about the world is final while it runs: it is stopped
 * before the write, and the change is judged once more on what is there then.
 * @param {string} serverId
 * @param {UpgradeInput} input
 * @param {{ actor: string, task: { step: (label: string) => void } }} opts
 * @returns {Promise<{ ok: true, from: string, to: string, clearedPin?: string|null, backupId: string,
 *   javaReset?: string, installsOnStart?: true }>}
 *   from/to name what moved: the Minecraft version, or else the build. `installsOnStart`
 *   says the server was stopped, so the new version is installed when it starts.
 */
async function applyUpgrade(serverId, input, { actor, task }) {
  const { targetVersion } = input;
  let { targetLoaderBuild, envKey } = input;
  const before = servers.getServer(serverId);
  if (!before) throw httpError(404, 'Server not found.');
  let move = await planMove(before, input);
  const { versionChanging } = assertUpgradable(before, input, move);
  const pin =
    versionChanging && targetVersion && !targetLoaderBuild
      ? await versionChange.earlyBuildPin(before, targetVersion)
      : null;
  if (pin) {
    targetLoaderBuild = pin.build;
    envKey = /** @type {typeof envKey} */ (pin.envKey);
  }
  const from = named(before.mc_version, move?.from);

  await servers.assertCanRebuild(serverId); // before anything is stopped or written
  const status = await statusOf(serverId);
  const wasUp = UP.includes(status);
  let backup;
  let clearedPin;
  let javaReset;
  try {
    // A copy of a world that is being converted can be half of each version.
    if (status === 'starting') {
      task.step('Stopping the server…');
      await servers.stopServer(serverId, { actor });
    }

    // A loader build swap reinstalls the server jar just like a Minecraft
    // version change does, so it gets the same backup first.
    task.step('Creating pre-update backup…');
    backup = await backups.createBackup(serverId, {
      reason: 'pre-update',
      actor,
      note: versionChanging
        ? `Before Minecraft ${from} → ${named(targetVersion || '', move?.installs)}`
        : `Before loader build ${(envKey && before.env[envKey]) || 'default'} → ${targetLoaderBuild}`,
      task,
    });

    const now = await statusOf(serverId);
    if (now === 'starting' || (UP.includes(now) && !wasUp)) throw startedMeanwhile();
    if (UP.includes(now)) {
      task.step('Stopping the server…');
      await servers.stopServer(serverId, { actor });
    }
    task.step('Applying new version…');
    // Re-read: a settings save made while the backup ran must survive.
    const current = servers.getServer(serverId);
    if (!current) throw httpError(404, 'Server not found.');
    const again = await planMove(current, input);
    // Already on it by now is no reason to stop: the backup is made, and the rest still applies.
    if (current.mc_version === before.mc_version) assertUpgradable(current, input, again);
    move = again || move;
    if (UP.includes(await statusOf(serverId))) throw startedMeanwhile();

    /** @type {{ mcVersion?: string, javaTag?: string, env?: Record<string, string> }} */
    const changes = {};
    if (versionChanging && targetVersion) changes.mcVersion = targetVersion;
    // Its own choice of Java can't run the new version: back to the automatic one.
    javaReset =
      versionChanging && targetVersion && versionChange.javaTooOld(current, targetVersion)
        ? current.java_tag
        : undefined;
    if (javaReset) changes.javaTag = '';
    // A build pinned for the old version is dropped by updateServer, which names it
    // in the history; the one this request names was chosen for the new version, so it stays.
    const after = versionChange.afterMove(current, { targetVersion, targetLoaderBuild, envKey }).env;
    const env = { ...current.env };
    for (const key of ['VERSION', 'PAPER_CHANNEL', 'FOLIA_CHANNEL']) if (!after[key]) delete env[key];
    if (targetLoaderBuild && envKey) env[envKey] = targetLoaderBuild;
    if (JSON.stringify(env) !== JSON.stringify(current.env)) changes.env = env;
    const { clearedPins } = servers.updateServer(serverId, changes, {
      actor,
      keepPins: targetLoaderBuild && envKey ? [envKey] : [],
    });
    clearedPin = Object.values(clearedPins).join(', ') || null;
  } catch (err) {
    // Nothing was changed, so the server goes back to what it was doing.
    if (wasUp) await startAgain(serverId, actor);
    throw err;
  }

  task.step('Rebuilding the server…');
  const rebuilt = await servers.recreateServer(serverId, { actor });
  if (move?.refresh) {
    // The setting stays LATEST, so nothing else in the history says what happened.
    // The offer on the Updates page stays until the version is installed (settleFollowingVersion).
    recordEvent({
      serverId,
      actor,
      type: 'mc-version-updated',
      summary: `Minecraft moves from ${move.from} to ${move.installs} ${wasUp ? 'now' : 'at the next start'}. The server stays on ${targetVersion}.`,
      details: { from: move.from, to: move.installs, setting: targetVersion, backupId: backup.id },
    });
  }
  if (wasUp) await servers.startServer(serverId, { actor });
  return versionChanging
    ? {
        ok: true,
        from,
        to: named(targetVersion || '', move?.installs),
        clearedPin,
        backupId: backup.id,
        ...(javaReset ? { javaReset } : {}),
        ...(!wasUp && rebuilt?.started === false ? { installsOnStart: /** @type {const} */ (true) } : {}),
      }
    : {
        ok: true,
        from: (envKey && before.env[envKey]) || 'default',
        to: targetLoaderBuild || '',
        backupId: backup.id,
      };
}

const startedMeanwhile = () =>
  httpError(409, 'The server was started while its backup was made, so nothing was changed. Try again.');

/** @param {string} serverId @param {string} actor */
async function startAgain(serverId, actor) {
  await servers.startServer(serverId, { actor }).catch((err) => {
    logger.warn('A server could not be started again after its version change was called off.', {
      serverId,
      err: serializeError(err, { includeStack: false }),
    });
  });
}

module.exports = { planMove, assertUpgradable, assertServerTypeHasBuild, applyUpgrade, BUILD_ENV_KEYS };
