'use strict';

// Notices what happens on the servers and runs the automations that wait for it.
//
// Joins and leaves come from the log reader (analytics/ingest.js) and failed
// backups from services/backups.js, both as they happen. Everything else is read
// every few seconds: stops and crashes from the history, the rest from the
// cached status and player list, so nothing here adds work to Docker.
//
// Every run asks again whether the automation is still there and on, whether the
// person it acts for may still do this, and whether it has run too often.

const path = require('node:path');
const db = require('../db');
const httpError = require('../utils/httpError');
const { recordEvent } = require('../events');
const { execCaptureChecked, inspectStatus } = require('../docker/containers');
const { cleanText } = require('../utils/ansi');
const { parsePlayerList } = require('../utils/rconList');
const { PLAYER_NAME_RE } = require('../utils/playerName');
const { retryWhileBusy, HOLD_MAX_SILENCE_MS } = require('../services/opLock');
const tasks = require('../services/tasks');
const getLogger = require('../logger');
const logger = getLogger(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');
const { EVENTS, ACTIONS } = require('./catalog');
const commands = require('./commands');
const store = require('./index');

/** @typedef {import('./index').Automation} Automation */
/**
 * What happened: who it was about, and the free space for a low disk.
 * @typedef {{ player?: string | null, freeBytes?: number }} Cause
 */

const ACTOR = 'automation';
const MINUTE = 60_000;

// A light action (a message, a command) may run this often. Past it the
// automation rests for as long, and says so once.
const BURST = 30;
const BURST_MS = 10 * MINUTE;
// The same player sets the same automation off once in this time, so somebody who
// keeps joining and leaving can neither flood the chat nor use up everyone's share.
const PLAYER_GAP_MS = MINUTE;
// Many servers can stop in the same moment, and one automation can be for all of them.
const BACKUPS_AT_ONCE = 2;
const MAX_WAITING = 50; // per server: messages and commands go out one at a time
const DISK_EVERY_MS = 5 * MINUTE;
const STOP_SETTLE_MS = 15_000;
const GB = 1024 ** 3;
const MAX_ANSWER = 500;
// What happens on one server is written down for that server only.
const THIS_PART = 'WHERE automation_id = ? AND server_id = ?';

const options = {
  joinDelayMs: 2000,
  // A slow login: the log says "joined" while the server doesn't know the player yet.
  joinRetryMs: [2000, 4000, 6000, 8000],
  // A connection that drops for a moment must not cost someone the news of a crash.
  discordRetryMs: [5000, 30_000],
  busyRetryMs: 20_000,
  busyMaxWaitMs: 30 * MINUTE,
};

/** Shorter waits for tests. */
function configure(overrides) {
  Object.assign(options, overrides);
}

/** Thrown when there is nothing wrong and still nothing to do; the message says why. */
class Skip extends Error {}
/** A skip because the player (or anyone at all) was not there; someone who just joined may be in a moment. */
class Away extends Skip {}
/** The server didn't do it. The message says so in our words, `answer` is what it said itself. */
class Refused extends Error {
  /** @param {string} message @param {string} [answer] */
  constructor(message, answer = '') {
    super(message);
    this.answer = answer.slice(0, MAX_ANSWER);
  }
}

/** Discord could not be told; the next moment it may work. */
class Unsent extends Refused {}

// ---------------------------------------------------------------------------
// How often

/** @type {Map<string, number[]>} */
const recentRuns = new Map();
/** @type {Map<string, number>} */
const restingUntil = new Map();
/** @type {Map<string, number>} `${key}:${player}` */
const lastForPlayer = new Map();

/** Start counting afresh, after someone saved or switched an automation. @param {string} key of its part on one server */
function forget(key) {
  recentRuns.delete(key);
  restingUntil.delete(key);
}

/** Until when an automation rests after running too often, or null. @param {string} key */
function pausedUntil(key, now = Date.now()) {
  const until = restingUntil.get(key) || 0;
  return until > now ? until : null;
}

/** @param {Automation} a @param {string} player @param {number} now */
function tooSoonForPlayer(a, player, now) {
  const key = `${a.key}:${player.toLowerCase()}`;
  if (now - (lastForPlayer.get(key) ?? -Infinity) < PLAYER_GAP_MS) return true;
  if (lastForPlayer.size > 2000) {
    for (const [k, at] of lastForPlayer) if (now - at >= PLAYER_GAP_MS) lastForPlayer.delete(k);
  }
  lastForPlayer.set(key, now);
  return false;
}

/** Counts this run. False when the automation has had its share. @param {Automation} a @param {number} now */
function takeTurn(a, now) {
  if (pausedUntil(a.key, now)) return false;
  const runs = (recentRuns.get(a.key) || []).filter((at) => now - at < BURST_MS);
  if (runs.length >= BURST) {
    restingUntil.set(a.key, now + BURST_MS);
    recentRuns.delete(a.key);
    const minutes = BURST_MS / MINUTE;
    note(a, 'skipped', `It ran ${BURST} times in ${minutes} minutes, so it is resting for ${minutes} minutes.`);
    recordEvent({
      serverId: a.serverId,
      actor: ACTOR,
      type: 'automation-paused',
      summary: `Automation resting for ${minutes} minutes, because it ran ${BURST} times in ${minutes} minutes: ${store.lowerFirst(store.sentence(a))}.`,
      details: { automationId: a.id },
    });
    logger.warn('An automation ran too often and is resting.', { serverId: a.serverId, automationId: a.id });
    return false;
  }
  runs.push(now);
  recentRuns.set(a.key, runs);
  return true;
}

/**
 * What the list shows as the last thing that happened.
 * @param {Automation} a
 * @param {'ok' | 'answered' | 'skipped' | 'failed'} status answered: it ran, and only the server's own words say how it went
 * @param {string} text
 * @param {string} [answer]
 */
function note(a, status, text, answer = '') {
  db.run(
    `UPDATE automation_servers SET last_run_at = ?, last_status = ?, last_note = ?, last_answer = ?, runs = runs + ? ${THIS_PART}`,
    Date.now(),
    status,
    text,
    answer || null,
    status === 'ok' || status === 'answered' ? 1 : 0,
    a.id,
    a.serverId
  );
}

// ---------------------------------------------------------------------------
// Doing it

const RUNNING = new Set(['running', 'unhealthy']);

async function isRunning(serverId) {
  const info = await inspectStatus(serverId);
  return info.exists && RUNNING.has(info.status);
}

/** Run one console command and return the answer. Throws when the console didn't answer at all. */
async function rcon(serverId, words) {
  const { stdout, exitCode } = await execCaptureChecked(serverId, ['rcon-cli', '--', ...words]);
  if (exitCode) throw new Refused("The server's console did not answer.");
  return cleanText(stdout).trim();
}

/** Players online right now, asked from the server itself; null when it doesn't say. */
async function onlineCount(serverId) {
  const parsed = parsePlayerList(await rcon(serverId, ['list']));
  return parsed ? parsed.online : null;
}

/** False only when the server lists everyone by name and this player isn't among them. */
async function mayBeOnline(serverId, player) {
  const parsed = parsePlayerList(await rcon(serverId, ['list']));
  if (!parsed || parsed.names.length !== parsed.online) return true; // some plugins decorate the names
  return parsed.names.some((name) => name.toLowerCase() === player.toLowerCase());
}

/** Discord reads _ and * as formatting; player names are full of the first. */
const plainForDiscord = (text) => String(text).replace(/[\\_*~`|>]/g, '\\$&');

/**
 * Fill in a text. Each placeholder is replaced once, so a value that looks like a
 * placeholder stays as it is, and only what the event offers is filled in.
 * @param {Automation} a
 * @param {Cause} cause
 */
async function fillText(a, cause, { discord = false } = {}) {
  const text = String(a.text);
  const wanted = new Set([...text.matchAll(commands.PLACEHOLDER_RE)].map((m) => m[1]));
  /** @type {Record<string, string>} */
  const values = {};
  if (wanted.has('player') && cause.player) values.player = discord ? plainForDiscord(cause.player) : cause.player;
  if (wanted.has('server')) {
    values.server = db.get('SELECT display_name FROM servers WHERE id = ?', a.serverId)?.display_name || '';
  }
  if (wanted.has('online')) values.online = String((await onlineCount(a.serverId).catch(() => null)) ?? '?');
  if (wanted.has('free') && cause.freeBytes !== undefined) values.free = `${(cause.freeBytes / GB).toFixed(1)} GB`;
  return text.replace(commands.PLACEHOLDER_RE, (token, name) => values[name] ?? token).slice(0, 512);
}

// What servers say, from 1.7 to today and with the common plugins. Anything that
// fits neither is handed on in the server's own words, never called a success.
const NOBODY =
  /No (?:player|entity|entities) (?:was|were) found|That player (?:does not exist|cannot be found)|Entity '.*' cannot be found|Player not found|No targets matched/i;
const REFUSED =
  /^\s*(?:Unknown|Incorrect|Invalid|Expected|Usage:|Error:|Could not|Unable to|There is no such|An unexpected error|An error occurred|You do not have permission)|<--\[HERE\]/im;

const JOINS = new Set(['player-first-join', 'player-join']);

/** Discord's colour for each event. */
const DISCORD_KIND = {
  'player-first-join': 'player',
  'player-join': 'player',
  'player-leave': 'player',
  'server-ready': 'start',
  'server-crash': 'crash',
  'backup-failed': 'alert',
  'disk-low': 'alert',
};

/**
 * Do what an automation does, once.
 * @param {Automation} a
 * @param {Cause} cause
 * @param {{ actor?: string, test?: boolean, task?: any, stillWanted?: () => boolean }} [opts] test: a person pressed
 *   Test and was told what it does, so it isn't held back by players being online or by a backup that already exists
 * @returns {Promise<{ did: string, output?: string }>} output: what the server said, when it said something
 */
async function act(a, cause, { actor = ACTOR, test = false, task = null, stillWanted = () => true } = {}) {
  const { serverId } = a;
  if (ACTIONS[a.action].needsRunning && !(await isRunning(serverId))) throw new Skip('The server was not running.');
  if (!test && JOINS.has(a.event) && ACTIONS[a.action].needsRunning && cause.player) {
    if (!(await mayBeOnline(serverId, cause.player))) throw new Away('The player was no longer online.');
  }
  switch (a.action) {
    case 'say':
    case 'whisper': {
      const chat = require('../services/chat');
      const text = await fillText(a, cause);
      const target = a.action === 'whisper' ? chat.normalizeTarget(cause.player || '-') : '@a';
      const component = JSON.stringify(chat.buildComponent({ text, color: 'yellow' }));
      const answer = await rcon(serverId, ['tellraw', target, component]);
      if (NOBODY.test(answer)) {
        throw new Away(a.action === 'whisper' ? 'The player was not online.' : 'Nobody was online to read it.');
      }
      // tellraw says nothing when it worked.
      if (answer) throw new Refused('The server did not accept the message.', answer);
      return { did: a.action === 'whisper' ? `said "${text}" to ${target}` : `said "${text}" in chat` };
    }
    case 'command': {
      const words = commands.build(a.command || '', { player: Boolean(EVENTS[a.event].player) }, cause.player ?? null);
      const output = await rcon(serverId, words);
      if (NOBODY.test(output)) {
        throw new Away(cause.player ? 'The player was not online.' : 'Nobody it was meant for was online.');
      }
      if (REFUSED.test(output)) throw new Refused('The server did not accept the command.', output);
      return { did: 'ran a console command', output: output.slice(0, MAX_ANSWER) };
    }
    case 'backup': {
      const backups = require('../services/backups');
      const make = (shownIn = task) =>
        backups.createBackup(serverId, {
          // 'scheduled', so the retention rules for automatic backups cover these too.
          reason: 'scheduled',
          actor,
          note: test ? 'Test of an automation' : 'Made by an automation',
          task: shownIn,
        });
      const inTurn = async (alive) => {
        if (!stillWanted()) throw dropped(a);
        if (await backups.isScheduledBackupRedundant(serverId)) {
          throw new Skip('Nothing had changed since the last backup.');
        }
        // What it reports to the tray is also its sign of life.
        const watched = task && {
          ...task,
          step: (label) => (alive(), task.step(label)),
          progress: (now, total) => (alive(), task.progress(now, total)),
        };
        return make(watched);
      };
      if (test) await make();
      else
        await retryWhileBusy(() => backupTurn(a, inTurn), {
          retryMs: options.busyRetryMs,
          maxWaitMs: options.busyMaxWaitMs,
        });
      return { did: 'made a backup' };
    }
    case 'restart': {
      const { restartServer } = require('../services/servers');
      if (test) await restartServer(serverId, { actor });
      else {
        // A backup for the same moment may hold the server for a while, so ask
        // everything again before each try.
        const again = async () => {
          if (!stillWanted()) throw dropped(a);
          if (!(await isRunning(serverId))) throw new Skip('The server was not running.');
          const online = await onlineCount(serverId);
          if (online === null) throw new Skip('The server did not say whether anyone is online.');
          if (online > 0) throw new Skip('Someone had joined again.');
          await restartServer(serverId, { actor });
        };
        await retryWhileBusy(again, { retryMs: options.busyRetryMs, maxWaitMs: options.busyMaxWaitMs });
      }
      return { did: 'restarted the server' };
    }
    case 'notify': {
      const discord = require('../integrations/discord');
      const config = discord.getConfig(serverId);
      if (!config.enabled || !config.hasWebhook) {
        throw new Skip('Discord messages are not set up for this server. Turn them on in Settings → Discord.');
      }
      const server = db.get('SELECT display_name FROM servers WHERE id = ?', serverId);
      const sent = await discord.notify(serverId, DISCORD_KIND[a.event] || 'stop', {
        title: server ? server.display_name : 'Minecraft server',
        description: await fillText(a, cause, { discord: true }),
      });
      if (!sent) throw new Unsent('Discord did not take the message.');
      return { did: 'sent a Discord message' };
    }
    default:
      throw new Error(`Unknown automation action ${a.action}`);
  }
}

/** An error in words for the list and the history. Unexpected ones stay in the panel's log. */
function reason(err) {
  if (err.code === 'BUSY') return 'The server was busy with something else.';
  if (err instanceof Refused || err.status) return err.message;
  if (/timed out/i.test(String(err.message))) return 'The server took too long to answer.';
  if (/ECONNREFUSED|ENOENT|EACCES|docker/i.test(String(err.message))) return 'Docker is not reachable.';
  return "Something went wrong. The panel's log has the details.";
}

const because = (a, cause) => EVENTS[a.event].because.replace('{player}', cause.player || 'a player');

/** The automation as it is now on that server, or null when it must not act there. @param {Automation} was */
function current(was) {
  const a = store.listEnabled({ serverId: was.serverId }).find((now) => now.id === was.id);
  if (!a) return null;
  const problem = store.ownerProblem(a);
  if (!problem) return a;
  store.turnOff(a, problem); // it acts for someone who can't do this any more
  return null;
}

/** How a run went; null when it didn't come to one. @typedef {'ok' | 'answered' | 'skipped' | 'failed' | 'again' | null} Outcome */

/** Backups and restarts in progress, by automation and server. @type {Set<string>} */
const busy = new Set();
/** The last message or command sent to each server. @type {Map<string, { last: Promise<void>, waiting: number }>} */
const lines = new Map();

/** The backups that have a turn, and when each last got on. @type {Set<{ a: Automation, seenAt: number }>} */
const backingUp = new Set();
/** @type {{ a: Automation, go: (turn: any) => void }[]} */
const backupsWaiting = [];

/**
 * Backups that automations start: a few at a time in the whole panel, the others wait for their turn.
 * @template T
 * @param {Automation} a
 * @param {(alive: () => void) => Promise<T>} job calls alive() whenever it gets on
 */
async function backupTurn(a, job) {
  const turn =
    backingUp.size < BACKUPS_AT_ONCE ? takeBackupTurn(a) : await new Promise((go) => backupsWaiting.push({ a, go }));
  try {
    return await job(() => (turn.seenAt = Date.now()));
  } finally {
    handOn(turn);
  }
}

function takeBackupTurn(a) {
  const turn = { a, seenAt: Date.now() };
  backingUp.add(turn);
  return turn;
}

/** Its turn is over, once. The next one has it at once, so that nobody gets in between. */
function handOn(turn) {
  if (!backingUp.delete(turn)) return;
  const next = backupsWaiting.shift();
  if (next) next.go(takeBackupTurn(next.a));
}

/** One that hangs, on a disk that stopped answering say, must not hold up the backups of the other servers for good. */
function passOnSilentTurns() {
  for (const turn of [...backingUp]) {
    if (Date.now() - turn.seenAt <= HOLD_MAX_SILENCE_MS) continue;
    logger.warn('A backup of an automation has been silent for too long, so the next one starts.', {
      serverId: turn.a.serverId,
      automationId: turn.a.id,
    });
    handOn(turn);
  }
}

const same = (a, b) => a.key === b.key && a.action === b.action && a.armedAt === b.armedAt;

/** Whether it waits for the backups of other servers. @param {Automation} a */
const isWaiting = (a) => backupsWaiting.some((w) => same(w.a, a));

/** Why one that waited no longer does what it waited for. A deleted server has no list to say it in, so the history does. */
function dropped(a) {
  if (!db.get('SELECT 1 AS x FROM servers WHERE id = ? AND deleted_at IS NULL', a.serverId)) {
    recordEvent({
      serverId: a.serverId,
      actor: ACTOR,
      type: 'automation-dropped',
      summary: `Automation did not ${ACTIONS[a.action].does}, because the server was deleted while it waited.`,
      details: { automationId: a.id, action: a.action },
    });
  }
  return new Skip('It was changed, turned off, or deleted while it waited.');
}

/** Messages and commands of one server go out one after the other. */
function inLine(serverId, job) {
  const line = lines.get(serverId) || { last: Promise.resolve(), waiting: 0 };
  if (line.waiting >= MAX_WAITING) return Promise.resolve();
  line.waiting += 1;
  lines.set(serverId, line);
  const done = line.last.then(job).finally(() => {
    line.waiting -= 1;
    if (!line.waiting) lines.delete(serverId);
  });
  line.last = done.catch(() => {});
  return done;
}

/**
 * Something happened that this automation waits for. Never rejects.
 * @param {Automation} noticed
 * @param {Cause} [cause]
 * @returns {Promise<Outcome>}
 */
async function fire(noticed, cause = {}) {
  try {
    const a = current(noticed);
    if (!a) return null;
    return ACTIONS[a.action].minGapMs ? await fireHeavy(a, cause) : await fireLight(a, cause);
  } catch (err) {
    logger.error('Running an automation failed unexpectedly.', {
      serverId: noticed.serverId,
      automationId: noticed.id,
      err: serializeError(err),
    });
    return null;
  }
}

/** @param {Automation} a @param {Cause} cause @returns {Promise<Outcome>} */
async function fireLight(a, cause) {
  const now = Date.now();
  if (cause.player && tooSoonForPlayer(a, cause.player, now)) return null;
  if (!takeTurn(a, now)) return null;
  const waits = a.action === 'notify' ? options.discordRetryMs : JOINS.has(a.event) ? options.joinRetryMs : [];
  for (let tries = 0; ; tries += 1) {
    const more = tries < waits.length;
    /** @type {Outcome} */
    let outcome = null;
    await inLine(a.serverId, async () => {
      const latest = current(a); // it may have waited behind others
      if (latest) outcome = await settle(latest, cause, () => act(latest, cause), { more });
    });
    if (outcome !== 'again') return outcome;
    await new Promise((resolve) => setTimeout(resolve, waits[tries]).unref()); // out of the line
  }
}

/** @param {Automation} a @param {Cause} cause @returns {Promise<Outcome>} */
async function fireHeavy(a, cause) {
  const gap = ACTIONS[a.action].minGapMs || 0;
  const run = `${a.key} ${a.armedAt}`; // one that was changed doesn't wait for what it did before
  if (busy.has(run)) return null;
  if (a.lastTryAt && Date.now() - a.lastTryAt < gap) {
    const words = gap >= 60 * MINUTE ? `${gap / (60 * MINUTE)} hours` : `${gap / MINUTE} minutes`;
    note(a, 'skipped', `It had already run in the last ${words}.`);
    return 'skipped';
  }
  busy.add(run);
  try {
    const name = db.get('SELECT display_name FROM servers WHERE id = ?', a.serverId)?.display_name;
    const title = `${a.action === 'backup' ? 'Backing up' : 'Restarting'} ${name} (automation)…`;
    const stillWanted = () => {
      const now = current(a);
      return Boolean(now && same(now, a)); // what it was told to do meanwhile may be something else
    };
    return await settle(a, cause, () =>
      a.action === 'backup'
        ? tasks.track(title, { serverId: a.serverId, actor: ACTOR }, (task) =>
            attempt(() => act(a, cause, { task, stillWanted }))
          )
        : act(a, cause, { stillWanted })
    );
  } finally {
    busy.delete(run);
  }
}

/** A skip is not a failure of the task in the tray, so carry it out as a value. */
async function attempt(run) {
  try {
    return await run();
  } catch (err) {
    if (err instanceof Skip) return err;
    throw err;
  }
}

/**
 * Run it and write down how it went.
 * @param {Automation} a
 * @param {Cause} cause
 * @param {() => Promise<{ did: string, output?: string } | Skip>} run
 * @param {{ more?: boolean }} [opts] more: another try follows when the player isn't there yet or Discord can't be reached, so say nothing now
 * @returns {Promise<Outcome>}
 */
async function settle(a, cause, run, { more = false } = {}) {
  try {
    const result = await run();
    if (result instanceof Skip) throw result;
    markTried(a);
    const outcome = result.output ? 'answered' : 'ok';
    note(a, outcome, `It ${result.did}.`, result.output);
    recordEvent({
      serverId: a.serverId,
      actor: ACTOR,
      type: 'automation-ran',
      summary: `Automation ran because ${because(a, cause)}: ${result.did}${result.output ? ', and the server answered' : ''}.`,
      details: { automationId: a.id, action: a.action },
    });
    return outcome;
  } catch (err) {
    if (more && (err instanceof Away || err instanceof Unsent)) return 'again';
    if (err.code === 'BUSY') {
      // It never got its turn, so this doesn't use up the time until the next one.
      note(a, 'skipped', 'The server stayed busy with something else.');
      return 'skipped';
    }
    if (err instanceof Skip) {
      note(a, 'skipped', err.message);
      logger.debug('Skipped an automation.', { serverId: a.serverId, automationId: a.id, why: err.message });
      return 'skipped';
    }
    markTried(a);
    const why = reason(err);
    note(a, 'failed', why, err instanceof Refused ? err.answer : '');
    // A low disk is tried again every few minutes. The same trouble is said once.
    if (a.event === 'disk-low' && a.lastStatus === 'failed' && a.lastNote === why) return 'failed';
    recordEvent({
      serverId: a.serverId,
      actor: ACTOR,
      type: 'automation-failed',
      summary: `Automation failed to ${ACTIONS[a.action].does} because ${because(a, cause)}. ${why.replace(/\.$/, '')}.`,
      details: { automationId: a.id, action: a.action },
    });
    logger.warn('An automation failed.', {
      serverId: a.serverId,
      automationId: a.id,
      action: a.action,
      err: serializeError(err, { includeStack: false }),
    });
    return 'failed';
  }
}

const markTried = (a) =>
  db.run(`UPDATE automation_servers SET last_try_at = ? ${THIS_PART}`, Date.now(), a.id, a.serverId);

/**
 * The Test button: do it once now, for the person who pressed it. The limits
 * don't count it, and it doesn't count towards them. A message or a command that
 * the server refuses is an answer to show, not an error; a backup or a restart
 * runs as a task, which fails with the reason.
 * @param {string} serverId
 * @param {string} id
 * @param {{ player?: string | null }} input
 * @param {import('./index').User} user
 * @param {any} [task]
 * @returns {Promise<{ ok: true, did: string, output?: string } | { ok: false, error: string, output?: string }>}
 */
async function test(serverId, id, { player = null }, user, task = null) {
  const a = store.get(serverId, id);
  store.assertAllowed(user, serverId, a.action);
  if (EVENTS[a.event].player && !PLAYER_NAME_RE.test(String(player ?? ''))) {
    throw httpError(400, 'Type the name of the player to test it with.');
  }
  /** @type {Cause} */
  const cause = { player: EVENTS[a.event].player ? player : null };
  if (a.event === 'disk-low') cause.freeBytes = await freeBytes();
  try {
    const result = await act(a, cause, { actor: user.username, test: true, task });
    recordEvent({
      serverId,
      actor: user.username,
      type: 'automation-ran',
      summary: `Automation tested: ${result.did}.`,
      details: { automationId: id, action: a.action, test: true },
    });
    return { ok: true, ...result };
  } catch (err) {
    const expected = err instanceof Skip || err instanceof Refused || /timed out/i.test(String(err.message));
    if (!expected) throw err;
    const error = err instanceof Skip ? err.message : reason(err);
    if (ACTIONS[a.action].minGapMs) throw httpError(409, error);
    return { ok: false, error, output: err.answer || undefined };
  }
}

// ---------------------------------------------------------------------------
// Noticing

/** @param {string} serverId @param {string} event @param {Cause} [cause] */
function fireAll(serverId, event, cause) {
  return Promise.all(store.listEnabled({ serverId, event }).map((a) => fire(a, cause)));
}

/** Nothing in the panel's own record or in the world shows this player before `joinedAt`. */
function isFirstJoin(serverId, player, joinedAt) {
  const seen = db.get(
    'SELECT 1 AS x FROM player_events WHERE server_id = ? AND player = ? AND ts < ? LIMIT 1',
    serverId,
    player,
    joinedAt
  );
  // The record is pruned after a while and may be younger than the world.
  return !seen && !require('../services/inventory').playedBefore(serverId, player, Date.parse(joinedAt));
}

/**
 * A player joined or left, straight from the server's log. Never rejects.
 * @param {string} serverId
 * @param {'join' | 'leave'} what
 * @param {string} player
 * @param {string} at ISO time of the log line
 */
async function playerMoved(serverId, what, player, at) {
  try {
    if (!PLAYER_NAME_RE.test(player)) return;
    if (what === 'leave') {
      await fireAll(serverId, 'player-leave', { player });
      return;
    }
    const first = store.listEnabled({ serverId, event: 'player-first-join' });
    const every = store.listEnabled({ serverId, event: 'player-join' });
    if (!first.length && !every.length) return;
    const due = first.length && isFirstJoin(serverId, player, at) ? [...first, ...every] : every;
    // The log line comes a moment before the player can see the chat.
    await new Promise((resolve) => setTimeout(resolve, options.joinDelayMs).unref());
    await Promise.all(due.map((a) => fire(a, { player })));
  } catch (err) {
    logger.error('Handling a player for the automations failed.', { serverId, err: serializeError(err) });
  }
}

/** A backup of this server failed (services/backups.js). Never rejects. @param {string} serverId */
async function backupFailed(serverId) {
  try {
    await fireAll(serverId, 'backup-failed');
  } catch (err) {
    logger.error('Handling a failed backup for the automations failed.', { serverId, err: serializeError(err) });
  }
}

/**
 * Free space where the panel keeps servers and backups: the least of them, as they
 * can be separate disks. What a running backup has reserved isn't used yet.
 */
async function freeBytes() {
  const { diskFree } = require('../storage/indexer');
  const all = await Promise.all(
    ['', 'servers', 'backups'].map((dir) =>
      diskFree(dir).then(
        (d) => d.unreserved,
        () => Infinity
      )
    )
  );
  return Math.min(...all);
}

let lastEventId = null;
let lastDiskAt = -Infinity;
/** Servers that have been up since they last started. @type {Map<string, boolean>} */
const ready = new Map();
/** @type {Map<string, { since: number, played: boolean, emptyAt: number | null, fired: Set<string> }>} */
const visits = new Map();
/** Servers that stopped a moment ago. @type {Map<string, number>} */
const stopping = new Map();

const COMING_UP = new Set(['starting', 'stalled', 'running', 'unhealthy']);
const DOWN = new Set(['stopped', 'sleeping', 'crashed', 'starting', 'created', 'paused']);

/**
 * Look around once.
 * @param {number} [now] ms epoch, for tests
 */
async function tick(now = Date.now()) {
  /** @type {Promise<unknown>[]} */
  const runs = [];
  store.coverNewServers();
  passOnSilentTurns();
  const servers = db.all('SELECT id, status FROM servers WHERE deleted_at IS NULL');

  // Stops and crashes, from the history. Falling asleep ends a run like a stop does.
  const newest = db.get('SELECT COALESCE(MAX(id), 0) AS id FROM events').id;
  if (lastEventId === null) lastEventId = newest;
  for (const evt of db.all(
    `SELECT server_id, type FROM events WHERE id > ? AND id <= ? AND server_id IS NOT NULL
        AND type IN ('stopped', 'killed', 'crashed', 'asleep') ORDER BY id`,
    lastEventId,
    newest
  )) {
    if (evt.type === 'crashed') runs.push(fireAll(evt.server_id, 'server-crash'));
    else stopping.set(evt.server_id, now);
  }
  lastEventId = newest;

  const { get: live } = require('../services/liveCache');
  for (const { id, status } of servers) {
    // Ready: the first time it answers after having been down.
    const wasReady = ready.get(id);
    if (DOWN.has(status)) ready.set(id, false);
    else if (status === 'running') {
      ready.set(id, true);
      if (wasReady === false) runs.push(fireAll(id, 'server-ready'));
    }

    // Stopped, and still stopped a moment later: a restart is not a stop.
    const stoppedAt = stopping.get(id);
    // A forced stop can read as crashed until someone starts it, and is a stop all the same.
    if (stoppedAt !== undefined && COMING_UP.has(status)) stopping.delete(id);
    else if (stoppedAt !== undefined && now - stoppedAt >= STOP_SETTLE_MS) {
      stopping.delete(id);
      if (!restarting(id)) runs.push(fireAll(id, 'server-stop'));
    }

    if (RUNNING.has(status)) runs.push(...noticeEmpty(id, live(id).players, now));
    // Nobody is there while it sleeps, so the minutes go on counting. It reads stopped for
    // a moment before that, while its log is read.
    else if (status === 'sleeping') runs.push(...noticeEmpty(id, { online: 0, at: now }, now));
    else if (status !== 'stopped') visits.delete(id);
  }
  const known = new Set(servers.map((s) => s.id));
  for (const map of [ready, visits, stopping]) for (const id of map.keys()) if (!known.has(id)) map.delete(id);

  if (now - lastDiskAt >= DISK_EVERY_MS) {
    lastDiskAt = now;
    runs.push(...(await noticeDisk()));
  }
  await Promise.all(runs);
}

/** Whether the last stop belongs to a restart that has not started the server again yet. */
function restarting(serverId) {
  const last = db.get(
    `SELECT type FROM events WHERE server_id = ? AND created_at > datetime('now', '-15 minutes')
        AND type IN ('restart-requested', 'restarted', 'started', 'stop-failed') ORDER BY id DESC LIMIT 1`,
    serverId
  );
  return Boolean(last && last.type === 'restart-requested');
}

/**
 * Everyone left, some minutes ago. A server nobody has joined since it started is
 * not one that everyone left, so a restart while empty doesn't lead to another.
 * @param {string} serverId
 * @param {{ online: number, at: number } | null} players
 * @param {number} now
 */
function noticeEmpty(serverId, players, now) {
  let visit = visits.get(serverId);
  if (!visit) visits.set(serverId, (visit = { since: now, played: false, emptyAt: null, fired: new Set() }));
  // A list from before the server came up says nothing about now.
  if (!players || players.at < visit.since) return [];
  if (players.online > 0) {
    visit.played = true;
    visit.emptyAt = null;
    visit.fired.clear();
    return [];
  }
  if (!visit.played) return [];
  visit.emptyAt ??= players.at;
  const { emptyAt, fired } = visit;
  return store
    .listEnabled({ serverId, event: 'server-empty' })
    .filter((a) => !fired.has(a.id) && now - emptyAt >= (a.minutes || 0) * MINUTE)
    .map((a) => {
      fired.add(a.id);
      // One that was just saved on an empty server waits for the next time.
      return a.armedAt > emptyAt ? null : fire(a);
    })
    .filter((run) => run !== null);
}

/** Once when the space runs low, and again only after it came back. Until it has got through, every check tries again. */
async function noticeDisk() {
  const waiting = store.listEnabled({ event: 'disk-low' });
  if (!waiting.length) return [];
  const free = await freeBytes();
  if (!Number.isFinite(free)) return [];
  const runs = [];
  for (const a of waiting) {
    const limit = (a.gb || 0) * GB;
    if (!a.tripped && free < limit) {
      runs.push(
        fire(a, { freeBytes: free }).then((outcome) => {
          if (outcome !== 'ok' && outcome !== 'answered') return;
          // Not when someone changed or switched it meanwhile: then it starts afresh.
          db.run(
            `UPDATE automation_servers SET tripped = 1 ${THIS_PART} AND armed_at = ?`,
            a.id,
            a.serverId,
            a.armedAt
          );
        })
      );
    } else if (a.tripped && free > limit * 1.1) {
      db.run(`UPDATE automation_servers SET tripped = 0 ${THIS_PART}`, a.id, a.serverId);
    }
  }
  return runs;
}

/** @type {NodeJS.Timeout | null} */
let timer = null;
const throttle = getLogger.makeFailureThrottle();

/** Look around every few seconds. What happened before the first look is not replayed. */
function startAutomations({ intervalMs = 5000 } = {}) {
  if (timer) return;
  const look = () => {
    // Not awaited to the end on purpose: a backup may run for an hour, and joins,
    // stops and crashes must go on being noticed meanwhile. Nothing in a look
    // waits before it has updated what it knows, except the disk check.
    tick()
      .then(() => throttle.ok(logger.info, 'The automations are being watched again.'))
      .catch((err) =>
        throttle.fail(logger.warn, 'Looking for something the automations wait for failed.', {
          err: serializeError(err, { includeStack: false }),
        })
      );
  };
  look();
  timer = setInterval(look, intervalMs);
  timer.unref();
  logger.debug('Started the automations.', { intervalMs });
}

/** For tests: forget everything that was noticed and counted. */
function reset() {
  if (timer) clearInterval(timer);
  timer = null;
  lastEventId = null;
  lastDiskAt = -Infinity;
  for (const map of [recentRuns, restingUntil, lastForPlayer, ready, visits, stopping, lines, busy]) map.clear();
}

module.exports = {
  startAutomations,
  playerMoved,
  backupFailed,
  tick,
  test,
  pausedUntil,
  isWaiting,
  forget,
  configure,
  reset,
  BURST,
  BURST_MS,
  PLAYER_GAP_MS,
};
