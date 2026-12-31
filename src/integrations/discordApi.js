'use strict';

// The few calls the Discord bot makes to Discord's HTTP API, and nothing else.
//
// Two kinds of secret pass through here: the bot token (a header) and each
// command's interaction token (part of the URL). So an error from this module
// names the call in words and never carries a URL, a header or a request body.
//
// Facts from Discord's docs (docs.discord.com/developers): reference (base URL,
// `Authorization: Bot …`, the User-Agent form), topics/rate-limits (429 with
// retry_after in seconds), interactions/receiving-and-responding and
// interactions/application-commands (the callback, edit and bulk-overwrite routes).

const pkg = require('../../package.json');

const REPO_URL = String(pkg.repository?.url || '')
  .replace(/^git\+/, '')
  .replace(/\.git$/, '');
const USER_AGENT = `DiscordBot (${REPO_URL}, ${pkg.version})`;

// Where Discord lives. An object so the tests can point it at a stand-in on this
// machine; no setting or environment variable reaches it, because whoever could
// change it would be sent the bot token.
const endpoints = {
  api: 'https://discord.com/api/v10',
  /** @param {URL} url */
  isGateway: (url) => url.protocol === 'wss:' && /(^|\.)discord\.gg$/.test(url.hostname),
};

class DiscordApiError extends Error {
  /**
   * @param {string} what
   * @param {{ status?: number, code?: number, retryAfterMs?: number }} [info]  status 0 = no answer
   */
  constructor(what, { status = 0, code, retryAfterMs = 0 } = {}) {
    super(status ? `Discord answered ${status} to: ${what}` : `Discord did not answer: ${what}`);
    this.name = 'DiscordApiError';
    this.httpStatus = status;
    this.discordCode = code;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * @param {string} method
 * @param {string} path
 * @param {{ what: string, token?: string, body?: unknown, timeoutMs?: number }} opts
 *   what: the call in words, for errors and logs
 */
async function call(method, path, { what, token, body, timeoutMs = 10_000 }) {
  let res;
  let text;
  try {
    res = await fetch(endpoints.api + path, {
      method,
      headers: {
        'User-Agent': USER_AGENT,
        ...(token ? { Authorization: `Bot ${token}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error', // never carry a token somewhere else
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch {
    throw new DiscordApiError(what); // the original error can name the URL
  }
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* an error page in front of the API; the status says enough */
  }
  if (!res.ok) {
    const seconds = Number(json?.retry_after ?? res.headers.get('retry-after'));
    throw new DiscordApiError(what, {
      status: res.status,
      code: typeof json?.code === 'number' ? json.code : undefined,
      retryAfterMs: res.status === 429 && seconds > 0 ? Math.ceil(seconds * 1000) : 0,
    });
  }
  return json;
}

/** The app the token belongs to: id, name, and whether its commands go to a web address instead. */
const getApplication = (token) => call('GET', '/applications/@me', { token, what: 'read the application' });

/** Where to connect, and how many new sessions are left today. */
const getGateway = (token) => call('GET', '/gateway/bot', { token, what: 'read the gateway address' });

/** Replace the app's slash commands in one Discord server. An empty list removes them. */
const setGuildCommands = (token, appId, guildId, commands) =>
  call('PUT', `/applications/${appId}/guilds/${guildId}/commands`, {
    token,
    body: commands,
    what: 'register the slash commands',
  });

const getGuildRoles = (token, guildId) =>
  call('GET', `/guilds/${guildId}/roles`, { token, what: 'read the role names' });

/** First answer to an interaction. Discord drops the interaction after three seconds. */
const answerInteraction = (interaction, response) =>
  call('POST', `/interactions/${interaction.id}/${encodeURIComponent(interaction.token)}/callback`, {
    body: response,
    timeoutMs: 2_800,
    what: 'answer a command',
  });

/** Replace the "thinking" message. Works for 15 minutes after the command. */
const editAnswer = (appId, interaction, message) =>
  call('PATCH', `/webhooks/${appId}/${encodeURIComponent(interaction.token)}/messages/@original`, {
    body: message,
    what: 'finish the answer to a command',
  });

module.exports = {
  DiscordApiError,
  endpoints,
  getApplication,
  getGateway,
  setGuildCommands,
  getGuildRoles,
  answerInteraction,
  editAnswer,
};
