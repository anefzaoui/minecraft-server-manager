'use strict';

// Moving an existing server to another Minecraft version, another loader
// build, or both: what the Updates page applies. assertUpgradable refuses a
// change before any task starts; applyUpgrade backs up, writes and rebuilds.
// Picking any build of a mod loader by hand is loaderPin.js, and a server that
// runs a modpack changes version with its pack (src/updates/upgrade.js).

const httpError = require('../utils/httpError');
const compat = require('./compat');
const servers = require('./servers');
const backups = require('./backups');

// The build variables an update may write. The checker names the one it means
// (it already knows the server's loader), so it is checked against this list
// rather than worked out again.
const BUILD_ENV_KEYS = /** @type {const} */ ([
  'PAPER_BUILD',
  'FORGE_VERSION',
  'NEOFORGE_VERSION',
  'FABRIC_LOADER_VERSION',
  'QUILT_LOADER_VERSION',
]);

/**
 * @typedef {object} UpgradeInput
 * @property {string} [targetVersion]      the Minecraft version to move to
 * @property {string} [targetLoaderBuild]  the build to pin, with its variable in envKey
 * @property {string} [envKey]             one of BUILD_ENV_KEYS
 * @property {boolean} [force]             go past the mod compatibility check
 */

/**
 * @typedef {{ id: string, type: string, mc_version: string, env: Record<string, string> }} UpgradableServer
 * @typedef {ReturnType<typeof compat.upgradeVerdict>} CompatVerdict
 */

/**
 * Refuse a change the server can't take, before any task starts, and say what
 * the change consists of. When the mods hold it back, the error carries the
 * verdict as `compatVerdict`, so the caller can name the mods.
 * @param {UpgradableServer} server
 * @param {UpgradeInput} input
 * @returns {{ versionChanging: boolean, buildChanging: boolean }}
 */
function assertUpgradable(server, { targetVersion, targetLoaderBuild, envKey, force = false }) {
  const versionChanging = Boolean(targetVersion) && targetVersion !== server.mc_version;
  const buildChanging = Boolean(targetLoaderBuild && envKey) && server.env[envKey] !== targetLoaderBuild;
  // A Minecraft version change on a modded server has to be earned: every
  // installed mod needs a build for the target, established by a version
  // check (#52). `force` is the deliberate override - it is only ever sent
  // after the panel has shown which mods would be left behind.
  if (versionChanging && !force) {
    const verdict = compat.upgradeVerdict(server.id, targetVersion);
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
  const channel = server.env.PAPER_CHANNEL || 'default';
  const { supported } = await require('./loaderVersions').mcAvailableOnServerType(server.type, mcVersion, { channel });
  if (supported) return;
  const flavor = require('../web/viewModels').flavorLabel(server.type);
  const early =
    server.type !== 'PURPUR' && channel !== 'experimental'
      ? ' To try an early build, switch this server to the experimental channel first.'
      : '';
  throw httpError(409, `${flavor} has not published a Minecraft ${mcVersion} build yet.${early}`);
}

/**
 * Back up, write the new version and/or build, and rebuild the server. Runs
 * inside a task. It checks the change again, so it is safe to call on its own.
 * @param {string} serverId
 * @param {UpgradeInput} input
 * @param {{ actor: string, task: { step: (label: string) => void } }} opts
 * @returns {Promise<{ ok: true, from: string, to: string, clearedPin?: string|null, backupId: string }>}
 *   from/to name what moved: the Minecraft version, or else the build.
 */
async function applyUpgrade(serverId, input, { actor, task }) {
  const { targetVersion, targetLoaderBuild, envKey } = input;
  const before = servers.getServer(serverId);
  if (!before) throw httpError(404, 'Server not found.');
  const { versionChanging } = assertUpgradable(before, input);

  await servers.assertCanRebuild(serverId); // before anything is written

  // A loader build swap reinstalls the server jar just like a Minecraft
  // version change does, so it gets the same backup first.
  task.step('Creating pre-update backup…');
  const backup = await backups.createBackup(serverId, {
    reason: 'pre-update',
    actor,
    note: versionChanging
      ? `Before Minecraft ${before.mc_version} → ${targetVersion}`
      : `Before loader build ${before.env[envKey] || 'default'} → ${targetLoaderBuild}`,
    task,
  });

  task.step('Applying new version…');
  // Re-read: a settings save made while the backup ran must survive.
  const current = servers.getServer(serverId);
  if (!current) throw httpError(404, 'Server not found.');
  /** @type {{ mcVersion?: string, env?: Record<string, string> }} */
  const changes = {};
  if (versionChanging) changes.mcVersion = targetVersion;
  if (targetLoaderBuild && envKey) changes.env = { ...current.env, [envKey]: targetLoaderBuild };
  // A build pinned for the old version is dropped by updateServer; the one
  // this request names was chosen for the new version, so it stays.
  const { clearedPins } = servers.updateServer(serverId, changes, { actor, keepPins: changes.env ? [envKey] : [] });
  const clearedPin = Object.values(clearedPins).join(', ') || null;

  task.step('Rebuilding the server…');
  await servers.recreateServer(serverId, { actor });
  return versionChanging
    ? { ok: true, from: before.mc_version, to: targetVersion, clearedPin, backupId: backup.id }
    : { ok: true, from: before.env[envKey] || 'default', to: targetLoaderBuild, backupId: backup.id };
}

module.exports = { assertUpgradable, assertServerTypeHasBuild, applyUpgrade, BUILD_ENV_KEYS };
