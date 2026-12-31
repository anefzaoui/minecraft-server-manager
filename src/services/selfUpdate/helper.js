'use strict';

// The short-lived container that replaces the panel (replace.js), because the panel can't
// stop itself and go on. It is made from the image of the version that is running, with that
// container's data folder and Docker socket. Docker starts it again after a crash, a restart of
// the machine, or when it gave up, so a second start is normal: it then goes back to the old
// version, unless the new one was already healthy. It removes itself only when the update has
// ended, because until then it may be the only one left who can start a panel.
//
// Usage: node src/services/selfUpdate/helper.js <update id>

const { getDocker } = require('../../docker/connect');
const stateFile = require('./stateFile');
const {
  forward,
  commit,
  undo,
  findNew,
  isHealthy,
  replacedByHand,
  trySave,
  UpdateProblem,
  NothingLeft,
  CUT_OFF,
  LABEL,
} = require('./replace');
const { serializeError } = require('../../utils/logSanitize');
const logger = require('../../logger')(require('node:path').basename(__filename));

const TRIES = 10;
const RETRY_MS = 6000;

/** Docker can be busy, or a port not free yet: these must not be given up at the first no. */
async function insist(/** @type {() => Promise<void>} */ step) {
  for (let tried = 1; ; tried += 1) {
    try {
      return await step();
    } catch (err) {
      logger.error('A step of the panel update failed and is tried again.', { tried, err: serializeError(err) });
      if (tried === TRIES || err instanceof UpdateProblem || err instanceof NothingLeft) throw err;
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
  }
}

/** The new version was healthy. If it isn't anymore, the old one comes back after all. */
async function finish(/** @type {import('./stateFile').State} */ state) {
  try {
    await insist(() => commit(state));
  } catch (err) {
    if (!(err instanceof UpdateProblem)) throw err;
    await insist(() => undo(state, err.message));
  }
}

async function run(/** @type {import('./stateFile').State} */ state) {
  const firstTime = !state.attempts;
  trySave(state, { attempts: (state.attempts || 0) + 1 });
  if (firstTime && state.phase === 'prepared') {
    try {
      return await forward(state);
    } catch (err) {
      // Healthy already: only the tidying up failed, and that is worth insisting on.
      if (/** @type {string} */ (state.phase) !== 'finishing') {
        logger.error('The panel update did not work, so the old version comes back.', { err: serializeError(err) });
        const reason = err instanceof UpdateProblem ? err.message : 'Docker did not do what the update asked of it.';
        return insist(() => undo(state, reason));
      }
    }
  }
  if (state.phase === 'finishing' || (state.phase === 'waiting' && isHealthy(await findNew(state)))) {
    return finish(state);
  }
  return insist(() => undo(state, CUT_OFF));
}

const removeContainer = (/** @type {string} */ id) => getDocker().getContainer(id).remove({ force: true });

async function main(id = process.argv[2]) {
  const state = stateFile.read();
  if (!state || state.id !== id) {
    // Somebody cleared it up. Just ending would make Docker start this again and again.
    logger.warn('There is no such panel update anymore, so its helper goes.');
    const mine = { label: [`${LABEL}.helper=${id}`] };
    for (const c of await getDocker().listContainers({ filters: mine })) await removeContainer(c.Id);
    return;
  }
  try {
    if (!stateFile.hasEnded(state)) await run(state);
  } catch (err) {
    // Not ended: Docker starts it again, and it goes on from what the state file says.
    if (!(err instanceof NothingLeft) && !(await replacedByHand(state))) throw err;
    // A panel somebody made by hand waits for this helper to go, and looks after the database.
    logger.error('Somebody else replaced the panel containers, so there is nothing left to do here.', {
      err: serializeError(err),
    });
  }
  // Its own last act. Leaving it to Docker (--rm) would rule out being started again.
  await removeContainer(state.helperName);
}

if (require.main === module) {
  main().catch((err) => {
    logger.fatal('The panel update could not be finished yet. Docker starts the helper again.', {
      err: serializeError(err),
    });
    process.exit(1);
  });
}

module.exports = { main };
