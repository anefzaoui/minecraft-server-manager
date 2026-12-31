'use strict';

// A server has two update policies: `update_policy` for the modpack and the
// server software (Minecraft, loader, image), and `mod_update_policy` for the
// mods and plugins its owner added. The second is NULL until somebody sets it;
// it then follows the first the way a single policy always did: 'manual' keeps
// mods quiet too, 'notify' and 'auto' show a badge. Nothing but an explicit
// 'auto' ever installs a mod by itself.

/** @typedef {'manual' | 'notify' | 'auto'} UpdatePolicy */

/**
 * The policy for mods and plugins that is in force on a server row.
 * @param {{ update_policy: string, mod_update_policy?: string | null }} server
 * @returns {UpdatePolicy}
 */
function modPolicyOf(server) {
  if (server.mod_update_policy) return /** @type {UpdatePolicy} */ (server.mod_update_policy);
  return server.update_policy === 'manual' ? 'manual' : 'notify';
}

/** SQL: mod updates of the server `s` are shown (the same rule as modPolicyOf). */
const MODS_SHOWN_SQL = "COALESCE(s.mod_update_policy, s.update_policy) != 'manual'";

module.exports = { modPolicyOf, MODS_SHOWN_SQL };
