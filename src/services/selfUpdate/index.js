'use strict';

// Updating the panel from its own Settings page (#164), and choosing the version.
//
// The panel does everything it can while it still runs: it looks at how it was installed
// (install.js), downloads the new version, saves a snapshot of its database. Then it starts
// the helper container (helper.js), which stops it and puts the new version in its place
// (replace.js). What the helper does is in a file in the data folder (stateFile.js), and the
// next panel to start reads from it how it went: it writes the history and clears up, or
// finishes what a killed helper left behind.
//
// The version comes from the list of real releases and the image name is a constant, so
// nothing a request says ends up in an image name.

const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const config = require('../../config');
const db = require('../../db');
const settings = require('../settings');
const tasks = require('../tasks');
const opLock = require('../opLock');
const panelHold = require('../panelHold');
const panelUpdate = require('../panelUpdate');
const snapshots = require('../../storage/panelSnapshots');
const { readServers } = require('../../storage/panelDatabase');
const stateFile = require('./stateFile');
const install = require('./install');
const { IMAGE } = require('./official');
const httpError = require('../../utils/httpError');
const { serializeError } = require('../../utils/logSanitize');
const { captureError } = require('../../instrument');
const logger = require('../../logger')('selfUpdate');

const CURRENT = panelUpdate.installedVersion;
const LAST_RESULT = 'panel_update_result';
const HELPER_STARTS_WITHIN_MS = 60_000;
const WATCH_EVERY_MS = 3000;
const DOCS = `https://github.com/${panelUpdate.PANEL_REPO}/blob/main/docs/updates.md#updating-the-panel-itself`;

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());

// ---- The page ---------------------------------------------------------------

/**
 * One release as the page shows it: what can be done to get there from here.
 * @param {{ version: string, notesUrl: string, publishedAt: string | null }} release
 * @param {any} how what install.inspectInstall() says
 * @param {boolean} isNewest
 * @returns {any}
 */
function choice(release, how, isNewest) {
  const side = panelUpdate.compareVersions(release.version, CURRENT);
  const out = { ...release, isNewest, relation: side === 0 ? 'installed' : side === 1 ? 'newer' : 'older' };
  if (side === 0) return { ...out, action: 'none' };

  if (side === -1) {
    const snapshot = snapshots.forVersion(release.version, panelUpdate.compareVersions);
    if (!snapshot) {
      return {
        ...out,
        action: 'none',
        why: `Version ${release.version} can't read the database of a newer version, and there is no panel snapshot from that version or an older one to go back to.`,
      };
    }
    if (!how.canUpdate) {
      return {
        ...out,
        action: 'by-hand',
        why: `Version ${release.version} needs its own database back, and the panel can't put it there by itself here. ${how.why}`,
      };
    }
    return {
      ...out,
      action: 'back',
      snapshot: { file: snapshot.file, createdAt: snapshot.createdAt, version: snapshot.version },
      servers: serversNewerThan(snapshot.file),
      note: ownersFile(how, release.version, isNewest),
    };
  }

  if (how.canUpdate) return { ...out, action: 'update', note: ownersFile(how, release.version, isNewest) };
  return {
    ...out,
    action: how.hasCommand ? 'command' : 'none',
    why: how.why,
    command: how.hasCommand ? install.commandsFor(how, release.version, { isNewest }) : null,
  };
}

/**
 * The servers that got a newer Minecraft version since a snapshot. Going back to it, the panel
 * has them down with the older one, and a rebuild from that could damage their worlds.
 */
function serversNewerThan(/** @type {string} */ snapshot) {
  const { worldMc, installedMc, followsNewest, compareMc } = require('../installedVersion');
  const then = new Map(readServers(snapshot).map((s) => [s.id, s.mc_version]));
  return require('../servers')
    .listServers()
    .map((s) => ({
      name: s.display_name,
      // What it really has: LATEST says nothing, and a new setting is only installed at a start.
      now: worldMc(s) || installedMc(s) || (followsNewest(s.mc_version) ? null : s.mc_version),
      then: then.get(s.id),
    }))
    .filter((s) => s.now && s.then && Number(compareMc(s.now, s.then)) > 0);
}

/**
 * What the owner should change in the file or command they start the panel with, so the next
 * time it is made from there it is still the version they chose. Null when there is nothing.
 */
function ownersFile(how, version, isNewest) {
  const ref = `${IMAGE}:v${version}`;
  if (how.followsLatest && isNewest) return null;
  const file = how.compose
    ? `your Compose file${how.compose.files.length ? ` (${how.compose.files.join(', ')})` : ''}`
    : 'the docker run command you start the panel with';
  if (how.followsLatest) {
    return `Afterwards, set the image to ${ref} in ${file}. It asks for the newest version now, so the next pull would bring that one back.`;
  }
  return `Afterwards, set the image to ${ref} in ${file}. It names ${how.image.tag} now, and making the panel from it again would start that version on a database it may not be able to read.`;
}

/** Everything the page shows after Check for Updates. */
async function overview({ refresh = false } = {}) {
  const update = /** @type {any} */ (await panelUpdate.checkLatest({ refresh }));
  // GitHub can be away: what is known about the newest version is still shown.
  const releases = await panelUpdate.listReleases().catch((err) => {
    if (update.error) return [];
    throw err;
  });
  const how = await install.inspectInstall();
  return {
    update,
    docsUrl: DOCS,
    canUpdate: how.canUpdate,
    releases: releases.map((release, i) => choice(release, how, i === 0)),
  };
}

let preparing = false;

/**
 * For the page while the panel is being replaced, and for its result afterwards. The page that
 * asks can be from the version before or after this one (docs/architecture.md).
 */
function status() {
  const state = stateFile.read();
  return {
    version: CURRENT,
    preparing,
    update: state && {
      from: state.from,
      to: state.to,
      phase: state.phase,
      ended: stateFile.hasEnded(state),
      rescue: rescueCommand(state),
    },
    result: lastResult(),
  };
}
/** How the last update went, as long as the panel still runs the version that speaks of. */
function lastResult() {
  const result = settings.get(LAST_RESULT);
  if (!result || CURRENT === (result.worked ? result.to : result.from)) return result;
  settings.remove(LAST_RESULT); // another version was installed since, by hand or otherwise
  return null;
}
const dismissResult = () => settings.remove(LAST_RESULT);

// ---- Starting one -----------------------------------------------------------

/** Throws while anything runs that a restart of the panel would cut off. */
function assertIdle(/** @type {string | null} */ ownTask = null) {
  const task = tasks.listTasks().find((t) => t.state === 'running' && t.id !== ownTask);
  if (!task && !opLock.running().length) return;
  throw httpError(
    409,
    `The panel is still busy${task ? ` with "${task.title.replace(/[….]+$/, '')}"` : ' with one of your servers'}. Wait until that is done, then try again.`
  );
}

/**
 * Start an update to a released version. Resolves with the id of the task that prepares it;
 * when that task is done, the panel is about to stop.
 * @param {{ version: string, snapshot?: string | null }} wanted snapshot: going back, the
 *   file the person agreed to
 * @param {{ actor: string }} o
 */
async function start({ version, snapshot = null }, { actor }) {
  if (stateFile.read()) throw httpError(409, 'The panel is already being updated.');
  const releases = await panelUpdate.listReleases();
  const index = releases.findIndex((release) => release.version === version);
  if (index === -1) throw httpError(400, 'That is not a released version of the panel.');
  const how = await install.inspectInstall();
  const chosen = choice(releases[index], how, index === 0);
  if (chosen.action !== 'update' && chosen.action !== 'back') {
    throw httpError(409, chosen.why || 'The panel already runs that version.');
  }
  if (chosen.action === 'back' && chosen.snapshot.file !== snapshot) {
    throw httpError(409, 'The snapshots changed since you opened this. Check for updates again, then try once more.');
  }
  assertIdle();
  if (stateFile.read()) throw httpError(409, 'The panel is already being updated.');

  const back = chosen.action === 'back';
  // The title says it to everybody who sees the tasks, so it holds nothing private. The task
  // ends when the panel is about to restart, so it doesn't speak of the whole update.
  return tasks.run(
    back ? `Preparing to go back to version ${version}…` : `Preparing the update to version ${version}…`,
    { actor },
    (task) => prepare(task, { version, back, snapshot, isNewest: index === 0, actor })
  );
}

async function prepare(task, { version, back, snapshot, isNewest, actor }) {
  const { recordEvent } = require('../../events');
  preparing = true;
  settings.remove(LAST_RESULT);
  recordEvent({
    type: 'panel-update',
    actor,
    summary: back
      ? `Going back from panel version ${CURRENT} to ${version}, with the snapshot from before.`
      : `Updating the panel from version ${CURRENT} to ${version}.`,
    details: { from: CURRENT, to: version, ...(back ? { snapshot } : {}) },
  });
  /** @type {import('./stateFile').State | null} */
  let state = null;
  let saved = '';
  try {
    task.step(`Downloading version ${version}…`);
    const { targetImageId } = await download(version, task);

    task.step('Looking at the panel container…');
    const how = await install.inspectInstall();
    if (!how.canUpdate) throw httpError(409, how.why);

    task.step('Saving a snapshot of the panel database…');
    // The older ones make room for it once the update has worked.
    saved = (await snapshots.create('pre-upgrade', { toVersion: version, makeRoom: false })).file;

    // From here to the restart nothing new may begin. No await in between.
    assertIdle(task.id);
    panelHold.hold();

    task.step('Starting the switch…');
    state = await describe({ how, version, back, snapshot, saved, targetImageId, isNewest, actor });
    stateFile.write(state);
    await startHelper(state, how);
    watch();
    return { restarting: true, rescue: rescueCommand(state) };
  } catch (err) {
    panelHold.release();
    if (state) await clearAway(state);
    if (saved) snapshots.remove(saved);
    logger.error('The panel update could not be started. Nothing was changed.', {
      to: version,
      err: serializeError(err),
    });
    const problem = friendly(err, version);
    recordEvent({
      type: 'panel-update-failed',
      actor,
      summary: `The panel stays on version ${CURRENT}. ${problem.message}`,
      details: { from: CURRENT, to: version },
    });
    throw problem;
  } finally {
    preparing = false;
  }
}

/** A sentence for the person who pressed the button. */
function friendly(err, version) {
  if (err.status) return err;
  if (/ENOSPC|disk is full|no space left/i.test(String(err.message))) {
    return httpError(409, 'There is not enough free disk space for the update. Nothing was changed.');
  }
  return httpError(502, err.friendly || `Version ${version} could not be started. Nothing was changed.`);
}

async function download(version, task) {
  const { getDocker } = require('../../docker/connect');
  const ref = `${IMAGE}:v${version}`;
  try {
    await require('../../docker/images').pullImage(
      ref,
      /** @type {any} */ (({ current, total }) => task.progress(current, total))
    );
    return { targetImageId: (await getDocker().getImage(ref).inspect()).Id };
  } catch (err) {
    if (/ENOSPC|no space left/i.test(String(err.message))) throw err;
    throw Object.assign(err, {
      status: undefined,
      friendly: `Version ${version} could not be downloaded. Check the panel's internet connection. Nothing was changed.`,
    });
  }
}

/** A container name nobody has. @param {string} wanted */
async function freeName(wanted) {
  const { look } = require('./replace');
  for (let i = 1; ; i += 1) {
    const name = i === 1 ? wanted : `${wanted}-${i}`;
    if (!(await look(name))) return name;
  }
}

async function describe({ how, version, back, snapshot, saved, targetImageId, isNewest, actor }) {
  const { getDocker } = require('../../docker/connect');
  const { container } = how.raw;
  // Following :latest, the panel keeps doing so: that tag is pointed at the new image here,
  // which is what a pull would have done. A fixed version is replaced by the chosen one.
  const movedTag = how.followsLatest ? how.imageRef : null;
  let previousTagImageId = container.Image;
  if (movedTag) {
    try {
      previousTagImageId = (await getDocker().getImage(movedTag).inspect()).Id;
    } catch {
      /* the tag is gone here: then it goes back to the image that runs */
    }
  }
  /** @type {import('./stateFile').State} */
  const state = {
    id: crypto.randomBytes(8).toString('hex'),
    actor,
    startedAt: new Date().toISOString(),
    from: CURRENT,
    to: version,
    back,
    phase: 'prepared',
    name: how.name,
    oldId: container.Id,
    newName: await freeName(`${how.name}-new`),
    helperName: await freeName(`${how.name}-updater`),
    image: movedTag || `${IMAGE}:v${version}`,
    targetImageId,
    movedTag,
    previousTagImageId,
    restartPolicy: container.HostConfig.RestartPolicy,
    snapshot: saved,
    restoreFrom: back ? snapshot : null,
  };
  logger.info('Prepared an update of the panel.', { id: state.id, from: state.from, to: version, isNewest, actor });
  return state;
}

/**
 * The helper: the running version's image, with this container's data folder and socket and
 * its rights to use them, and nothing else of its settings. No network: it needs none.
 */
async function startHelper(state, how) {
  const { getDocker } = require('../../docker/connect');
  const { LABEL } = require('./containerSpec');
  const { container } = how.raw;
  const host = container.HostConfig;
  const socket = install.socketPath();
  const helper = await getDocker().createContainer({
    name: state.helperName,
    Image: container.Image,
    Entrypoint: ['node'],
    Cmd: ['src/services/selfUpdate/helper.js', state.id],
    WorkingDir: config.root,
    User: container.Config.User,
    Env: [
      `DATA_DIR=${config.dataDir}`,
      `DOCKER_HOST=unix://${socket}`,
      // The settings insist on one. This one signs nothing.
      `SESSION_SECRET=${crypto.randomBytes(24).toString('hex')}`,
    ],
    Labels: { [`${LABEL}.helper`]: state.id },
    Healthcheck: { Test: ['NONE'] },
    HostConfig: {
      VolumesFrom: [container.Id],
      NetworkMode: 'none',
      RestartPolicy: { Name: 'unless-stopped' },
      GroupAdd: host.GroupAdd,
      SecurityOpt: host.SecurityOpt,
      Privileged: host.Privileged,
      UsernsMode: host.UsernsMode,
    },
  });
  await helper.start();

  // It says so in the file once it runs: only then is this panel's part over.
  const until = Date.now() + HELPER_STARTS_WITHIN_MS;
  while (stateFile.read()?.phase === 'prepared') {
    if (Date.now() > until) throw new Error('The helper container did not start working.');
    await sleep(500);
  }
}

/**
 * What brings a panel back when nothing else does. It deletes nothing: in the last moment of an
 * update the new container is the only one. The old panel clears the new one away itself.
 */
const rescueCommand = (/** @type {{ newName: string, name: string }} */ state) => [
  `docker stop ${state.newName}`,
  `docker start ${state.name}`,
];

/** The helper of an update that ended, or never began. */
async function clearAway(state) {
  const { getDocker } = require('../../docker/connect');
  const { look, LABEL } = require('./replace');
  try {
    const helper = await look(state.helperName);
    if (helper && (helper.Config.Labels || {})[`${LABEL}.helper`] === state.id) {
      await getDocker().getContainer(helper.Id).remove({ force: true });
    }
  } catch (err) {
    if (err.statusCode !== 404 && err.statusCode !== 409) {
      logger.warn('Could not remove the container that updated the panel.', { err: serializeError(err) });
    }
  }
  stateFile.remove();
}

// ---- Before and after a restart ---------------------------------------------

/** Called before the database is opened. Does nothing unless an update isn't finished. */
function settleBeforeBoot() {
  const state = stateFile.read();
  if (!state || stateFile.hasEnded(state)) return;
  logger.info('A panel update is not finished yet, so the panel looks into it first.', { phase: state.phase });
  // Waits for Docker, and everything after this in the panel's start happens at once.
  const { status: code, error } = spawnSync(process.execPath, [path.join(__dirname, 'settle.js')], {
    stdio: 'inherit',
  });
  if (error || code !== 0) {
    throw new Error(
      `An update of the panel to version ${state.to} was cut off, and the panel could not clear it up. Free some disk space if the disk is full, then start it again. docs/updates.md says how to go back by hand.`,
      { cause: error }
    );
  }
}

let watching = false;
/**
 * Follow an update until it has ended, then write down how it went. Runs in the panel that
 * started it, in case the helper dies early, and in the one that starts afterwards.
 */
function watch() {
  if (watching || !stateFile.read()) return;
  watching = true;
  (async () => {
    let alone = 0;
    for (;;) {
      await sleep(WATCH_EVERY_MS);
      let state = stateFile.read();
      if (!state) return;
      try {
        if (!stateFile.hasEnded(state)) {
          const { helperIsAlive } = require('./replace');
          // Twice in a row: the helper removes itself a moment after its last step.
          alone = (await helperIsAlive(state)) ? 0 : alone + 1;
          if (alone < 2) continue;
          state = await takeOver(state);
        }
        return await conclude(state);
      } catch (err) {
        logger.warn('Could not finish the panel update yet. It is tried again.', { err: serializeError(err) });
        await sleep(30_000);
      }
    }
  })()
    .catch((err) => {
      logger.error('Following the panel update failed.', { err: serializeError(err) });
      captureError(err, { scope: 'self-update' });
    })
    .finally(() => {
      watching = false;
      panelHold.release();
    });
}

/**
 * The helper is gone and the update isn't finished: this panel does the rest.
 * @returns {Promise<import('./stateFile').State>} how it ended, also when the disk is too full
 *   to write that down
 */
async function takeOver(state) {
  const { commit, undo, trySave, CUT_OFF } = require('./replace');
  const own = require('../../docker/ownContainer').ownContainerId();
  logger.warn('The panel update was left unfinished, so this panel finishes it.', { phase: state.phase });
  if (own && state.newId?.startsWith(own)) {
    await commit(state, { self: true });
    return state;
  }
  // The database was looked after before this panel opened it, or never changed hands.
  if (own && state.oldId.startsWith(own)) {
    const mine = { ...state, newStarted: false, databaseReplaced: false };
    await undo(mine, CUT_OFF, { self: true });
    return mine;
  }
  // A panel somebody made by hand. The other containers are theirs to delete.
  trySave(state, {
    phase: CURRENT === state.to ? 'done' : 'undone',
    reason: state.reason || CUT_OFF,
    endedAt: new Date().toISOString(),
  });
  return state;
}

/** The last update written into the history: conclude() can be tried more than once. */
let told = '';

/** History, the note on the Settings page, and nothing left behind. */
async function conclude(state) {
  try {
    if (told !== state.id) {
      db.transaction(() => tell(state));
      told = state.id;
    }
    clearSnapshots(state);
    await clearAway(state);
  } finally {
    panelHold.release();
  }
}

/** Only an update that worked makes room among the older snapshots; any other takes its own away. */
function clearSnapshots(state) {
  if (state.phase === 'done') return snapshots.prune('pre-upgrade', state.snapshot);
  // Not when it is still the only copy of what the old version had.
  if (require('./replace').isOldsDatabase(state) && !state.keepSnapshot) snapshots.remove(state.snapshot);
}

/** Somebody else's container has the panel's name: what to say, and how to clear it up. */
const keptName = (/** @type {string} */ container, /** @type {string} */ taken) => ({
  container,
  taken,
  commands: [`docker stop ${taken}`, `docker rm ${taken}`, `docker rename ${container} ${taken}`].join('\n'),
});

function tell(state) {
  const worked = state.phase === 'done';
  // A version without this code ran in between and nobody read the file: old news.
  if (CURRENT === (worked ? state.to : state.from)) {
    const reason = worked ? null : state.reason;
    const names = worked && state.keptName ? keptName(state.keptName, state.name) : null;
    require('../../events').recordEvent({
      type: worked ? 'panel-updated' : 'panel-update-failed',
      actor: state.actor,
      summary: worked
        ? `The panel ${state.back ? 'went back' : 'was updated'} from version ${state.from} to ${state.to}.${names ? ` Its container is called ${names.container}, because another container has the name ${names.taken}.` : ''}`
        : `${state.back ? 'Going back' : 'Updating the panel'} to version ${state.to} failed, so it is on ${state.from} again. ${reason}`,
      details: { from: state.from, to: state.to, ...(worked ? { snapshot: state.snapshot } : {}) },
    });
    settings.set(LAST_RESULT, {
      worked,
      back: state.back,
      from: state.from,
      to: state.to,
      reason,
      details: worked ? null : state.details || null,
      names,
      at: state.endedAt || new Date().toISOString(),
    });
    logger.info('The panel update has ended.', { worked, from: state.from, to: state.to, reason });
  }
}

module.exports = {
  overview,
  status,
  lastResult,
  dismissResult,
  start,
  settleBeforeBoot,
  watch,
  choice,
  conclude,
  takeOver,
};
