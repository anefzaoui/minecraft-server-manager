'use strict';

// What an automation can react to and what it can do, as data. The form, the
// validation, the sentences in the list and the history all read from here.
//
// The pairs are chosen so that automations can't chase each other: a restart
// can't hang on a start or a stop, and a backup can't hang on a failed backup.

/** @typedef {import('../services/permissions').Capability} Capability */

/**
 * @typedef {object} EventInfo
 * @property {string} label in the form
 * @property {string} when how the list says it: "When a player joins"
 * @property {string} because how the history says it: "because Steve joined" ({player} is filled in)
 * @property {boolean} [player] a player is involved, so {player} can be used
 * @property {string[]} actions what can be done then
 * @property {{ key: 'minutes' | 'gb', label: string, choices: number[], fallback: number }} [option]
 */

/** @type {Record<string, EventInfo>} */
const EVENTS = {
  'player-first-join': {
    label: 'A Player Joins for the First Time',
    when: 'When a player joins for the first time',
    because: '{player} joined for the first time',
    player: true,
    actions: ['say', 'whisper', 'command', 'notify'],
  },
  'player-join': {
    label: 'A Player Joins',
    when: 'When a player joins',
    because: '{player} joined',
    player: true,
    actions: ['say', 'whisper', 'command', 'notify'],
  },
  'player-leave': {
    label: 'A Player Leaves',
    when: 'When a player leaves',
    because: '{player} left',
    player: true,
    actions: ['say', 'command', 'notify'],
  },
  'server-empty': {
    label: 'Everyone Has Left',
    when: 'When everyone has left for {minutes}',
    because: 'everyone had left',
    actions: ['backup', 'restart', 'command', 'notify'],
    option: { key: 'minutes', label: 'How long nobody has been online', choices: [1, 5, 15, 30, 60], fallback: 5 },
  },
  'server-ready': {
    label: 'The Server Is Ready to Play',
    when: 'When the server is ready to play',
    because: 'the server was ready to play',
    actions: ['notify', 'command', 'backup'],
  },
  'server-stop': {
    label: 'The Server Stops',
    when: 'When the server stops',
    because: 'the server stopped',
    actions: ['backup', 'notify'],
  },
  'server-crash': {
    label: 'The Server Crashes',
    when: 'When the server crashes',
    because: 'the server crashed',
    actions: ['notify'],
  },
  'backup-failed': {
    label: 'A Backup Fails',
    when: 'When a backup fails',
    because: 'a backup failed',
    actions: ['notify', 'say', 'command'],
  },
  'disk-low': {
    label: 'The Disk Is Nearly Full',
    when: 'When the disk has less than {gb} GB left',
    because: 'the disk was nearly full',
    actions: ['notify', 'say', 'command'],
    option: { key: 'gb', label: 'Free space left', choices: [2, 5, 10, 20, 50, 100], fallback: 10 },
  },
};

const MINUTE = 60_000;

/**
 * @typedef {object} ActionInfo
 * @property {string} label in the form
 * @property {string} does how a sentence says it: "say something in chat"
 * @property {Capability} capability needed on that server, next to `console`
 * @property {'text' | 'command'} [input] what the form asks for
 * @property {boolean} [needsRunning] only possible while the server runs
 * @property {number} [minGapMs] heavy ones: the least time between two runs
 */

/** @type {Record<string, ActionInfo>} */
const ACTIONS = {
  say: {
    label: 'Say Something in Chat',
    does: 'say something in chat',
    capability: 'console',
    input: 'text',
    needsRunning: true,
  },
  whisper: {
    label: 'Say Something to That Player Only',
    does: 'say something to that player',
    capability: 'console',
    input: 'text',
    needsRunning: true,
  },
  command: {
    label: 'Run a Console Command',
    does: 'run a console command',
    capability: 'console',
    input: 'command',
    needsRunning: true,
  },
  backup: { label: 'Make a Backup', does: 'make a backup', capability: 'backups', minGapMs: 30 * MINUTE },
  restart: {
    label: 'Restart the Server',
    does: 'restart the server',
    capability: 'power',
    needsRunning: true,
    minGapMs: 6 * 60 * MINUTE,
  },
  notify: {
    label: 'Send a Discord Message',
    does: 'send a Discord message',
    capability: 'settings',
    input: 'text',
  },
};

/**
 * Everything a text can fill in. A fixed list on purpose: nothing here can carry
 * a secret, a path or another server's data out of the panel. Commands get only
 * {player} (see commands.js).
 * @type {Record<string, { label: string, sample: string, fits: (event: EventInfo) => boolean }>}
 */
const PLACEHOLDERS = {
  player: { label: 'Player Name', sample: 'Steve', fits: (event) => Boolean(event.player) },
  server: { label: 'Server Name', sample: '', fits: () => true },
  online: { label: 'Players Online', sample: '3', fits: (event) => Boolean(event.player) },
  free: { label: 'Free Space', sample: '8.5 GB', fits: (event) => event.option?.key === 'gb' },
};

/** The names a text may use for this event. @param {string} event @param {string} action @returns {string[]} */
function placeholdersFor(event, action) {
  const info = EVENTS[event];
  const names = Object.keys(PLACEHOLDERS).filter((name) => PLACEHOLDERS[name].fits(info));
  return ACTIONS[action].input === 'command' ? names.filter((name) => name === 'player') : names;
}

/** Ready-made ones, to start from. */
const EXAMPLES = [
  {
    title: 'Welcome New Players',
    icon: 'hand-heart',
    help: 'Everyone sees a hello when someone joins for the very first time.',
    event: 'player-first-join',
    action: 'say',
    text: 'Welcome to {server}, {player}! Say hi, everyone.',
  },
  {
    title: 'Greet Players',
    icon: 'message-circle',
    help: 'A short message only they can see, each time they join.',
    event: 'player-join',
    action: 'whisper',
    text: 'Hi {player}, good to see you!',
  },
  {
    title: 'Starter Food',
    icon: 'gift',
    help: 'New players get 16 bread.',
    event: 'player-first-join',
    action: 'command',
    command: 'give {player} minecraft:bread 16',
  },
  {
    title: 'Back Up After Playing',
    icon: 'archive',
    help: 'A backup once everyone has been gone for 5 minutes.',
    event: 'server-empty',
    minutes: 5,
    action: 'backup',
  },
  {
    title: 'Restart While Empty',
    icon: 'rotate-cw',
    help: 'A fresh restart when nobody is playing.',
    event: 'server-empty',
    minutes: 30,
    action: 'restart',
  },
  {
    title: 'Ready to Play',
    icon: 'play',
    help: 'Tells your Discord when the server is up.',
    event: 'server-ready',
    action: 'notify',
    text: '{server} is up. Come and play!',
  },
  {
    title: 'Failed Backup Alert',
    icon: 'triangle-alert',
    help: 'Tells your Discord when a backup fails.',
    event: 'backup-failed',
    action: 'notify',
    text: 'A backup of {server} failed. Have a look at the panel.',
  },
  {
    title: 'Low Disk Space Alert',
    icon: 'hard-drive',
    help: 'Tells your Discord before the disk is full.',
    event: 'disk-low',
    gb: 10,
    action: 'notify',
    text: 'Only {free} left on the disk {server} is on.',
  },
];

module.exports = { EVENTS, ACTIONS, PLACEHOLDERS, EXAMPLES, placeholdersFor };
