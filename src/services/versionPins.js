'use strict';

// A pinned build of Forge, NeoForge, Paper or Purpur is a build of ONE
// Minecraft version. Left in place when that version changes, it names a build
// the image can't install, or (Paper counts from 1 again for every version) an
// unrelated early one it installs without a word. So every path that changes a
// server's Minecraft version passes its env through dropStalePins (#61).
// Fabric and Quilt loaders don't depend on the Minecraft version, and a pack's
// own loader override (CF_MOD_LOADER_VERSION) goes with the pack version.

const VERSION_PIN_KEYS = ['FORGE_VERSION', 'NEOFORGE_VERSION', 'PAPER_BUILD', 'PURPUR_BUILD'];

/** Empty and LATEST both mean "the newest version" to the image. */
const normalize = (/** @type {string|null|undefined} */ version) => String(version || 'LATEST').toUpperCase();

/**
 * The env to store when a server moves from one Minecraft version to another,
 * without the build pins made for the old one. Only a build number is dropped:
 * "latest", "beta" and "recommended" follow the version by themselves.
 *
 * A build that differs from the one in `previousEnv` was chosen together with
 * the new version, so it stays. One that is the same can't be told apart from
 * an old pin carried along in a full env; a caller that knows it was chosen for
 * the new version names its variable in `keep`.
 * @param {Record<string, string>} env  not changed
 * @param {{ from: string|null|undefined, to: string|null|undefined,
 *           previousEnv?: Record<string, string>, keep?: string[] }} change
 * @returns {{ env: Record<string, string>, clearedPins: Record<string, string> }}
 */
function dropStalePins(env, { from, to, previousEnv = env, keep = [] }) {
  const next = { ...env };
  /** @type {Record<string, string>} */
  const clearedPins = {};
  if (normalize(from) === normalize(to)) return { env: next, clearedPins };
  for (const key of VERSION_PIN_KEYS) {
    const pin = next[key];
    if (!/^\s*\d/.test(pin || '') || pin !== previousEnv[key] || keep.includes(key)) continue;
    clearedPins[key] = pin;
    delete next[key];
  }
  return { env: next, clearedPins };
}

/**
 * The sentence that tells the user what was cleared and why, for a history
 * line; '' when nothing was.
 * @param {Record<string, string>} clearedPins
 */
function describeClearedPins(clearedPins) {
  const pins = Object.values(clearedPins);
  if (!pins.length) return '';
  return pins.length === 1
    ? `The pinned loader build ${pins[0]} was cleared, because it was made for the old Minecraft version.`
    : `The pinned loader builds ${pins.join(' and ')} were cleared, because they were made for the old Minecraft version.`;
}

module.exports = { dropStalePins, describeClearedPins, VERSION_PIN_KEYS };
