'use strict';

// Automations: "when this happens on a server, do that". This module keeps them
// (create, change, turn on and off, delete) and says who may; engine.js notices
// what happens and acts.

const path = require('node:path');
const { nanoid } = require('nanoid');
const db = require('../db');
const httpError = require('../utils/httpError');
const { recordEvent } = require('../events');
const permissions = require('../services/permissions');
const logger = require('../logger')(path.basename(__filename));
const { EVENTS, ACTIONS, PLACEHOLDERS, EXAMPLES, placeholdersFor } = require('./catalog');
const commands = require('./commands');

const MAX_PER_SERVER = 30;
const MAX_TEXT = 256;

/** @typedef {{ id: string, username?: string, role: string }} User */

/**
 * @typedef {object} Automation
 * @property {string} id
 * @property {string} serverId
 * @property {string} event
 * @property {number} [minutes]
 * @property {number} [gb]
 * @property {string} action
 * @property {string} [text]
 * @property {string} [command]
 * @property {boolean} enabled
 * @property {string | null} ownerId
 * @property {string | null} offReason
 * @property {number} armedAt when it was last saved or turned on (ms)
 * @property {boolean} tripped a low-disk one that has fired and waits for the space to come back
 * @property {number} runs
 * @property {number | null} lastRunAt when it last did or skipped something (ms)
 * @property {number | null} lastTryAt when it last really tried, so without the skipped ones (ms)
 * @property {string | null} lastStatus 'ok' | 'answered' | 'skipped' | 'failed'
 * @property {string | null} lastNote
 * @property {string | null} lastAnswer what the server said to its command, in the server's own words
 */

function parse(json) {
  try {
    return JSON.parse(json || '{}');
  } catch {
    return {};
  }
}

/** @returns {Automation} */
function hydrate(row) {
  return {
    id: row.id,
    serverId: row.server_id,
    event: row.event,
    ...parse(row.event_json),
    action: row.action,
    ...parse(row.action_json),
    enabled: Boolean(row.enabled),
    ownerId: row.owner_id,
    offReason: row.off_reason,
    armedAt: row.armed_at,
    tripped: Boolean(row.tripped),
    runs: row.runs,
    lastRunAt: row.last_run_at,
    lastTryAt: row.last_try_at,
    lastStatus: row.last_status,
    lastNote: row.last_note,
    lastAnswer: row.last_answer,
  };
}

/** @param {string} serverId */
function list(serverId) {
  return db.all('SELECT * FROM automations WHERE server_id = ? ORDER BY created_at, rowid', serverId).map(hydrate);
}

/** @param {string} serverId @param {string} id */
function get(serverId, id) {
  const row = db.get('SELECT * FROM automations WHERE id = ? AND server_id = ?', id, serverId);
  if (!row) throw httpError(404, 'That automation no longer exists.');
  return hydrate(row);
}

/** The ones that are on, on servers that still exist. @param {{ serverId?: string, event?: string }} [filter] */
function listEnabled({ serverId, event } = {}) {
  return db
    .all(
      `SELECT a.* FROM automations a JOIN servers s ON s.id = a.server_id AND s.deleted_at IS NULL
        WHERE a.enabled = 1 AND a.server_id = COALESCE(?, a.server_id) AND a.event = COALESCE(?, a.event)
        ORDER BY a.created_at, a.rowid`,
      serverId ?? null,
      event ?? null
    )
    .map(hydrate);
}

const lowerFirst = (text) => text.charAt(0).toLowerCase() + text.slice(1);
const howLong = (minutes) => (minutes === 1 ? 'a minute' : minutes === 60 ? 'an hour' : `${minutes} minutes`);

/** "When everyone has left for 5 minutes" @param {{ event: string, minutes?: number, gb?: number }} a */
function whenText(a) {
  return EVENTS[a.event].when.replace('{minutes}', howLong(a.minutes)).replace('{gb}', String(a.gb));
}

/** "When a player joins, say something in chat" @param {{ event: string, action: string, minutes?: number, gb?: number }} a */
function sentence(a) {
  return `${whenText(a)}, ${ACTIONS[a.action].does}`;
}

const andList = (words) => words.join(' and ');

/**
 * The permissions this user lacks for an action on a server, by label. Making an
 * automation takes the console permission, and what it does takes its own.
 * @param {User | null | undefined} user
 * @param {string} serverId
 * @param {string} action
 * @returns {string[]}
 */
function missingPermissions(user, serverId, action) {
  const needed = /** @type {permissions.Capability[]} */ ([...new Set(['console', ACTIONS[action].capability])]);
  return needed
    .filter((cap) => !permissions.can(user, serverId, cap))
    .map((cap) => permissions.CAPABILITY_INFO[cap].label);
}

/** @param {User} user @param {string} serverId @param {string} action */
function assertAllowed(user, serverId, action) {
  const missing = missingPermissions(user, serverId, action);
  if (!missing.length) return;
  throw httpError(
    403,
    `To ${ACTIONS[action].does} from an automation, you need the ${andList(missing)} permission${missing.length > 1 ? 's' : ''} on this server.`
  );
}

/** What a person typed, checked and in the shape it is stored in. */
function validate(input) {
  const event = Object.hasOwn(EVENTS, input.event) ? EVENTS[input.event] : null;
  if (!event) throw httpError(400, 'Pick what the automation waits for.');
  const action = Object.hasOwn(ACTIONS, input.action) ? ACTIONS[input.action] : null;
  if (!action) throw httpError(400, 'Pick what the automation does.');
  if (!event.actions.includes(input.action)) {
    throw httpError(400, `An automation can't ${action.does} ${event.when.replace(/^When/, 'when').split(' {')[0]}.`);
  }
  /** @type {Record<string, number>} */
  const eventOptions = {};
  if (event.option) {
    const { key, choices, fallback, label } = event.option;
    const value = Number(input[key] ?? fallback);
    if (!choices.includes(value)) throw httpError(400, `${label}: pick one of the choices.`);
    eventOptions[key] = value;
  }
  /** @type {Record<string, string>} */
  const actionOptions = {};
  if (action.input === 'text') {
    const text = String(input.text ?? '')
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .trim();
    if (!text) throw httpError(400, 'Type the message to send.');
    if (text.length > MAX_TEXT) throw httpError(400, `A message can be up to ${MAX_TEXT} characters long.`);
    const allowed = placeholdersFor(input.event, input.action);
    for (const [token, name] of text.matchAll(commands.PLACEHOLDER_RE)) {
      if (allowed.includes(name)) continue;
      throw httpError(400, `${token} can't be used here. These can: ${allowed.map((n) => `{${n}}`).join(', ')}.`);
    }
    actionOptions.text = text;
  } else if (action.input === 'command') {
    const command = commands.clean(input.command);
    const problem = commands.problem(command, { player: Boolean(event.player) });
    if (problem) throw httpError(400, problem);
    actionOptions.command = command;
  }
  return { event: input.event, eventOptions, action: input.action, actionOptions };
}

function recordChange(serverId, user, summary, automationId) {
  recordEvent({
    serverId,
    actor: user.username || 'system',
    type: 'automation-config',
    summary,
    details: { automationId },
  });
}

/**
 * @param {string} serverId
 * @param {Record<string, any>} input
 * @param {User} user
 */
function create(serverId, input, user) {
  const spec = validate(input);
  assertAllowed(user, serverId, spec.action);
  if (db.get('SELECT COUNT(*) AS n FROM automations WHERE server_id = ?', serverId).n >= MAX_PER_SERVER) {
    throw httpError(409, `A server can have up to ${MAX_PER_SERVER} automations. Delete one you don't need first.`);
  }
  const id = `auto_${nanoid(8)}`;
  db.run(
    `INSERT INTO automations (id, server_id, event, event_json, action, action_json, enabled, owner_id, armed_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    id,
    serverId,
    spec.event,
    JSON.stringify(spec.eventOptions),
    spec.action,
    JSON.stringify(spec.actionOptions),
    user.id,
    Date.now()
  );
  const saved = get(serverId, id);
  recordChange(serverId, user, `Automation added: ${lowerFirst(sentence(saved))}.`, id);
  logger.info('Added an automation.', { serverId, automationId: id, event: spec.event, action: spec.action });
  return saved;
}

/**
 * Save another version. It then acts for the person who saved it, so they need
 * the permissions for what it did and for what it does now.
 */
function update(serverId, id, input, user) {
  const before = get(serverId, id);
  assertAllowed(user, serverId, before.action);
  const spec = validate(input);
  assertAllowed(user, serverId, spec.action);
  db.run(
    `UPDATE automations SET event = ?, event_json = ?, action = ?, action_json = ?, owner_id = ?, armed_at = ?,
            tripped = 0, off_reason = NULL, last_status = NULL, last_note = NULL, last_answer = NULL WHERE id = ?`,
    spec.event,
    JSON.stringify(spec.eventOptions),
    spec.action,
    JSON.stringify(spec.actionOptions),
    user.id,
    Date.now(),
    id
  );
  require('./engine').forget(id);
  const saved = get(serverId, id);
  recordChange(serverId, user, `Automation changed: ${lowerFirst(sentence(saved))}.`, id);
  logger.info('Changed an automation.', { serverId, automationId: id, event: spec.event, action: spec.action });
  return saved;
}

/** Turning one on makes it act for whoever turned it on. */
function setEnabled(serverId, id, enabled, user) {
  const a = get(serverId, id);
  assertAllowed(user, serverId, a.action);
  require('./engine').forget(id);
  if (enabled) {
    db.run(
      `UPDATE automations SET enabled = 1, owner_id = ?, off_reason = NULL, armed_at = ?, tripped = 0,
              last_status = NULL, last_note = NULL, last_answer = NULL WHERE id = ?`,
      user.id,
      Date.now(),
      id
    );
  } else {
    db.run('UPDATE automations SET enabled = 0, off_reason = NULL WHERE id = ?', id);
  }
  recordChange(serverId, user, `Automation turned ${enabled ? 'on' : 'off'}: ${lowerFirst(sentence(a))}.`, id);
  logger.info('Switched an automation.', { serverId, automationId: id, enabled });
  return get(serverId, id);
}

function remove(serverId, id, user) {
  const a = get(serverId, id);
  assertAllowed(user, serverId, a.action);
  db.run('DELETE FROM automations WHERE id = ?', id);
  recordChange(serverId, user, `Automation deleted: ${lowerFirst(sentence(a))}.`, id);
  logger.info('Deleted an automation.', { serverId, automationId: id });
}

/**
 * Why the person an automation acts for can't have it do this any more, or null.
 * Read when it runs, never when it was saved.
 * @param {Automation} a
 * @returns {string | null}
 */
function ownerProblem(a) {
  const owner = a.ownerId ? require('../services/auth').getUser(a.ownerId) : null;
  if (!owner) return 'the account of the person who set it up is gone';
  // No name and no permission: everyone who sees the server reads this, and who
  // may do what is for admins (see hiddenEventTypes in services/permissions.js).
  return missingPermissions(owner, a.serverId, a.action).length
    ? 'the person who set it up may no longer do that on this server'
    : null;
}

/** What the list says about one that was turned off for its owner. @param {string} reason */
const offText = (reason) => `Off, because ${reason}. Whoever turns it on again takes it over.`;

/**
 * The automations of a server the way the tab shows them. A command and the
 * server's answer to it are shown only to people who may use the console, because they
 * can hold more than a viewer should read.
 * @param {string} serverId
 * @param {User} user
 */
function listFor(serverId, user) {
  const seesCommands = permissions.can(user, serverId, 'console');
  const engine = require('./engine');
  return list(serverId).map((a) => {
    const paused = a.enabled ? engine.pausedUntil(a.id) : null;
    const blocked = a.enabled ? ownerProblem(a) : null;
    return {
      id: a.id,
      event: a.event,
      minutes: a.minutes,
      gb: a.gb,
      action: a.action,
      text: a.text,
      command: seesCommands ? a.command : undefined,
      enabled: a.enabled && !blocked,
      when: whenText(a),
      does: ACTIONS[a.action].label,
      sentence: sentence(a),
      offReason: a.offReason || (blocked ? offText(blocked) : null),
      paused: Boolean(paused),
      runs: a.runs,
      lastRunAt: a.lastRunAt,
      lastStatus: a.lastStatus,
      lastNote: a.lastNote,
      lastAnswer: seesCommands ? a.lastAnswer : undefined,
      canEdit: missingPermissions(user, serverId, a.action).length === 0,
    };
  });
}

/**
 * Everything the form needs: what there is to pick from, what this user may not
 * use, and the ready-made ones.
 * @param {{ id: string, display_name: string }} server
 * @param {User} user
 */
function formData(server, user) {
  const discord = require('../integrations/discord').getConfig(server.id);
  const { players } = require('../services/liveCache').get(server.id);
  return {
    events: Object.entries(EVENTS).map(([key, e]) => ({
      key,
      label: e.label,
      player: Boolean(e.player),
      option: e.option || null,
      actions: e.actions.map((action) => ({ key: action, placeholders: placeholdersFor(key, action) })),
    })),
    actions: Object.entries(ACTIONS).map(([key, a]) => ({
      key,
      label: a.label,
      input: a.input || null,
      missing: missingPermissions(user, server.id, key),
    })),
    placeholders: Object.entries(PLACEHOLDERS).map(([key, p]) => ({
      key,
      label: p.label,
      sample: key === 'server' ? server.display_name : p.sample,
    })),
    examples: EXAMPLES.map((e, index) => {
      const missing = missingPermissions(user, server.id, e.action);
      if (!missing.length) return { ...e, index, allowed: true };
      return { ...e, index, allowed: false, help: `${e.help} You need the ${andList(missing)} permission for this.` };
    }),
    discordReady: discord.enabled && discord.hasWebhook,
    players: players ? players.names : [],
  };
}

module.exports = {
  list,
  get,
  listEnabled,
  listFor,
  formData,
  create,
  update,
  setEnabled,
  remove,
  validate,
  assertAllowed,
  ownerProblem,
  offText,
  sentence,
  lowerFirst,
  hydrate,
  MAX_PER_SERVER,
};
