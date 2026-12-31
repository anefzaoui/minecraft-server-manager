// @ts-nocheck - dynamic Docker interop; not yet under checkJs (incremental typing).
'use strict';

// Replacing the panel's container, step by step. Runs in the helper container (helper.js);
// commit() and undo() also in a panel that finds an update nobody is finishing (index.js).
//
//   forward   make the new container next to the old one, stop the old one, save the
//             database, start the new one, wait until it is healthy, commit
//   commit    see that the new one runs, remove the old one, give the new one its name
//   undo      remove the new container, put the database back, start the old one
//
// The old container keeps its name until the new one is healthy. So at any moment before
// that, `docker stop <name>-new` and `docker start <name>` bring the old panel back, whatever
// happened to the helper. Everything that can be refused (settings, networks) is refused while the old
// panel still runs, because the new container is made before it stops.
//
// Each step is written to the state file before it is taken, and commit() and undo() can be
// repeated from any point.

const { getDocker } = require('../../docker/connect');
const { demuxBuffer } = require('../../docker/logs');
const snapshots = require('../../storage/panelSnapshots');
const panelDatabase = require('../../storage/panelDatabase');
const config = require('../../config');
const db = require('../../db');
const stateFile = require('./stateFile');
const { containerSpec, LABEL } = require('./containerSpec');
const { networkDrivers, parseImage } = require('./install');
const { serializeError } = require('../../utils/logSanitize');
const logger = require('../../logger')(require('node:path').basename(__filename));

const HEALTHY_WITHIN_MS = 5 * 60_000;
const STOP_SECONDS = 10; // what `docker stop` gives
const LOG_LINES = 40;
const LOG_LINES_READ = 500; // most of them can be pages somebody opened while it was waited for
const STAYS_UP_MS = 4000;
const START_TRIES = 4;
// The wait for a new version is over by then. A database written to after that was in use.
const IN_USE_AFTER_MS = 15 * 60_000;

/** A failure with a sentence for people in `message`. */
class UpdateProblem extends Error {}
const REMOVED = 'The container of the new version was removed while the update was going on.';
/** Both containers were deleted by somebody else: there is nothing here to start. */
class NothingLeft extends Error {}

const CUT_OFF = 'The update was cut off before the new version was ready.';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const gone = (err) => err && err.statusCode === 404;

function save(state, changes) {
  Object.assign(state, changes);
  stateFile.write(state);
  if (changes.phase) logger.info('The panel update reached its next step.', { phase: changes.phase, to: state.to });
}

/** For the way back and the tidying up: a full disk must not stop those. */
function trySave(state, changes) {
  try {
    save(state, changes);
  } catch (err) {
    logger.error('Could not write down how far the panel update is.', { err: serializeError(err) });
  }
}

/** A container as Docker describes it, or null when there is none. */
async function look(id) {
  if (!id) return null;
  try {
    return await getDocker().getContainer(id).inspect();
  } catch (err) {
    if (gone(err)) return null;
    throw err;
  }
}

/** The new container, also when the helper died before it could write its id down. */
async function findNew(state) {
  const known = await look(state.newId);
  if (known) return known;
  const [found] = await getDocker().listContainers({ all: true, filters: { label: [`${LABEL}=${state.id}`] } });
  return found ? look(found.Id) : null;
}

/** Whether the helper of this update is there and working, or about to be started again. */
async function helperIsAlive(state) {
  const helper = await look(state.helperName);
  return Boolean(
    helper &&
    (helper.Config.Labels || {})[`${LABEL}.helper`] === state.id &&
    (helper.State.Running || helper.State.Restarting)
  );
}

/**
 * Whether somebody deleted the old panel container and made one of their own, which runs now and
 * waits for the update to end (settle.js). The new container can then never start: that one has
 * its port. Known by the data folder they share and the command of the panel.
 */
async function replacedByHand(state) {
  const fresh = await findNew(state);
  if (!fresh || fresh.State.Running || (await look(state.oldId))) return false;
  const source = (mount) => mount.Name || mount.Source;
  const folder = (fresh.Mounts || [])
    .filter((mount) => `${config.dataDir}/`.startsWith(`${mount.Destination.replace(/\/+$/, '')}/`))
    .sort((a, b) => b.Destination.length - a.Destination.length)[0];
  if (!folder) return false;
  const running = await getDocker().listContainers();
  return running.some(
    (c) => /\bsrc\/server\.js\b/.test(c.Command) && (c.Mounts || []).some((mount) => source(mount) === source(folder))
  );
}

async function pointTag(state, imageId) {
  if (!state.movedTag || !imageId) return;
  const { name, tag } = parseImage(state.movedTag);
  await getDocker().getImage(imageId).tag({ repo: name, tag });
}

/** It is only a name, and the image it meant can be deleted by now. The panel matters more. */
async function tryPointTag(state, imageId) {
  try {
    await pointTag(state, imageId);
  } catch (err) {
    logger.warn('Could not point the image tag at another version.', {
      tag: state.movedTag,
      err: serializeError(err),
    });
  }
}

/** The end of the new version's own log, as lines a person can read. */
async function lastWords(container) {
  try {
    const raw = await getDocker()
      .getContainer(container.Id)
      .logs({ stdout: true, stderr: true, tail: LOG_LINES_READ, follow: false });
    return demuxBuffer(raw)
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          const { level, label, msg, err } = JSON.parse(line);
          if (label === 'http' && level === 'INFO') return '';
          return [level, msg, err && err.errorMessage].filter(Boolean).join(' ').slice(0, 600);
        } catch {
          return line.slice(0, 600);
        }
      })
      .filter(Boolean)
      .slice(-LOG_LINES)
      .join('\n')
      .slice(-6000);
  } catch {
    return '';
  }
}

const isHealthy = (container) => Boolean(container?.State.Running && container.State.Health?.Status === 'healthy');

async function waitUntilHealthy(id, withinMs) {
  const until = Date.now() + withinMs;
  for (;;) {
    const now = await look(id);
    if (!now) throw new UpdateProblem(REMOVED);
    // Docker keeps saying "healthy" about a container that has stopped.
    if (!now.State.Running && !now.State.Restarting) {
      throw new UpdateProblem('The new version stopped right after it started.');
    }
    if (isHealthy(now)) return;
    if (Date.now() > until) {
      throw new UpdateProblem(`The new version did not answer within ${Math.round(withinMs / 60_000)} minutes.`);
    }
    await sleep(1000);
  }
}

async function forward(state, { healthyWithinMs = HEALTHY_WITHIN_MS } = {}) {
  const docker = getDocker();
  const old = await look(state.oldId);
  if (!old || !old.State.Running) throw new UpdateProblem("The panel's own container is not running anymore.");

  save(state, { phase: 'creating' });
  let created;
  try {
    const image = await docker.getImage(old.Image).inspect();
    await pointTag(state, state.targetImageId);
    const { create, connect } = containerSpec({
      container: old,
      image,
      drivers: await networkDrivers(docker, old),
      ref: state.image,
      targetImageId: state.targetImageId,
      movedTag: state.movedTag,
      name: state.newName,
      updateId: state.id,
      oneNetwork: Number((await docker.version()).ApiVersion?.split('.')[1]) < 44,
    });
    created = await docker.createContainer(create);
    save(state, { newId: created.id });
    // It means the new version only once that has proved itself. A `docker compose up` in the
    // middle compares with the tag, and would delete the old container as out of date.
    await tryPointTag(state, state.previousTagImageId);
    for (const { network, endpoint } of connect) {
      await docker.getNetwork(network).connect({ Container: created.id, EndpointConfig: endpoint });
    }
  } catch (err) {
    logger.error('Docker refused the new panel container.', { err: serializeError(err) });
    throw new UpdateProblem('Docker did not accept the new container.', { cause: err });
  }

  save(state, { phase: 'stopping' });
  const oldContainer = docker.getContainer(state.oldId);
  // Docker must not start it again by itself while the new one uses its data.
  await oldContainer.update({ RestartPolicy: { Name: 'no', MaximumRetryCount: 0 } });
  await stop(state.oldId);

  save(state, { phase: 'switching' });
  try {
    switchDatabase(state);
  } catch (err) {
    logger.error('The panel database could not be prepared for the new version.', { err: serializeError(err) });
    throw new UpdateProblem('The snapshot of the panel database could not be saved or read. The disk may be full.', {
      cause: err,
    });
  } finally {
    db.close();
  }

  save(state, { phase: 'waiting', newStarted: true, switchedAt: new Date().toISOString() });
  try {
    // A busy Docker can fail to set up the network, and be fine a moment later.
    for (let tried = 1; ; tried += 1) {
      try {
        await start(created.id);
        break;
      } catch (err) {
        if (tried === START_TRIES || gone(err)) throw err;
        logger.warn('Docker did not start the new panel container. It is tried again.', { err: serializeError(err) });
        await sleep(3000);
      }
    }
  } catch (err) {
    logger.error('Docker could not start the new panel container.', { err: serializeError(err) });
    throw new UpdateProblem(gone(err) ? REMOVED : 'Docker could not start the new version.', { cause: err });
  }
  await waitUntilHealthy(created.id, healthyWithinMs);
  await commit(state);
}

/** Whether the database in place is the one the old version left. */
const isOldsDatabase = (state) => state.databaseBack || (!state.newStarted && !state.databaseReplaced);

/**
 * The database for the new version, while no panel runs. Doing it again after it was cut off
 * gives the same result: what the old version left is saved only while it is still in place.
 */
function switchDatabase(state) {
  if (isOldsDatabase(state)) snapshots.refresh(state.snapshot);
  if (!state.restoreFrom) return;
  save(state, { databaseReplaced: true, databaseBack: false });
  panelDatabase.replaceWith(state.restoreFrom);
  // Sessions that were signed out since, and those of accounts that were deleted since, are
  // in there again. So everybody signs in anew.
  db.run('DELETE FROM sessions');
  recordStart(state);
}

/** Going back swaps in a database from before anybody pressed the button: say it there too. */
function recordStart(state) {
  try {
    require('../settings').set('panel_went_back', { from: state.from, at: new Date().toISOString() });
    require('../../events').recordEvent({
      type: 'panel-update',
      actor: state.actor,
      summary: `Going back from panel version ${state.from} to ${state.to}, with the snapshot from before.`,
      details: { from: state.from, to: state.to, snapshot: state.restoreFrom },
    });
  } catch (err) {
    logger.warn('Could not record the start of the panel update.', { err: serializeError(err) });
  }
}

async function stop(id) {
  try {
    await getDocker().getContainer(id).stop({ t: STOP_SECONDS });
  } catch (err) {
    if (err.statusCode !== 304 && !gone(err)) throw err; // 304: it wasn't running
  }
}

async function start(id) {
  try {
    await getDocker().getContainer(id).start();
  } catch (err) {
    if (err.statusCode !== 304) throw err; // 304: it already runs
  }
}

/**
 * Give the new container the old one's name. When somebody made a container of their own with that
 * name in the meantime, that one is theirs: it stays as it is, and the new one keeps its name.
 */
async function takeName(state, fresh) {
  try {
    await getDocker().getContainer(fresh.Id).rename({ name: state.name });
  } catch (err) {
    const holder = err.statusCode === 409 ? await look(state.name) : null;
    if (!holder || holder.Id === state.oldId || holder.Id === fresh.Id) throw err;
    logger.warn('Another container has the name of the panel, so the new one keeps its own.', { name: state.name });
    trySave(state, { keptName: fresh.Name.replace(/^\//, '') });
  }
}

/**
 * The new version works: the old container goes, the new one takes its name and policy.
 * @param {object} state
 * @param {{ self?: boolean }} [o] self: the new container is the caller
 */
async function commit(state, { self = false } = {}) {
  if (state.phase !== 'finishing') trySave(state, { phase: 'finishing' });
  const docker = getDocker();
  const fresh = await findNew(state);
  if (!fresh) throw new UpdateProblem(REMOVED);
  // It was healthy, but Docker may have been restarted since. The old one goes only while the
  // new one is there.
  if (!self && !isHealthy(fresh)) {
    if (!fresh.State.Running) await start(fresh.Id);
    await waitUntilHealthy(fresh.Id, HEALTHY_WITHIN_MS);
  }
  await docker.getContainer(fresh.Id).update({ RestartPolicy: state.restartPolicy });
  await tryPointTag(state, state.targetImageId);
  if (fresh.Name !== `/${state.name}`) {
    if (await look(state.oldId)) {
      // Its volumes stay (no `v`): the new container uses them.
      await docker.getContainer(state.oldId).remove({ force: true });
    }
    await takeName(state, fresh);
  }
  trySave(state, { phase: 'done', endedAt: new Date().toISOString() });
}

/** Whether a panel worked with the new version's database after the switch was over. */
function usedSince(state) {
  const switched = Date.parse(state.switchedAt || state.startedAt);
  return !(panelDatabase.lastUsed() - switched <= IN_USE_AFTER_MS); // without a date: yes, to lose nothing
}

/**
 * Take the new version's traces out of the database, if it may have left any. The state file
 * can be weeks old, when nobody finished the update and the new version was used all the same.
 * What was recorded in that time is never thrown away.
 * @param {object} state
 * @param {{ leaveUsed?: boolean }} [o] leaveUsed: a database that was in use stays, whatever
 *   its layout
 */
function putDatabaseBack(state, { leaveUsed = false } = {}) {
  if (isOldsDatabase(state)) return;
  if (usedSince(state) && !state.keptAs) {
    // Going back, the one in place is from an older version, and that this version can read.
    if (leaveUsed || state.back || panelDatabase.sameLayoutAs(state.snapshot)) {
      logger.warn('The panel database was in use after the update was cut off, so it stays as it is.');
      return trySave(state, { databaseBack: true, keepSnapshot: true });
    }
    const keptAs = snapshots.keep();
    logger.warn('Saved the database that was in use after the update was cut off.', { file: keptAs });
    trySave(state, {
      keptAs,
      reason: `${state.reason || CUT_OFF} What version ${state.to} recorded until now is saved as the panel snapshot ${keptAs}.`,
    });
  }
  if (state.databaseReplaced || !panelDatabase.sameLayoutAs(state.snapshot)) {
    trySave(state, { databaseReplaced: true }); // cut off after this, the next try does it again
    if (!panelDatabase.replaceWith(state.snapshot, { orMoveIt: true })) {
      // Fine when an earlier try on a full disk had to use the snapshot itself.
      logger.warn('The snapshot from before the panel update is not there anymore.', { file: state.snapshot });
    }
  }
  // Only once: from here on the old version writes to it.
  trySave(state, { databaseBack: true });
}

/**
 * Back to the old version.
 * @param {object} state
 * @param {string} reason a sentence for people
 * @param {{ self?: boolean }} [o] self: the old container is the caller, before it has opened
 *   its database
 */
async function undo(state, reason, { self = false } = {}) {
  const docker = getDocker();
  const fresh = await findNew(state);
  if (!(await look(state.oldId))) {
    // Somebody deleted it. The new one is then the only panel there is.
    if (!fresh) throw new NothingLeft('Neither panel container is there anymore.');
    return commit(state);
  }
  trySave(state, { phase: 'undoing', reason: state.reason || reason });
  if (fresh) {
    if (state.newStarted && !state.details) trySave(state, { details: await lastWords(fresh) });
    await stop(fresh.Id);
    try {
      await docker.getContainer(fresh.Id).remove({ force: true });
    } catch (err) {
      if (!gone(err)) throw err;
    }
  }
  if (!isOldsDatabase(state)) {
    if (!self) await stop(state.oldId); // started by hand meanwhile: not on this database
    putDatabaseBack(state);
  }
  await docker.getContainer(state.oldId).update({ RestartPolicy: state.restartPolicy });
  if (!self) {
    await start(state.oldId);
    await sleep(STAYS_UP_MS);
    const old = await look(state.oldId);
    if (!old?.State.Running) throw new Error('The old panel stopped again right after it started.');
  }
  await tryPointTag(state, state.previousTagImageId);
  trySave(state, { phase: 'undone', endedAt: new Date().toISOString() });
}

module.exports = {
  forward,
  commit,
  undo,
  putDatabaseBack,
  switchDatabase,
  isOldsDatabase,
  isHealthy,
  trySave,
  helperIsAlive,
  replacedByHand,
  findNew,
  look,
  save,
  UpdateProblem,
  NothingLeft,
  CUT_OFF,
  LABEL,
};
