'use strict';

// Automations: "when this happens on a server, do that". This module keeps them
// (create, change, turn on and off, delete) and says who may; engine.js notices
// what happens and acts.
//
// One can be for several servers. What it waits for and does is there once (a
// Definition). Each server has its own part (an Automation, as the engine sees
// it): the switch, whom it acts for, the limits and how it went. Whoever changes
// what it does needs the permissions on every server it is for, and never learns
// more about the others than that they may not.
//
// One for every server is an admin's: it acts for an admin on all of them, and
// goes off on all of them when that person is no longer one. Others can switch it
// on the servers where they hold the permissions.

const path = require('node:path');
const { nanoid } = require('nanoid');
const db = require('../db');
const httpError = require('../utils/httpError');
const { recordEvent } = require('../events');
const permissions = require('../services/permissions');
const logger = require('../logger')(path.basename(__filename));
const { EVENTS, ACTIONS, PLACEHOLDERS, EXAMPLES, placeholdersFor } = require('./catalog');
const commands = require('./commands');

const MAX_PER_SERVER = 30; // picked for it; those for every server are counted by themselves
const MAX_EVERYWHERE = 30;
const JOINS_AT_ONCE = 100; // a few milliseconds of work, then the next look goes on
const MAX_TEXT = 256;

/** @typedef {{ id: string, username?: string, role: string }} User */

/**
 * @typedef {object} Definition
 * @property {string} id
 * @property {'servers' | 'all'} scope all: also the servers added later
 * @property {string} event
 * @property {string} action
 * @property {string | null} setBy who last saved it; one for every server acts for this person
 * @property {boolean} enabled its own switch, for the servers that join
 * @property {boolean} startsOn whether a server that joins now is switched on
 * @property {string[]} servers the ones it has a part on
 */

/**
 * An automation on one server.
 * @typedef {object} Automation
 * @property {string} id
 * @property {string} key id and server, for what is counted per server
 * @property {'servers' | 'all'} scope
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
    key: `${row.id}@${row.server_id}`,
    scope: row.scope,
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

// Both have an owner: p.* has whom it acts for on that server.
const PARTS = `SELECT a.id, a.scope, a.event, a.event_json, a.action, a.action_json, p.*
  FROM automation_servers p JOIN automations a ON a.id = p.automation_id
  JOIN servers s ON s.id = p.server_id AND s.deleted_at IS NULL`;
const IN_ORDER = 'ORDER BY a.created_at, a.rowid';

/** @param {string} serverId */
function list(serverId) {
  return db.all(`${PARTS} WHERE p.server_id = ? ${IN_ORDER}`, serverId).map(hydrate);
}

const gone = () => httpError(404, 'That automation no longer exists.');

/** @param {string} serverId @param {string} id */
function get(serverId, id) {
  const row = db.get(`${PARTS} WHERE p.server_id = ? AND a.id = ?`, serverId, id);
  if (!row) throw gone();
  return hydrate(row);
}

/** The ones that are on, on servers that still exist. @param {{ serverId?: string, event?: string }} [filter] */
function listEnabled({ serverId, event } = {}) {
  return db
    .all(
      `${PARTS} WHERE p.enabled = 1 AND p.server_id = COALESCE(?, p.server_id) AND a.event = COALESCE(?, a.event) ${IN_ORDER}`,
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
 * @param {typeof permissions.can} [can] one that remembers, for a whole list
 * @returns {string[]}
 */
function missingPermissions(user, serverId, action, can = permissions.can) {
  const needed = /** @type {permissions.Capability[]} */ ([...new Set(['console', ACTIONS[action].capability])]);
  return needed.filter((cap) => !can(user, serverId, cap)).map((cap) => permissions.CAPABILITY_INFO[cap].label);
}

/** @param {User} user @param {string} serverId @param {string} action @param {string} [name] to say which server */
function assertAllowed(user, serverId, action, name = 'this server') {
  const missing = missingPermissions(user, serverId, action);
  if (!missing.length) return;
  throw httpError(
    403,
    `To ${ACTIONS[action].does} from an automation, you need the ${andList(missing)} permission${missing.length > 1 ? 's' : ''} on ${name}.`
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

let inside = false;
/** All of it or nothing. Transactions don't nest, and what is done together here is also done alone. @param {() => void} work */
function together(work) {
  if (inside) return work();
  inside = true;
  try {
    db.transaction(work);
  } finally {
    inside = false;
  }
}

const nameOf = (serverId) => db.get('SELECT display_name FROM servers WHERE id = ?', serverId)?.display_name;
const mayDo = (user, serverId, action, can = permissions.can) =>
  missingPermissions(user, serverId, action, can).length === 0;

/** The person, or null when the account is gone. @param {string | null} id @returns {User | null} */
const person = (id) => (id ? require('../services/auth').getUser(id) : null);
const isAdmin = (user) => user?.role === 'admin';

/** permissions.can() and person() for a whole list: each person and server is looked up once. */
function lookup() {
  /** @type {Map<string, string[]>} */
  const caps = new Map();
  /** @type {Map<string | null, User | null>} */
  const people = new Map();
  /** @type {typeof permissions.can} */
  const can = (user, serverId, cap) => {
    const key = `${user?.id} ${serverId}`;
    if (!caps.has(key)) caps.set(key, permissions.effective(user, serverId));
    return /** @type {string[]} */ (caps.get(key)).includes(cap);
  };
  const who = (id) => {
    if (!people.has(id)) people.set(id, person(id));
    return people.get(id) ?? null;
  };
  return { can, who };
}

/** Whether this user may know of a server. A missing one and a hidden one are the same to them. */
function sees(user, serverId) {
  const there = db.get('SELECT 1 AS x FROM servers WHERE id = ? AND deleted_at IS NULL', serverId);
  return Boolean(there) && permissions.can(user, serverId, 'view');
}

/** @returns {Definition} */
function toDefinition(row, parts) {
  const { id, event, action, scope, owner_id: setBy } = row;
  const enabled = Boolean(row.enabled);
  // With every server switched off, one that joins is off too.
  const startsOn = enabled && (!parts.length || parts.some((p) => p.enabled));
  return { id, scope, event, action, setBy, enabled, startsOn, servers: parts.map((p) => p.server_id) };
}

/** @param {string} id @returns {Definition | null} */
function definition(id) {
  const row = db.get('SELECT * FROM automations WHERE id = ?', id);
  return row
    ? toDefinition(
        row,
        db.all('SELECT server_id, enabled FROM automation_servers WHERE automation_id = ? ORDER BY rowid', id)
      )
    : null;
}

/** An automation as far as this user may know of it: one on hidden servers only doesn't exist. */
function definitionFor(user, id) {
  const def = definition(id);
  if (!def || !(def.servers.some((s) => permissions.can(user, s, 'view')) || isTheirs(user, def))) throw gone();
  return def;
}

/** One for every server stays when the last server is deleted. Only admins see it then. */
const isTheirs = (user, def) => def.scope === 'all' && isAdmin(user);

/** Whether this user may change what it does: on every server it is for, not only on those they see. */
function mayManage(user, def, can = permissions.can) {
  if (def.scope === 'all') return isAdmin(user);
  return def.servers.every((serverId) => mayDo(user, serverId, def.action, can));
}

function assertManages(user, def) {
  if (def.scope === 'servers' && def.servers.length === 1) assertAllowed(user, def.servers[0], def.action);
  else if (!mayManage(user, def)) {
    throw httpError(
      403,
      def.scope === 'all'
        ? 'Only an admin can change an automation that is for every server.'
        : // Says nothing about which servers, or how many: there may be some this user can't see.
          'Only someone with the permissions on every server it is for can change this automation.'
    );
  }
}

function addPart(id, serverId, ownerId, enabled) {
  db.run(
    'INSERT INTO automation_servers (automation_id, server_id, owner_id, enabled, armed_at) VALUES (?, ?, ?, ?, ?)',
    id,
    serverId,
    ownerId,
    enabled ? 1 : 0,
    Date.now()
  );
}

/**
 * Turn it off because the person it acts for may no longer have it do this, and
 * say so in the history. One for every server goes off on all of them.
 * @param {Automation} a @param {string} problem
 */
function turnOff(a, problem) {
  if (a.scope === 'all') turnOffEverywhere(a.id, problem);
  else turnOffPart(a, problem);
}

function turnOffPart(a, problem) {
  db.run(
    'UPDATE automation_servers SET enabled = 0, off_reason = ? WHERE automation_id = ? AND server_id = ?',
    offText(problem, a.scope),
    a.id,
    a.serverId
  );
  recordEvent({
    serverId: a.serverId,
    actor: 'automation',
    type: 'automation-off',
    summary: `Automation turned off, because ${problem}: ${lowerFirst(sentence(a))}.`,
    details: { automationId: a.id },
  });
  logger.warn('Turned off an automation whose owner may no longer run it.', {
    serverId: a.serverId,
    automationId: a.id,
  });
}

function turnOffEverywhere(id, problem) {
  together(() => {
    db.run('UPDATE automations SET enabled = 0 WHERE id = ?', id);
    for (const row of db.all(`${PARTS} WHERE a.id = ? AND p.enabled = 1`, id)) turnOffPart(hydrate(row), problem);
  });
}

/**
 * Turn off the parts that are switched on and held back only by whom they act for.
 * Before anybody takes one over: it must not come back by itself with the new owner.
 * @param {string} id @param {(serverId: string) => boolean} [where]
 */
function turnOffHeldBack(id, where = () => true) {
  for (const row of db.all(`${PARTS} WHERE a.id = ? AND p.enabled = 1`, id)) {
    const problem = ownerProblem(hydrate(row));
    if (!problem || !where(row.server_id)) continue;
    turnOff(hydrate(row), problem);
    if (row.scope === 'all') return; // that was all of them
  }
}

/**
 * "Every server" means the later ones too: give each server that has none yet its
 * part. Also turns off the ones whose admin is gone, and clears away an automation
 * whose only server went without dropServer().
 */
function coverNewServers() {
  db.run(NOT_FOR_ANY);
  const NO_ADMIN = "NOT EXISTS (SELECT 1 FROM users u WHERE u.id = a.owner_id AND u.role = 'admin')";
  const left = db.all(
    `${PARTS} WHERE a.scope = 'all' AND ${NO_ADMIN} AND (a.enabled = 1 OR p.enabled = 1) GROUP BY a.id`
  );
  for (const a of left.map(hydrate)) turnOffEverywhere(a.id, ownerProblem(a));
  const open = db.all(
    `SELECT a.id, a.owner_id, s.id AS server_id FROM automations a JOIN servers s ON s.deleted_at IS NULL
      WHERE a.scope = 'all' AND NOT ${NO_ADMIN}
        AND NOT EXISTS (SELECT 1 FROM automation_servers p WHERE p.automation_id = a.id AND p.server_id = s.id)
      ORDER BY s.rowid, a.rowid LIMIT ${JOINS_AT_ONCE}`
  );
  if (!open.length) return;
  /** @type {Map<string, boolean>} */
  const startsOn = new Map();
  together(() => {
    for (const { id, owner_id: ownerId, server_id: serverId } of open) {
      if (!startsOn.has(id)) startsOn.set(id, Boolean(definition(id)?.startsOn));
      const on = Boolean(startsOn.get(id));
      addPart(id, serverId, ownerId, on);
      const owner = /** @type {User} */ (person(ownerId));
      recordChange(
        serverId,
        owner,
        `Automation added, because it is for every server: ${lowerFirst(sentence(get(serverId, id)))}. It acts for ${owner.username}${on ? '' : ', and is turned off'}.`,
        id
      );
    }
  });
  logger.info('Added the automations for every server to new servers.', { count: open.length });
}

/**
 * The servers to save an automation for, each checked.
 * @param {{ scope: 'servers' | 'all', serverIds: string[] }} target @param {User} user @param {string} action
 */
function serversFor({ scope, serverIds }, user, action) {
  if (scope === 'all') {
    if (!isAdmin(user))
      throw httpError(403, 'Only an admin can have an automation for every server. Pick the servers.');
    return db.all('SELECT id FROM servers WHERE deleted_at IS NULL').map((s) => s.id);
  }
  const ids = [...new Set(serverIds)];
  if (!ids.length) throw httpError(400, 'Pick at least one server.');
  for (const id of ids) {
    if (!sees(user, id)) throw httpError(404, 'Server not found.');
    assertAllowed(user, id, action, ids.length > 1 ? nameOf(id) : undefined);
  }
  return ids;
}

function assertRoomEverywhere() {
  if (db.get("SELECT COUNT(*) AS n FROM automations WHERE scope = 'all'").n < MAX_EVERYWHERE) return;
  throw httpError(
    409,
    `There can be up to ${MAX_EVERYWHERE} automations for every server, and there are that many. Delete one you don't need first.`
  );
}

function assertRoom(serverId) {
  const { n } = db.get(
    "SELECT COUNT(*) AS n FROM automation_servers p JOIN automations a ON a.id = p.automation_id WHERE a.scope = 'servers' AND p.server_id = ?",
    serverId
  );
  if (n < MAX_PER_SERVER) return;
  throw httpError(
    409,
    `A server can have up to ${MAX_PER_SERVER} automations, and ${nameOf(serverId)} has them. Delete one you don't need first.`
  );
}

/**
 * @param {string | { scope: 'servers' | 'all', serverIds: string[] }} target one server, or which ones
 * @param {Record<string, any>} input
 * @param {User} user
 * @returns {{ id: string }} as it is on the first of its servers, when there is one
 */
function create(target, input, user) {
  const spec = validate(input);
  const { scope, serverIds } =
    typeof target === 'string' ? { scope: /** @type {const} */ ('servers'), serverIds: [target] } : target;
  const servers = serversFor({ scope, serverIds }, user, spec.action);
  if (scope === 'all') assertRoomEverywhere();
  else servers.forEach(assertRoom);
  const id = `auto_${nanoid(8)}`;
  together(() => {
    db.run(
      'INSERT INTO automations (id, scope, event, event_json, action, action_json, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      scope,
      spec.event,
      JSON.stringify(spec.eventOptions),
      spec.action,
      JSON.stringify(spec.actionOptions),
      user.id
    );
    for (const serverId of servers) {
      addPart(id, serverId, user.id, true);
      recordChange(serverId, user, `Automation added: ${lowerFirst(sentence(get(serverId, id)))}.`, id);
    }
  });
  logger.info('Added an automation.', { automationId: id, scope, servers: servers.length, action: spec.action });
  return servers.length ? get(servers[0], id) : { id };
}

/**
 * Save another version, for the same servers or for others. It then acts for the
 * person who saved it, so they need the permissions for what it did and for what
 * it does now, on every server it was and will be for. The switches stay as they are.
 * @param {string} id
 * @param {Record<string, any>} input
 * @param {User} user
 * @param {{ scope: 'servers' | 'all', serverIds: string[] }} target
 */
function change(id, input, user, { scope, serverIds }) {
  const before = definitionFor(user, id);
  assertManages(user, before);
  const spec = validate(input);
  const servers = serversFor({ scope, serverIds }, user, spec.action);
  const had = new Set(before.servers);
  if (scope === 'servers') servers.filter((s) => before.scope === 'all' || !had.has(s)).forEach(assertRoom);
  else if (before.scope !== 'all') assertRoomEverywhere();
  const engine = require('./engine');
  together(() => {
    turnOffHeldBack(id);
    const { startsOn } = /** @type {Definition} */ (definition(id));
    for (const serverId of before.servers) {
      const old = get(serverId, id);
      engine.forget(old.key);
      if (servers.includes(serverId)) continue;
      db.run('DELETE FROM automation_servers WHERE automation_id = ? AND server_id = ?', id, serverId);
      recordChange(serverId, user, `Automation deleted: ${lowerFirst(sentence(old))}.`, id);
    }
    db.run(
      'UPDATE automations SET scope = ?, event = ?, event_json = ?, action = ?, action_json = ?, owner_id = ? WHERE id = ?',
      scope,
      spec.event,
      JSON.stringify(spec.eventOptions),
      spec.action,
      JSON.stringify(spec.actionOptions),
      user.id,
      id
    );
    db.run(
      `UPDATE automation_servers SET owner_id = ?, armed_at = ?, tripped = 0, off_reason = NULL,
              last_status = NULL, last_note = NULL, last_answer = NULL WHERE automation_id = ?`,
      user.id,
      Date.now(),
      id
    );
    for (const serverId of servers) {
      if (!had.has(serverId)) addPart(id, serverId, user.id, startsOn);
      const what = had.has(serverId) ? 'changed' : 'added';
      recordChange(serverId, user, `Automation ${what}: ${lowerFirst(sentence(get(serverId, id)))}.`, id);
    }
  });
  logger.info('Changed an automation.', { automationId: id, scope, servers: servers.length, action: spec.action });
}

/**
 * Change and delete by the address of one server are for an automation of that server
 * alone: whoever names one server must not reach the others with it.
 */
function assertNotShared(serverId, id, user) {
  assertAllowed(user, serverId, get(serverId, id).action);
  const def = /** @type {Definition} */ (definition(id));
  if (def.scope === 'servers' && def.servers.length === 1) return;
  throw httpError(
    409,
    'This automation is for several servers. Change or delete it on the Schedules page, under Automations.'
  );
}

/** @param {string} serverId @param {string} id @param {Record<string, any>} input @param {User} user */
function update(serverId, id, input, user) {
  assertNotShared(serverId, id, user);
  change(id, input, user, { scope: 'servers', serverIds: [serverId] });
  return get(serverId, id);
}

/**
 * For whom it acts once this user has turned it on. On picked servers that is them, on
 * that server. One for every server goes on acting for its admin; when that person is no
 * longer one, another admin takes all of it over, and it stays off on the other servers.
 */
function ownerOnceOn(a, user) {
  if (a.scope !== 'all') return user.id;
  const { setBy } = /** @type {Definition} */ (definition(a.id));
  if (isAdmin(person(setBy))) return setBy;
  if (!isAdmin(user)) throw httpError(403, `Only an admin can turn it on again, because ${GONE_EVERYWHERE}.`);
  turnOffHeldBack(a.id);
  db.run('UPDATE automations SET owner_id = ? WHERE id = ?', user.id, a.id);
  db.run('UPDATE automation_servers SET owner_id = ? WHERE automation_id = ?', user.id, a.id);
  return user.id;
}

/** Switch it on one server. Turning it on there starts its limits afresh. */
function setEnabled(serverId, id, enabled, user) {
  const a = get(serverId, id);
  assertAllowed(user, serverId, a.action);
  require('./engine').forget(a.key);
  together(() => {
    if (enabled) {
      db.run(
        `UPDATE automation_servers SET enabled = 1, owner_id = ?, off_reason = NULL, armed_at = ?, tripped = 0,
                last_status = NULL, last_note = NULL, last_answer = NULL WHERE automation_id = ? AND server_id = ?`,
        ownerOnceOn(a, user),
        Date.now(),
        id,
        serverId
      );
      const def = /** @type {Definition} */ (definition(id));
      const { off } = db.get(
        'SELECT COUNT(*) AS off FROM automation_servers WHERE automation_id = ? AND enabled = 0',
        id
      );
      // On everywhere again, one by one: then also for the servers that join.
      if (!off && mayManage(user, def)) db.run('UPDATE automations SET enabled = 1 WHERE id = ?', id);
    } else {
      db.run(
        'UPDATE automation_servers SET enabled = 0, off_reason = NULL WHERE automation_id = ? AND server_id = ?',
        id,
        serverId
      );
    }
    recordChange(serverId, user, `Automation turned ${enabled ? 'on' : 'off'}: ${lowerFirst(sentence(a))}.`, id);
  });
  logger.info('Switched an automation.', { serverId, automationId: id, enabled });
  return get(serverId, id);
}

/**
 * Switch it on the servers this user may switch it on, and leave the others alone.
 * Those that already are what is asked for keep whom they act for and how they went.
 * From somebody who may change it, it also counts for the servers that join.
 */
function setEnabledEverywhere(id, enabled, user) {
  const def = definitionFor(user, id);
  const theirs = def.servers.filter((serverId) => mayDo(user, serverId, def.action));
  const manages = mayManage(user, def);
  if (!theirs.length) assertManages(user, def);
  together(() => {
    // One that is only held back is off for good after "off", and starts anew after "on".
    if (enabled) turnOffHeldBack(id, (serverId) => theirs.includes(serverId));
    for (const serverId of theirs) {
      if (get(serverId, id).enabled !== enabled) setEnabled(serverId, id, enabled, user);
    }
    if (manages) db.run('UPDATE automations SET enabled = ? WHERE id = ?', enabled ? 1 : 0, id);
  });
}

/** Delete it from every server it is for. @param {string} id @param {User} user */
function removeEverywhere(id, user) {
  const def = definitionFor(user, id);
  assertManages(user, def);
  together(() => {
    for (const serverId of def.servers) {
      recordChange(serverId, user, `Automation deleted: ${lowerFirst(sentence(get(serverId, id)))}.`, id);
    }
    db.run('DELETE FROM automations WHERE id = ?', id);
  });
  logger.info('Deleted an automation.', { automationId: id, servers: def.servers.length });
}

function remove(serverId, id, user) {
  assertNotShared(serverId, id, user);
  removeEverywhere(id, user);
}

const NOT_FOR_ANY = `DELETE FROM automations WHERE scope = 'servers'
  AND NOT EXISTS (SELECT 1 FROM automation_servers p WHERE p.automation_id = automations.id)`;

/** A server is being deleted: its parts go, and with them the automations that were for no other. */
function dropServer(serverId) {
  db.run('DELETE FROM automation_servers WHERE server_id = ?', serverId);
  db.run(NOT_FOR_ANY);
}

const GONE_EVERYWHERE = 'the person who set it up may no longer run it on every server';

/**
 * Why the person an automation acts for can't have it do this any more, or null.
 * Read when it runs, never when it was saved.
 * @param {Automation} a
 * @param {ReturnType<typeof lookup>} [look]
 * @returns {string | null}
 */
function ownerProblem(a, look) {
  const owner = look ? look.who(a.ownerId) : person(a.ownerId);
  if (!owner) return 'the account of the person who set it up is gone';
  // No name and no permission: everyone who sees the server reads this, and who
  // may do what is for admins (see hiddenEventTypes in services/permissions.js).
  if (a.scope === 'all') return isAdmin(owner) ? null : GONE_EVERYWHERE;
  return mayDo(owner, a.serverId, a.action, look?.can)
    ? null
    : 'the person who set it up may no longer do that on this server';
}

/** What the list says about one that was turned off for its owner. @param {string} reason @param {string} scope */
const offText = (reason, scope) =>
  `Off, because ${reason}. ${scope === 'all' ? 'An admin who' : 'Whoever'} turns it on again takes it over.`;

/**
 * How an automation stands on one server, for this user. The server's answer to a
 * command is only for people who may use its console, because it can hold more than
 * a viewer should read.
 * @param {Automation} a @param {User} user @param {ReturnType<typeof lookup>} look
 */
function standing(a, user, look) {
  const problem = ownerProblem(a, look);
  const blocked = a.enabled ? problem : null;
  return {
    enabled: a.enabled && !blocked,
    offReason: a.offReason || (blocked ? offText(blocked, a.scope) : null),
    paused: Boolean(a.enabled && require('./engine').pausedUntil(a.key)),
    waiting: a.enabled && require('./engine').isWaiting(a),
    runs: a.runs,
    lastRunAt: a.lastRunAt,
    lastStatus: a.lastStatus,
    lastNote: a.lastNote,
    lastAnswer: look.can(user, a.serverId, 'console') ? a.lastAnswer : undefined,
    // One for every server whose admin is gone is for another admin to turn on.
    canSwitch: mayDo(user, a.serverId, a.action, look.can) && !(a.scope === 'all' && problem && !isAdmin(user)),
  };
}

/** What it is, the same on every server. The command only for people who may use the console of one it runs on. */
function described(a, seesCommand) {
  return {
    id: a.id,
    scope: a.scope,
    event: a.event,
    minutes: a.minutes,
    gb: a.gb,
    action: a.action,
    text: a.text,
    command: seesCommand ? a.command : undefined,
    when: whenText(a),
    does: ACTIONS[a.action].label,
    sentence: sentence(a),
  };
}

/**
 * The automations of a server the way the tab shows them.
 * @param {string} serverId
 * @param {User} user
 */
function listFor(serverId, user) {
  const look = lookup();
  return list(serverId).map((a) => {
    const here = standing(a, user, look);
    const def = /** @type {Definition} */ (definition(a.id));
    const seen = def.servers.filter((s) => look.can(user, s, 'view')).length;
    return {
      ...described(a, look.can(user, serverId, 'console')),
      ...here,
      // That there are others this user can't see is said only to those who would miss the Edit button.
      shared: a.scope === 'all' || seen > 1 || (def.servers.length > 1 && here.canSwitch),
      canEdit: mayManage(user, def, look.can),
    };
  });
}

/** "All Servers", "Survival", "Survival and Creative", "Survival and 3 more", of the servers this user sees. */
function coversText(scope, names, missing) {
  if (scope === 'all') {
    if (!missing.length) return 'All Servers';
    return `All Servers Except ${missing.length === 1 ? missing[0] : missing.length}`;
  }
  return names.length < 3 ? andList(names) : `${names[0]} and ${names.length - 1} more`;
}

/**
 * Every automation on the servers this user sees, once each, for the page of all of
 * them. A server they can't see is in no name and no number.
 * @param {User} user
 */
function listAll(user) {
  /** @type {{ id: string, name: string }[]} */
  const live = db.all(
    'SELECT id, display_name AS name FROM servers WHERE deleted_at IS NULL ORDER BY display_name COLLATE NOCASE'
  );
  const servers = permissions.filterVisible(user, live);
  const nameById = new Map(servers.map((s) => [s.id, s.name]));
  const look = lookup();
  // Read once and sorted out here: 40 servers with 60 each are 2400 parts.
  const byAutomation = (rows) => {
    /** @type {Map<string, any[]>} */
    const groups = new Map(rows.map((r) => [r.automation_id, []]));
    for (const r of rows) groups.get(r.automation_id)?.push(r);
    return groups;
  };
  const all = byAutomation(db.all('SELECT automation_id, server_id, enabled FROM automation_servers ORDER BY rowid'));
  const seen = byAutomation(
    db
      .all(`${PARTS} ORDER BY s.display_name COLLATE NOCASE`)
      .flatMap((row) => (nameById.has(row.server_id) ? [row] : []))
  );
  const items = [];
  for (const row of db.all('SELECT * FROM automations ORDER BY created_at, rowid')) {
    const def = toDefinition(row, all.get(row.id) || []);
    const mine = (seen.get(row.id) || []).map(hydrate);
    if (!mine.length && !isTheirs(user, def)) continue;
    const covered = mine.map((a) => ({
      serverId: a.serverId,
      name: String(nameById.get(a.serverId)),
      ...standing(a, user, look),
    }));
    const has = new Set(covered.map((c) => c.serverId));
    const last = covered.reduce((l, c) => ((c.lastRunAt || 0) > (l?.lastRunAt || 0) ? c : l), covered[0]);
    const canEdit = mayManage(user, def, look.can);
    const canSwitch = covered.some((c) => c.canSwitch);
    items.push({
      ...described(hydrate(row), canEdit || covered.some((c) => look.can(user, c.serverId, 'console'))),
      servers: covered,
      several: def.scope === 'all' ? covered.length > 0 : covered.length > 1,
      covers: coversText(
        def.scope,
        covered.map((c) => c.name),
        servers.filter((s) => !has.has(s.id)).map((s) => s.name)
      ),
      on: covered.filter((c) => c.enabled).length,
      waiting: covered.filter((c) => c.waiting).length,
      last: last?.lastRunAt ? last : null,
      canEdit,
      canSwitch,
      // The form says whether a server that is added begins switched on.
      startsOn: canEdit ? def.startsOn && (!covered.length || covered.some((c) => c.enabled)) : undefined,
      // Someone who could change it for their servers is told why they can't here.
      notAlone: canSwitch && !canEdit,
      adminsOnly: def.scope === 'all',
    });
  }
  return items;
}

/**
 * Everything the form needs: what there is to pick from, what this user may not
 * use on which server, and the ready-made ones.
 * @param {User} user
 * @param {string} [serverId] for the tab of one server; without it, for every server where they may use the console
 */
function formData(user, serverId) {
  const { getConfig } = require('../integrations/discord');
  const { get: live } = require('../services/liveCache');
  const servers = db
    .all('SELECT id, display_name AS name FROM servers WHERE deleted_at IS NULL ORDER BY display_name COLLATE NOCASE')
    .filter((s) => (serverId ? s.id === serverId : permissions.can(user, s.id, 'console')))
    .map((s) => {
      const discord = getConfig(s.id);
      const missing = Object.keys(ACTIONS).map((action) => [action, missingPermissions(user, s.id, action)]);
      return {
        ...s,
        missing: Object.fromEntries(missing),
        discordReady: discord.enabled && discord.hasWebhook,
        players: live(s.id).players?.names || [],
      };
    });
  return {
    servers,
    everyServer: isAdmin(user),
    events: Object.entries(EVENTS).map(([key, e]) => ({
      key,
      label: e.label,
      player: Boolean(e.player),
      option: e.option || null,
      actions: e.actions.map((action) => ({ key: action, placeholders: placeholdersFor(key, action) })),
    })),
    actions: Object.entries(ACTIONS).map(([key, a]) => ({ key, label: a.label, input: a.input || null })),
    placeholders: Object.entries(PLACEHOLDERS).map(([key, p]) => ({ key, label: p.label, sample: p.sample })),
    examples: EXAMPLES.map((e, index) => {
      const allowed = servers.some((s) => !s.missing[e.action].length);
      if (allowed || !servers.length) return { ...e, index, allowed };
      const missing = servers[0].missing[e.action];
      return { ...e, index, allowed, help: `${e.help} You need the ${andList(missing)} permission for this.` };
    }),
  };
}

module.exports = {
  list,
  get,
  listEnabled,
  listFor,
  listAll,
  formData,
  create,
  change,
  update,
  setEnabled,
  setEnabledEverywhere,
  remove,
  removeEverywhere,
  coverNewServers,
  dropServer,
  validate,
  assertAllowed,
  ownerProblem,
  turnOff,
  sees,
  sentence,
  lowerFirst,
  hydrate,
  MAX_PER_SERVER,
  MAX_EVERYWHERE,
  JOINS_AT_ONCE,
};
