'use strict';

// Judges the console command of an automation: once when it is saved, and again,
// filled in, every time it is about to run. Player names come from the game and
// are chosen by strangers, so a name may only ever stand where an argument goes.

const { PLAYER_NAME_RE } = require('../utils/playerName');

const MAX_COMMAND = 200;
const PLACEHOLDER_RE = /\{([a-z_]+)\}/gi;

// Stopping belongs to the panel: a stop it didn't ask for reads as someone else's.
const NEVER = new Set(['stop', 'restart']);
// Anyone can join a server. Joining must not be a way to get rights on it.
const NOT_FROM_PLAYERS = new Set(['op', 'deop', 'ban', 'ban-ip', 'pardon', 'pardon-ip', 'whitelist']);

/** One line, no control characters, no leading slash, single spaces. @param {unknown} command */
function clean(command) {
  return String(command ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .replace(/^\/\s*/, '')
    .replace(/ {2,}/g, ' ');
}

/** "minecraft:stop" and "/STOP" are both "stop". */
const bare = (word) => word.toLowerCase().replace(/^\/?(?:[a-z0-9_.-]+:)?/, '');

/**
 * The words the server reads as command names: the first, and in `execute` and
 * `return` also those after `run`. Elsewhere "run" is just a word ("say run!").
 */
function commandNames(command) {
  const words = command.split(' ');
  const nests = ['execute', 'return'].includes(bare(words[0]));
  return words.filter((_, i) => i === 0 || (nests && words[i - 1].toLowerCase() === 'run'));
}

/**
 * Why this command can't be used, or null when it can.
 * @param {string} command as clean() left it
 * @param {{ player: boolean }} event whether a player causes it
 * @returns {string | null}
 */
function problem(command, { player }) {
  if (!command) return 'Type the console command to run.';
  if (command.length > MAX_COMMAND) return `A command can be up to ${MAX_COMMAND} characters long.`;
  for (const [token, name] of command.matchAll(PLACEHOLDER_RE)) {
    if (name !== 'player') return `${token} can't be used in a command. Only {player} can.`;
    if (!player) return "{player} can't be used here, because no player is involved.";
  }
  for (const word of commandNames(command)) {
    if (word.includes('{player}')) return "{player} can't be the command itself. Put it after the command's name.";
    const name = bare(word);
    if (NEVER.has(name)) {
      return `An automation can't run "${name}". To restart an empty server, use Restart the Server. To stop it, turn on Auto-stop When Empty in its settings.`;
    }
    if (player && NOT_FROM_PLAYERS.has(name)) {
      return `"${name}" can't run because of a player, because anyone who joins could set it off.`;
    }
  }
  return null;
}

/**
 * The words to send for this run. Throws when the result is not what was saved.
 * @param {string} command
 * @param {{ player: boolean }} event
 * @param {string | null} playerName
 * @returns {string[]}
 */
function build(command, event, playerName) {
  const saved = clean(command);
  const before = problem(saved, event);
  if (before) throw new Error(before);
  if (event.player && !PLAYER_NAME_RE.test(String(playerName ?? ''))) throw new Error('That is not a player name.');
  const filled = event.player ? saved.replaceAll('{player}', () => String(playerName)) : saved;
  const words = filled.split(' ');
  const after = problem(filled, { player: event.player });
  // A filled-in name is one word made of letters, digits and _, so this can't
  // happen. It is checked all the same: this is the last stop before the console.
  if (words.length !== saved.split(' ').length) throw new Error('The command changed when it was filled in.');
  if (after && filled.length <= MAX_COMMAND) throw new Error(after);
  return words;
}

module.exports = { clean, problem, build, PLACEHOLDER_RE, MAX_COMMAND };
