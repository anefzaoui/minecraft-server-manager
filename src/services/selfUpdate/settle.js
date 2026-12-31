'use strict';

// Runs before a panel opens its database, when the state file says an update isn't finished
// (index.js, settleBeforeBoot). In a process of its own, because Docker answers later and
// everything in the panel's start happens at once.
//
//   the helper is at work    whoever starts waits until the database is theirs: the new panel
//                            until the switch is over, the old one until its own is back. Any of
//                            them can be started early by somebody else, `docker compose up`
//                            for example
//   nobody is at work        the old panel undoes the update; the new one completes the switch,
//                            starts, and finishes the update once it runs (index.js)

const { ownContainerId } = require('../../docker/ownContainer');
const stateFile = require('./stateFile');
const {
  undo,
  putDatabaseBack,
  switchDatabase,
  isOldsDatabase,
  helperIsAlive,
  findNew,
  look,
  save,
  trySave,
  CUT_OFF,
  LABEL,
} = require('./replace');
const { serializeError } = require('../../utils/logSanitize');
const { version } = require('../../../package.json');
const db = require('../../db');
const logger = require('../../logger')(require('node:path').basename(__filename));

/** @typedef {import('./stateFile').State} State */
/** @typedef {'old' | 'new' | 'other'} Who other: made by hand, from any version */

const DOCKER_WITHIN_MS = 60_000;
const LOOK_AGAIN_MS = 2000;
/** The switch is over, and the new version is what should run. */
const NEW_RUNS = new Set(['waiting', 'finishing']);
const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Docker may come up after the panel, on a machine that was just restarted. */
async function whenDockerAnswers(/** @type {() => Promise<any>} */ ask) {
  const until = Date.now() + DOCKER_WITHIN_MS;
  for (;;) {
    try {
      return await ask();
    } catch (err) {
      if (Date.now() > until) throw err;
      await sleep(LOOK_AGAIN_MS);
    }
  }
}

/** @returns {Who} */
function whoAmI(/** @type {State} */ state) {
  const own = ownContainerId();
  if (own && state.oldId.startsWith(own)) return 'old';
  return own && state.newId?.startsWith(own) ? 'new' : 'other';
}

/**
 * Whether the database is this container's to open while the helper is at work. A phase from a
 * version that has more of them is a no: waiting is always safe.
 */
function mayOpen(/** @type {State} */ state, /** @type {Who} */ who) {
  if (who === 'new') return NEW_RUNS.has(state.phase);
  if (state.phase === 'undoing') return isOldsDatabase(state);
  return who === 'old' && (state.phase === 'prepared' || state.phase === 'creating');
}

/** The new container's id may not be written down yet, or never was: its label says whose it is. */
async function whoAmIReally(/** @type {State} */ state) {
  const who = whoAmI(state);
  const own = ownContainerId();
  if (who !== 'other' || !own) return who;
  const me = await whenDockerAnswers(() => look(own));
  if ((me?.Config.Labels || {})[LABEL] !== state.id) return who;
  state.newId = me.Id;
  return 'new';
}

/**
 * The update has ended and left a running panel. Another one on the same database is one too many.
 * A panel never waits for itself, so one that can't tell which container it is doesn't wait.
 */
async function whileAnotherRuns(/** @type {State} */ state) {
  const own = ownContainerId();
  if (!own) return;
  const runs = (/** @type {any} */ c) => Boolean(c?.State.Running && !c.Id.startsWith(own));
  const another = async () => runs(await findNew(state)) || runs(await look(state.oldId));
  try {
    for (let first = true; await whenDockerAnswers(another); first = false) {
      if (first) logger.warn('Another panel container already runs on this data folder, so this one waits.');
      await sleep(LOOK_AGAIN_MS);
    }
  } catch (err) {
    // The update is over, so nothing about it may change anymore.
    logger.error('Docker does not say whether another panel runs, so this one starts.', { err: serializeError(err) });
  }
}

async function settle() {
  let state = stateFile.read();
  if (!state || stateFile.hasEnded(state)) return;
  let who = whoAmI(state);
  if (who === 'new' && NEW_RUNS.has(state.phase)) return; // needs no answer from Docker

  try {
    who = await whoAmIReally(state);
    for (let first = true; ; first = false) {
      const now = state;
      if (await whenDockerAnswers(() => helperIsAlive(now))) {
        if (mayOpen(state, who)) return;
      } else if (who !== 'new' || !(await look(state.oldId))?.State.Running) {
        break; // a running old panel sees that the helper is gone, and removes the new one
      }
      if (first) logger.info('The panel waits for its turn in an update.', { phase: state.phase, who });
      await sleep(LOOK_AGAIN_MS);
      state = stateFile.read();
      if (!state || stateFile.hasEnded(state)) return await whileAnotherRuns(state || now);
      who = await whoAmIReally(state); // the new container's id is written down after it was made
    }
    if (who === 'old') return await undo(state, CUT_OFF, { self: true });
    if (who === 'new') {
      if (NEW_RUNS.has(state.phase)) return;
      switchDatabase(state);
      return save(state, {
        phase: 'waiting',
        newStarted: true,
        databaseBack: false,
        switchedAt: new Date().toISOString(),
      });
    }
    // Never take a database away from the new version while it runs.
    if (version === state.from && !(await findNew(state))?.State.Running) putDatabaseBack(state, { leaveUsed: true });
  } catch (err) {
    // Without a complete switch the new version would open a database that isn't its own.
    if (who === 'new') throw err;
    logger.error('An unfinished panel update could not be looked into with Docker.', { err: serializeError(err) });
    // The old version still must not open what the new one left behind.
    if (who === 'old' && state) {
      trySave(state, { phase: 'undoing', reason: state.reason || CUT_OFF });
      putDatabaseBack(state);
    }
  } finally {
    db.close();
  }
}

if (require.main === module) {
  settle().catch((err) => {
    logger.fatal('An unfinished panel update could not be settled.', { err: serializeError(err) });
    process.exit(1);
  });
}

module.exports = { settle };
