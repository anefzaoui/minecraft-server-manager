'use strict';

// What an update of the panel is doing right now, in one file in the data folder. Not in the
// database: that is one of the things being replaced. The panel writes it before it starts
// the helper, the helper after every step, and whoever comes next (the helper after a
// restart, the old panel or the new one) goes on from what it says.
//
// The versions before and after this one read it too, so what a field means can't change:
// docs/architecture.md, "Replacing the panel itself", lists what they rely on.
//
// It never holds the container's configuration: that carries the owner's environment, with
// passwords and keys in it. Whoever needs it asks Docker again.

const fs = require('node:fs');
const { dataPath } = require('../../storage/pathGuard');

const FILE = '.panel-update.json';
/** Nothing more happens in these. */
const ENDED = new Set(['done', 'undone']);

/**
 * @typedef {object} State
 * @property {string} id
 * @property {string} actor                who asked for it
 * @property {string} startedAt
 * @property {string} from                 the version that was running
 * @property {string} to
 * @property {boolean} back                going back to an older version
 * @property {'prepared' | 'creating' | 'stopping' | 'switching' | 'waiting' | 'finishing' | 'undoing' | 'done' | 'undone'} phase
 * @property {string} name                 the panel container's name
 * @property {string} oldId
 * @property {string} newName              the new container's name until it has proved itself
 * @property {string} [newId]
 * @property {string} helperName
 * @property {string} image                the image name the new container is made with
 * @property {string} targetImageId
 * @property {string | null} movedTag      the tag that is pointed at the new image, when the owner follows one
 * @property {string} [previousTagImageId] what that tag pointed at before
 * @property {{ Name?: string, MaximumRetryCount?: number }} restartPolicy the owner's
 * @property {string} [switchedAt]         when the new version got the database
 * @property {string} snapshot             the copy of the database from right before the switch
 * @property {string | null} restoreFrom   going back: the older version's own snapshot
 * @property {boolean} [newStarted]        the new version may have changed the database
 * @property {boolean} [databaseReplaced]
 * @property {boolean} [databaseBack]      the old version's database is in place again
 * @property {string} [keptAs]             the snapshot of a database that was in use in between
 * @property {boolean} [keepSnapshot]      `snapshot` was not put back although the update failed
 * @property {number} [attempts]           how often the helper has started
 * @property {string} [keptName]           the new container's name, when somebody else's has `name`
 * @property {string} [reason]             why it was undone, for people
 * @property {string} [details]            the end of the new version's log
 * @property {string} [endedAt]
 */

/** @returns {State | null} */
function read() {
  try {
    const state = JSON.parse(fs.readFileSync(dataPath(FILE), 'utf8'));
    return state && typeof state.id === 'string' && typeof state.phase === 'string' ? state : null;
  } catch {
    return null; // none, or not one of ours
  }
}

/** Written whole or not at all, and on the disk before the step it announces. */
function write(/** @type {State} */ state) {
  const partial = dataPath(`${FILE}.partial`);
  const fd = fs.openSync(partial, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(state, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(partial, dataPath(FILE));
}

function remove() {
  fs.rmSync(dataPath(FILE), { force: true });
}

const hasEnded = (/** @type {State} */ state) => ENDED.has(state.phase);

module.exports = { read, write, remove, hasEnded };
