'use strict';

// Discord bot: /status, /start, /stop and /restart for the servers an admin
// opened to chosen roles and people. Off until an admin turns it on. The
// notifications in integrations/discord.js are a separate thing (a webhook can
// only send).
//
// Where things are kept:
//   - the bot token: api_keys, provider 'discord-bot', encrypted at rest like
//     the CurseForge key. It leaves the process only in calls to Discord.
//   - on/off and the Discord server id: the 'discord_bot' setting.
//   - who may use which Minecraft server: integrations.config_json, kind
//     'discord-bot', one row per server. No row, or an empty one: nobody.
//
// The bot asks Discord for no intents at all: commands arrive without any, and it
// never sees messages, members or channels. Who somebody is comes with each
// command (the member's roles), and is checked against the rows above every time.

const db = require('../db');
const httpError = require('../utils/httpError');
const { serializeError } = require('../utils/logSanitize');
const { recordEvent } = require('../events');
const apiKeys = require('../services/apiKeys');
const outsidePower = require('../services/outsidePower');
const { serverStatusView } = require('../services/publicStatus');
const { operationOn } = require('../services/opLock');
const servers = require('../services/servers');
const settings = require('../services/settings');
const discordApi = require('./discordApi');
const { DiscordGateway, FatalGatewayError } = require('./discordGateway');
const logger = require('../logger')(require('node:path').basename(__filename));

const PROVIDER = 'discord-bot';
const KIND = 'discord-bot';
const SETTING = 'discord_bot';
const SNOWFLAKE = /^\d{17,20}$/;
const MAX_LISTED = 50; // roles, and people, per server
const TOO_MANY_LISTED = `List up to ${MAX_LISTED} roles and ${MAX_LISTED} people. For more people, use a role.`;
const SUGGESTIONS_PER_MIN = 90; // one per key press while somebody types a name

// Numbers from docs.discord.com/developers/interactions.
const COMMAND = 2;
const AUTOCOMPLETE = 4;
const DEFERRED_ANSWER = 5;
const SUGGESTIONS = 8;
const EPHEMERAL = 64;
const MAX_CHOICES = 25;
const MAX_CHOICE_NAME = 100;

const DESCRIPTIONS = {
  status: 'See whether a Minecraft server is running and who is on it.',
  start: 'Start a Minecraft server.',
  stop: 'Stop a Minecraft server. The world is saved first.',
  restart: 'Restart a Minecraft server. The world is saved first.',
};
const COMMANDS = Object.entries(DESCRIPTIONS).map(([name, description]) => ({
  name,
  description,
  type: 1,
  options: [{ type: 3, name: 'server', description: 'Which server?', required: true, autocomplete: true }],
}));

/** Why the bot isn't connected, in words for the admin. */
const REASONS = {
  'bad-token':
    'Discord did not accept the bot token. Copy it again from the Developer Portal (Bot, then Reset Token), paste it here, and save.',
  'unreadable-token': 'The stored bot token can no longer be read. Paste it here again and save.',
  'not-in-server':
    'The bot is not in that Discord server, or it may not add commands there. Check the server ID, invite the bot with the button below, then choose Connect Again.',
  'web-address':
    'This Discord app sends its commands to a web address, so they never reach the panel. In the Developer Portal, clear Interactions Endpoint URL under General Information, then choose Connect Again.',
  refused: 'Discord refused the connection. Check the bot in the Developer Portal, then choose Connect Again.',
  unreachable: 'Discord cannot be reached right now. The panel keeps trying.',
  'slow-down': 'Discord asked the panel to wait before it connects again. It will by itself.',
};

// ---------------------------------------------------------------------------
// Settings

/** @returns {{ enabled: boolean, guildId: string }} */
function stored() {
  const v = settings.get(SETTING, {}) || {};
  return { enabled: v.enabled === true, guildId: typeof v.guildId === 'string' ? v.guildId : '' };
}

const hasToken = () => Boolean(db.get('SELECT 1 AS x FROM api_keys WHERE provider = ?', PROVIDER));

/**
 * Save the panel-wide part and connect, reconnect or disconnect accordingly.
 * @param {{ enabled: boolean, guildId: string, token?: string }} input  token: omitted or '' keeps the stored one
 * @param {{ actor: string }} ctx
 */
function setConfig({ enabled, guildId, token }, { actor }) {
  const before = stored();
  if (guildId && !SNOWFLAKE.test(guildId)) {
    throw httpError(400, 'A Discord server ID is a number of 17 to 20 digits.');
  }
  if (token && !/^[\w-]{10,}\.[\w-]{4,}\.[\w-]{20,}$/.test(token)) {
    throw httpError(
      400,
      'That does not look like a bot token. Copy it from the Bot page of your app in the Developer Portal.'
    );
  }
  if (enabled && !token && !hasToken()) throw httpError(400, 'Paste the bot token before you turn the bot on.');
  if (enabled && !guildId) throw httpError(400, 'Enter the ID of your Discord server before you turn the bot on.');

  if (token) apiKeys.setKey(PROVIDER, token, { actor });
  settings.set(SETTING, { enabled, guildId });
  if (enabled !== before.enabled || guildId !== before.guildId) {
    recordEvent({
      actor,
      type: 'config-changed',
      summary:
        enabled !== before.enabled
          ? `Discord bot turned ${enabled ? 'on' : 'off'}.`
          : 'Discord bot moved to another Discord server.',
      details: { enabled, guildId },
    });
  }
  logger.info('Saved the Discord bot settings.', { enabled, guildId, actor });
  start();
  return getState();
}

/** Forget the token and turn the bot off. */
function removeToken({ actor }) {
  if (!hasToken()) throw httpError(404, 'No bot token is stored.');
  settings.set(SETTING, { ...stored(), enabled: false });
  apiKeys.deleteKey(PROVIDER, { actor });
  start();
  return getState();
}

const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

/**
 * Who may use the bot on one server. Anything unreadable counts as nobody.
 * @param {string} serverId
 * @returns {{ roleIds: string[], userIds: string[] }}
 */
function getAccess(serverId) {
  const row = db.get('SELECT config_json FROM integrations WHERE server_id = ? AND kind = ?', serverId, KIND);
  try {
    const cfg = row ? JSON.parse(row.config_json) : {};
    return { roleIds: strings(cfg.roleIds), userIds: strings(cfg.userIds) };
  } catch {
    return { roleIds: [], userIds: [] };
  }
}

/**
 * @param {string} serverId
 * @param {{ roleIds: string[], userIds: string[] }} input
 * @param {{ actor: string }} ctx
 */
function setAccess(serverId, input, { actor }) {
  const roleIds = [...new Set(input.roleIds)];
  const userIds = [...new Set(input.userIds)];
  if (![...roleIds, ...userIds].every((id) => SNOWFLAKE.test(id))) {
    throw httpError(400, 'Every role and user ID is a number of 17 to 20 digits. Use the ID, not the name.');
  }
  if (roleIds.length > MAX_LISTED || userIds.length > MAX_LISTED) {
    throw httpError(400, TOO_MANY_LISTED);
  }
  // @everyone has the id of the Discord server itself. Discord doesn't send it with
  // a member, so it would let nobody in while looking like it lets everybody in.
  if (roleIds.includes(stored().guildId)) {
    throw httpError(
      400,
      'That ID is the Discord server itself (@everyone). Pick a role that only the right people have.'
    );
  }
  db.run(
    `INSERT INTO integrations (server_id, kind, enabled, config_json, updated_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(server_id, kind) DO UPDATE SET
       enabled = excluded.enabled, config_json = excluded.config_json, updated_at = excluded.updated_at`,
    serverId,
    KIND,
    roleIds.length + userIds.length ? 1 : 0,
    JSON.stringify({ roleIds, userIds })
  );
  const count = (n, one, many) => (n ? [`${n} ${n === 1 ? one : many}`] : []);
  const who = [...count(roleIds.length, 'role', 'roles'), ...count(userIds.length, 'person', 'people')].join(' and ');
  recordEvent({
    serverId,
    actor,
    type: 'discord-bot-access-changed', // admins only, see permissions.hiddenEventTypes
    summary: who ? `Discord bot opened to ${who}.` : 'Discord bot closed to everybody.',
    details: { roleIds, userIds },
  });
  logger.info('Changed who may use the Discord bot on a server.', {
    serverId,
    roles: roleIds.length,
    people: userIds.length,
    actor,
  });
  return getAccess(serverId);
}

/** Every live server with how many roles and people it is open to, for the Settings page. */
function listAccess() {
  return servers.listServers().map((s) => {
    const { roleIds, userIds } = getAccess(s.id);
    return {
      id: s.id,
      name: s.display_name,
      roles: roleIds.length,
      people: userIds.length,
      total: roleIds.length + userIds.length,
    };
  });
}

// ---------------------------------------------------------------------------
// Connection

/**
 * One run of the bot, from start() to the next start() or stop().
 * `placed` is set once the commands were sent to Discord. It resolves when that is
 * over, with whether they may be there now.
 * @typedef {{ token: string, guildId: string, appId: string, gateway: InstanceType<typeof DiscordGateway> | null, registered: boolean, placed: Promise<boolean> | null }} Run
 */
/** @type {Run | null} */
let run = null;
/** @type {{ state: 'off' | 'connecting' | 'connected' | 'waiting' | 'failed', reason?: string, retryAt?: number }} */
let connection = { state: 'off' };
/** Commands being taken out of Discord; a new run waits, so it can't lose the ones it adds. */
let removing = Promise.resolve();
let appId = ''; // of the last token that worked, for the invite link
/** @type {ConstructorParameters<typeof DiscordGateway>[0]['timing']} */
let timing = {}; // tests only

/** What the Settings page shows. Never the token. */
function getState() {
  const { enabled, guildId } = stored();
  return {
    enabled,
    guildId,
    hasToken: hasToken(),
    state: connection.state,
    reason: connection.reason ? REASONS[connection.reason] : null,
    retryInSec: connection.retryAt ? Math.max(0, Math.ceil((connection.retryAt - Date.now()) / 1000)) : null,
    inviteUrl:
      appId && hasToken()
        ? `https://discord.com/oauth2/authorize?${new URLSearchParams({
            client_id: appId,
            scope: 'bot applications.commands',
            permissions: '0',
            ...(guildId ? { guild_id: guildId } : {}),
          })}`
        : null,
  };
}

/** Connect with the stored settings, replacing whatever ran before. Safe to call at any time. */
function start() {
  const old = run;
  const { enabled, guildId } = stored();
  const token = enabled && hasToken() ? apiKeys.getKey(PROVIDER) : null;
  run = null;
  if (old) {
    old.gateway?.stop().catch(() => {});
    if (old.placed && (old.token !== token || old.guildId !== guildId)) removeCommands(old);
  }
  if (!enabled || !guildId || !hasToken()) {
    connection = { state: 'off' };
    if (!hasToken()) appId = '';
    return;
  }
  if (!token) {
    connection = { state: 'failed', reason: 'unreadable-token' };
    return;
  }
  /** @type {Run} */
  const mine = { token, guildId, appId: '', gateway: null, registered: false, placed: null };
  run = mine;
  mine.gateway = new DiscordGateway({
    token,
    intents: 0,
    freshUrl: () => prepare(mine),
    onDispatch: (type, data) => {
      if (type === 'INTERACTION_CREATE') onInteraction(mine, data);
    },
    onState: (next) => {
      if (run === mine) connection = next;
    },
    timing,
  });
  mine.gateway.start();
}

/** Disconnect, for a shutdown. The settings stay, and so do the commands in Discord. */
async function stop() {
  const old = run;
  run = null;
  connection = { state: 'off' };
  if (old?.gateway) await old.gateway.stop();
}

/**
 * Best effort: commands nobody answers any more shouldn't stay in people's lists.
 * Waits for a registration that is still under way, or that one would win.
 * @param {Run} old
 */
function removeCommands(old) {
  removing = Promise.all([old.placed, removing])
    .then(async ([placed]) => {
      if (placed) await discordApi.setGuildCommands(old.token, old.appId, old.guildId, []);
    })
    .catch((err) =>
      logger.debug('Could not remove the slash commands from Discord.', {
        err: serializeError(err, { includeStack: false }),
      })
    );
}

/**
 * Send this run's commands to Discord.
 * @param {Run} mine
 */
async function register(mine) {
  const sent = discordApi.setGuildCommands(mine.token, mine.appId, mine.guildId, COMMANDS);
  mine.placed = sent.then(
    () => true,
    // Only a refusal is a clear no. After a timeout they may be there.
    (err) => !(err.httpStatus >= 400 && err.httpStatus < 500)
  );
  try {
    await sent;
  } catch (err) {
    // Unknown guild, or missing access: not invited, invited without commands, or a wrong id.
    if (err.httpStatus === 403 || err.httpStatus === 404) throw new FatalGatewayError('not-in-server');
    throw err;
  }
}

/**
 * Everything that has to be true before a new session: the token works, commands
 * come over this connection, the bot is in the server and its commands exist
 * there, and today's sessions aren't used up. Resolves with the gateway address.
 * Asks after every wait whether this run is still the one that counts: the bot may
 * have been turned off or moved meanwhile, and must not reach Discord after that.
 * @param {Run} mine
 */
async function prepare(mine) {
  const stillMine = () => {
    // Nobody reads this: the gateway of a replaced run is stopped and drops it.
    if (run !== mine) throw new Error('This run of the Discord bot was replaced');
  };
  try {
    if (!mine.registered) {
      await removing;
      stillMine();
      const app = await discordApi.getApplication(mine.token);
      stillMine();
      if (!SNOWFLAKE.test(String(app?.id))) throw new FatalGatewayError('refused');
      mine.appId = app.id;
      appId = app.id;
      if (app.interactions_endpoint_url) throw new FatalGatewayError('web-address');
      await register(mine);
      mine.registered = true;
      stillMine();
    }
    const gateway = await discordApi.getGateway(mine.token);
    stillMine();
    const left = gateway?.session_start_limit;
    if (left && left.remaining < 1) {
      throw Object.assign(new Error('No new Discord sessions are left today.'), {
        retryAfterMs: Number(left.reset_after) || 60 * 60_000,
        reason: 'slow-down',
      });
    }
    return String(gateway?.url);
  } catch (err) {
    if (err instanceof FatalGatewayError) throw err;
    if (err.httpStatus === 401) throw new FatalGatewayError('bad-token');
    if (err.httpStatus === 429) throw Object.assign(err, { reason: 'slow-down' });
    // Any other refusal would be the same the next time.
    if (err.httpStatus >= 400 && err.httpStatus < 500) throw new FatalGatewayError('refused');
    throw err;
  }
}

/** Role names of the Discord server, so an admin can pick them. Empty while not connected. */
async function listRoles() {
  if (!run || connection.state !== 'connected') return [];
  const mine = run;
  const { token, guildId } = mine;
  try {
    const roles = await discordApi.getGuildRoles(token, guildId);
    if (run !== mine) return []; // moved to another Discord server meanwhile
    return (Array.isArray(roles) ? roles : [])
      .filter((r) => r && SNOWFLAKE.test(r.id) && r.id !== guildId && !r.managed) // not @everyone, not a bot's own role
      .sort((a, b) => b.position - a.position)
      .map((r) => ({ id: r.id, name: String(r.name) }));
  } catch (err) {
    logger.debug('Could not read the role names from Discord.', { err: serializeError(err, { includeStack: false }) });
    return [];
  }
}

// ---------------------------------------------------------------------------
// Commands

/**
 * The person behind an interaction, or null for one to ignore: another Discord
 * server, a direct message, another app, a bot.
 * @param {Run} mine
 * @param {any} i  the interaction as Discord sent it
 */
function memberOf(mine, i) {
  if (!i || i.guild_id !== mine.guildId || !i.member || !i.member.user) return null;
  if (i.application_id !== mine.appId) return null;
  const { user } = i.member;
  if (!SNOWFLAKE.test(String(user.id)) || user.bot) return null;
  if (!SNOWFLAKE.test(String(i.id)) || typeof i.token !== 'string') return null;
  // The account name, not the display name: display names aren't unique, so
  // anybody could look like somebody else in history.
  const name = String(user.username || 'unknown')
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '')
    .slice(0, 40);
  return { id: String(user.id), name, roles: strings(i.member.roles) };
}

/** Asked from the database on every use, so a change in the panel counts at once. */
function mayUse(serverId, member) {
  const { roleIds, userIds } = getAccess(serverId);
  return userIds.includes(member.id) || member.roles.some((r) => roleIds.includes(r));
}

const nameKey = (name) => String(name).trim().toLowerCase();

/**
 * The servers this member may use, each with the name to show. Two with the same
 * name get their id behind it, which is also in the panel's address bar.
 * @param {{ id: string, roles: string[] }} member
 */
function usableServers(member) {
  const usable = servers.listServers().filter((s) => mayUse(s.id, member));
  return usable.map((s) => {
    const same = usable.filter((o) => nameKey(o.display_name) === nameKey(s.display_name)).length > 1;
    const tail = same ? ` (${s.id})` : '';
    return { row: s, shown: s.display_name.slice(0, MAX_CHOICE_NAME - tail.length) + tail };
  });
}

/** What was typed or picked in the `server` option. */
function askedServer(i) {
  const option = (Array.isArray(i.data?.options) ? i.data.options : []).find((o) => o && o.name === 'server');
  return typeof option?.value === 'string' ? option.value.trim() : '';
}

/**
 * Handles one interaction. Never rejects.
 * @param {Run} mine
 * @param {any} i
 */
async function onInteraction(mine, i) {
  try {
    if (run !== mine) return;
    const member = memberOf(mine, i);
    if (!member) {
      logger.debug('Ignored a Discord interaction that is not from a member of the chosen server.');
      return;
    }
    if (i.type === AUTOCOMPLETE) await suggest(i, member);
    else if (i.type === COMMAND && Object.hasOwn(DESCRIPTIONS, String(i.data?.name))) await command(mine, i, member);
  } catch (err) {
    logger.warn('Handling a Discord command failed.', { err: serializeError(err) });
  }
}

/** The servers this member may use, narrowed by what they typed so far. */
async function suggest(i, member) {
  try {
    outsidePower.takeTurn(`discord-list:${member.id}`, SUGGESTIONS_PER_MIN);
  } catch {
    return; // the list stays as it is for a moment
  }
  const typed = askedServer(i).toLowerCase();
  const choices = usableServers(member)
    .filter((s) => s.shown.toLowerCase().includes(typed))
    .slice(0, MAX_CHOICES)
    .map((s) => ({ name: s.shown, value: s.row.id }));
  await discordApi
    .answerInteraction(i, { type: SUGGESTIONS, data: { choices } })
    .catch((err) =>
      logger.debug('Discord did not take a list of suggestions.', { err: serializeError(err, { includeStack: false }) })
    );
}

/** @param {Run} mine */
async function command(mine, i, member) {
  // First tell Discord the answer is coming, only to the person who asked. If
  // Discord doesn't take that (three seconds went by, or this is an old command
  // replayed after a reconnect), nobody is waiting: do nothing.
  try {
    await discordApi.answerInteraction(i, { type: DEFERRED_ANSWER, data: { flags: EPHEMERAL } });
  } catch (err) {
    logger.warn('Left a Discord command alone because Discord did not take the first answer in time.', {
      command: i.data.name,
      err: serializeError(err, { includeStack: false }),
    });
    return;
  }
  const content = await carryOut(mine, i.data.name, askedServer(i), member);
  await finishAnswer(mine, i, content);
}

async function finishAnswer(mine, i, content) {
  const message = { content, allowed_mentions: { parse: [] } };
  try {
    await discordApi.editAnswer(mine.appId, i, message).catch(async (err) => {
      if (err.httpStatus !== 429 || err.retryAfterMs > 30_000) throw err;
      await new Promise((resolve) => setTimeout(resolve, err.retryAfterMs).unref());
      await discordApi.editAnswer(mine.appId, i, message);
    });
  } catch (err) {
    // The action itself is done and in history; only the message is missing.
    logger.debug('Could not finish an answer in Discord.', { err: serializeError(err, { includeStack: false }) });
  }
}

/** Text from the panel inside a Discord message: shown as typed. */
const plain = (text) => String(text).replace(/[\\*_~`|<>[\]()#@:-]/g, '\\$&');

/**
 * Do what was asked and word the answer.
 * @param {Run} mine
 * @param {string} name    status, start, stop or restart
 * @param {string} asked   a server id from the suggestions, or a name somebody typed
 * @param {{ id: string, name: string, roles: string[] }} member
 */
async function carryOut(mine, name, asked, member) {
  const usable = usableServers(member);
  const picked = usable.filter((s) => s.row.id === asked);
  const matches = picked.length
    ? picked
    : usable.filter((s) => [s.shown, s.row.display_name].some((n) => nameKey(n) === nameKey(asked)));
  const found = matches.length === 1 ? matches[0].row : null;
  const label = found ? `**${plain(matches[0].shown)}**` : '';
  const turnKey = `discord:${member.id}`;
  try {
    if (matches.length > 1) {
      outsidePower.takeTurn(turnKey);
      return 'More than one server has that name, so nothing was done. Pick the one you mean from the list that opens while you type.';
    }
    if (name === 'status') {
      outsidePower.takeTurn(turnKey);
      if (!found) throw httpError(404, 'Server not found.');
      return statusText(label, serverStatusView(found), operationOn(found.id));
    }
    const row = await outsidePower.requestPower({
      action: name,
      serverId: found ? found.id : asked,
      actor: `Discord: ${member.name} (${member.id})`,
      via: 'from Discord',
      turnKey,
      // Asked again now, not when the command came in; a bot that was just turned off covers nothing.
      covers: (serverId) => run === mine && mayUse(serverId, member),
      details: { discordUserId: member.id },
    });
    if (name === 'stop') return `${label} has stopped.`;
    return serverStatusView(row).state === 'running'
      ? `${label} is running.`
      : `${label} is starting. Use /status to see when it is ready.`;
  } catch (err) {
    if (err.status === 404) return 'There is no server by that name that you may use.';
    // Below 500 the words are outsidePower's own. Anything else stays in the panel.
    if (err.status && err.status < 500) return label ? `${label}: ${err.message}` : err.message;
    logger.error('A server action asked for from Discord failed.', {
      serverId: found?.id,
      action: name,
      err: serializeError(err),
    });
    return `That did not work on ${label || 'the server'}. Somebody with access to the panel can see why.`;
  }
}

/**
 * @param {string} label
 * @param {ReturnType<typeof serverStatusView>} view
 * @param {string | null} operation  what the panel is doing on the server right now
 */
function statusText(label, view, operation) {
  if (view.state === 'crashed') return `${label} has crashed.`;
  if (view.state === 'sleeping') return `${label} is asleep.${view.joinWakes ? ' Join it to wake it up.' : ''}`;
  if (view.state !== 'running') return `${label} is ${view.state}.`;
  // The row says running until the world is saved and the server has exited.
  if (operation === 'stop') return `${label} is stopping.`;
  if (operation === 'restart') return `${label} is restarting.`;
  const parts = [`${label} is running.`];
  if (view.players) parts.push(`Players: ${view.players.online} of ${view.players.max}.`);
  if (view.uptimeSeconds !== null) {
    const minutes = Math.floor(view.uptimeSeconds / 60);
    parts.push(minutes < 60 ? `Up for ${minutes} min.` : `Up for ${Math.floor(minutes / 60)} h ${minutes % 60} min.`);
  }
  return parts.join(' ');
}

module.exports = {
  getState,
  setConfig,
  removeToken,
  getAccess,
  setAccess,
  listAccess,
  listRoles,
  start,
  stop,
  REASONS,
  MAX_LISTED,
  TOO_MANY_LISTED,
  // Exported for tests: short waits instead of Discord's.
  _setTiming: (t) => {
    timing = t;
  },
};
