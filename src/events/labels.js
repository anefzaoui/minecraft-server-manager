'use strict';

// Plain words for the history's event types. The types themselves are stored,
// filtered by and exported; people read these. A type that isn't listed gets its
// own words, so a new one only needs an entry when they don't read well.

/** @type {Record<string, string>} */
const LABELS = {
  asleep: 'Fell Asleep',
  'auto-restart-gave-up': 'Gave Up Restarting',
  'automation-off': 'Automation Turned Off',
  'automation-config': 'Automation Changed',
  'ban-expiry-sweep': 'Expired Bans Lifted',
  'blueprints-seeded': 'Starter Blueprints Added',
  'chat-command-config': 'Chat Command Changed',
  'content-meta-backfill': 'Mod Details Filled In',
  'content-meta-backfilled': 'Mod Details Filled In',
  'events-pruned': 'Old Events Removed',
  'file-mkdir': 'Folder Created',
  'kill-requested': 'Force Stop Requested',
  killed: 'Force-Stopped',
  'library-added': 'Added to Library',
  'library-deleted': 'Removed from Library',
  login: 'Signed In',
  'login-locked': 'Sign-In Locked',
  'login-unlocked': 'Sign-In Unlocked',
  logout: 'Signed Out',
  'mc-version-held': 'Minecraft Version Kept',
  'mc-version-updated': 'Minecraft Version Updated',
  'mod-excluded': 'Mod Left Out',
  'mod-install-failed': 'Mods Not Installed',
  'mods-restored': 'Mod List Updated',
  oom: 'Out of Memory',
  'outside-power': 'API or Discord Action',
  'outside-power-failed': 'API or Discord Action Failed',
  'overlay-reapplied': 'Custom Mods Put Back',
  'player-ban': 'Player Banned',
  'player-ban-ip': 'IP Banned',
  'player-clear': 'Items Cleared',
  'player-deop': 'Operator Removed',
  'player-give': 'Items Given',
  'player-kick': 'Player Kicked',
  'player-op': 'Operator Added',
  'player-pardon': 'Player Unbanned',
  'player-pardon-ip': 'IP Unbanned',
  'player-teleport': 'Player Teleported',
  'player-whitelist': 'Whitelist Changed',
  'player-whitelist-enforce': 'Whitelist Switched',
  rcon: 'Console Command',
  recreated: 'Rebuilt',
  'startup-stalled': 'Start Taking Too Long',
  'tmp-clean': 'Temporary Files Cleaned',
  unhealthy: 'Not Responding',
  'user-2fa-backup-codes': 'New 2FA Backup Codes',
  'user-2fa-backup-used': '2FA Backup Code Used',
  'wake-failed': 'Could Not Wake Up',
  'wake-paused': 'Joining Paused',
  'wizard-power': 'Chatbot Action',
  woken: 'Woken by a Join',
};

/** @type {Record<string, string>} */
const WORDS = { api: 'API', '2fa': '2FA', ip: 'IP', rcon: 'RCON', discord: 'Discord', and: 'and', of: 'of' };

/**
 * @param {string} type
 * @returns {string} for a badge or a list, in Title Case
 */
function eventLabel(type) {
  const text = String(type || '');
  if (Object.hasOwn(LABELS, text)) return LABELS[text];
  return text
    .split('-')
    .map((word) => (Object.hasOwn(WORDS, word) ? WORDS[word] : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ');
}

/** Who did it, for reading: the panel's own names in plain words. Names of people stay as they are. */
/** @type {Record<string, string>} */
const ACTORS = {
  system: 'The panel',
  watcher: 'The panel',
  scheduler: 'A schedule',
  automation: 'An automation',
  setup: 'The setup',
};

/** @param {string} actor @returns {string} */
function actorLabel(actor) {
  const text = String(actor || '');
  if (Object.hasOwn(ACTORS, text)) return ACTORS[text];
  const inGame = /^(chat|wizard):(.+)$/.exec(text);
  if (inGame) return inGame[1] === 'chat' ? `${inGame[2]}, in chat` : `${inGame[2]}, through the chatbot`;
  return text;
}

const SELECTORS = { '@a': 'everyone', '@p': 'the nearest player', '@r': 'a random player', '@s': 'nobody else' };

/**
 * What happened, for reading. The stored sentence of a chat message has the game's own words in it.
 * @param {string} type @param {string} summary
 * @returns {string}
 */
function eventText(type, summary) {
  const chat = type === 'chat-sent' && /^Chat \((?:say|tellraw)\) → (\S+): ([\s\S]*)$/.exec(String(summary));
  return chat ? `To ${SELECTORS[chat[1]] || chat[1]}: ${chat[2]}` : summary;
}

module.exports = { eventLabel, actorLabel, eventText };
