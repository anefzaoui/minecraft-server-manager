'use strict';

// How a backup restore swaps a server's folder, and how the next start picks up
// after one that was cut off (#100).
//
// Everything happens between siblings in data/servers/, so each step is one
// rename on one filesystem, even when data/tmp is a different mount:
//
//   .restore-incoming-<id>-<suffix>   the backup, being extracted
//   .restore-displaced-<id>-<suffix>  the server's folder from before the restore
//   .restore-kept-<id>-<suffix>       a displaced folder boot could not judge
//
// The extracted folder gets a marker file holding the suffix once it is whole,
// so the rename that puts it in place also puts the proof in place. Only that
// proof lets anything delete the displaced folder. A server folder that merely
// has files in it proves nothing: panels up to 0.15.0 could leave a half-copied
// one, and saving a setting recreates a missing one.
//
// The marker goes last, once the mod list follows the restored files too
// (services/restoredContent.js). One that is still there at a start, without a
// displaced folder, means that this is left to do.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const config = require('../config');
const logger = require('../logger')(path.basename(__filename));

const MARKER = '.msm-restore-complete';
// The suffix never contains a dash, so it splits off unambiguously even when
// the server id has dashes in it.
const DISPLACED = /^\.restore-displaced-(.+)-([^-]+)$/;
const INCOMING_PREFIX = '.restore-incoming-';

/** Folder names (under data/servers) for one restore of this server. */
function swapNames(serverId) {
  const suffix = Date.now().toString(36);
  return {
    suffix,
    incoming: `${INCOMING_PREFIX}${serverId}-${suffix}`,
    displaced: `.restore-displaced-${serverId}-${suffix}`,
  };
}

/** Say that `dir` holds everything the restore `suffix` extracted. */
async function markComplete(dir, suffix) {
  const marker = path.join(dir, MARKER);
  await fsp.rm(marker, { recursive: true, force: true }); // the archive may carry one of its own
  await fsp.writeFile(marker, suffix);
}

/** The marker has done its job once the displaced folder is gone and the mod list follows the files. */
async function clearMarker(dir) {
  await fsp.rm(path.join(dir, MARKER), { force: true });
}

/**
 * What stands where the displaced folder came from. Throws when it can't be
 * read, so an unreadable folder is never taken for an empty one.
 * @returns {'missing' | 'empty' | 'restored' | 'unknown'}
 */
function stateOf(serverDir, suffix) {
  let names;
  try {
    names = fs.readdirSync(serverDir);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return 'missing';
    throw err;
  }
  if (names.length === 0) return 'empty';
  if (names.includes(MARKER) && fs.readFileSync(path.join(serverDir, MARKER), 'utf8') === suffix) return 'restored';
  return 'unknown';
}

/**
 * Files and bytes under a folder: the quickest way for a person to tell a
 * partial copy from a whole one. Anything unreadable is left out.
 */
function measure(dir) {
  const total = { files: 0, bytes: 0 };
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return total;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = measure(abs);
      total.files += sub.files;
      total.bytes += sub.bytes;
    } else if (entry.isFile()) {
      total.files += 1;
      total.bytes += fs.statSync(abs, { throwIfNoEntry: false })?.size ?? 0;
    }
  }
  return total;
}
const describe = ({ files, bytes }) =>
  `${files} ${files === 1 ? 'file' : 'files'}, ${(bytes / 1024 ** 2).toFixed(1)} MB`;

/**
 * Finish or undo restores that were cut off. Runs at boot, before the database
 * is open, so what a person should know is returned for recordRecoveries().
 * @returns {{serverId: string, summary: string, details: object}[]}
 */
function recoverInterruptedRestores() {
  const serversDir = path.join(config.dataDir, 'servers');
  const notices = [];
  // Newest first: if a server has several, the latest one is the world it had last.
  const entries = fs.readdirSync(serversDir).sort().reverse();
  for (const entry of entries) {
    const m = DISPLACED.exec(entry);
    if (!m) continue;
    try {
      const notice = settleDisplaced(serversDir, entry, m[1], m[2]);
      if (notice) notices.push(notice);
    } catch (err) {
      logger.error(
        'Could not settle a world displaced by a restore. It stays on disk, and the next start tries again.',
        {
          entry,
          serverId: m[1],
          err: /** @type {Error} */ (err).message,
        }
      );
    }
  }
  // Extractions that never went live. The backup they came from is still there.
  for (const entry of entries) {
    if (!entry.startsWith(INCOMING_PREFIX)) continue;
    try {
      fs.rmSync(path.join(serversDir, entry), { recursive: true, force: true });
      logger.info('Removed the unfinished extraction of an interrupted restore.', { entry });
    } catch (err) {
      logger.warn('Could not remove the unfinished extraction of an interrupted restore.', {
        entry,
        err: /** @type {Error} */ (err).message,
      });
    }
  }
  return notices;
}

function settleDisplaced(serversDir, entry, serverId, suffix) {
  const displaced = path.join(serversDir, entry);
  const serverDir = path.join(serversDir, serverId);
  const state = stateOf(serverDir, suffix);

  if (state === 'restored') {
    fs.rmSync(displaced, { recursive: true, force: true }); // the marker stays, see restoredServers()
    logger.info('Removed a leftover displaced-world directory from a completed restore.', { entry, serverId });
    return null;
  }

  if (state === 'unknown') {
    // Renamed so this is decided, and reported, once.
    const kept = `.restore-kept-${serverId}-${suffix}`;
    fs.renameSync(displaced, path.join(serversDir, kept));
    const inUse = measure(serverDir);
    const before = measure(path.join(serversDir, kept));
    logger.warn(
      'Kept both the server directory and the world displaced by a restore, because nothing shows that the restore finished. Check the world, then delete the copy you do not need.',
      { serverId, kept: `servers/${kept}`, inUse, before }
    );
    return {
      serverId,
      summary:
        `A restore may not have finished, so both copies of this server's files were kept. ` +
        `The server still uses the files it has now (${describe(inUse)}). ` +
        `The files from before the restore (${describe(before)}) are in servers/${kept} in the data folder. ` +
        `Check the world, then delete the copy you do not need.`,
      details: { kept: `servers/${kept}`, inUse, before },
    };
  }

  // rmdir, not a recursive delete: it refuses if anything is in there after all.
  if (state === 'empty') fs.rmdirSync(serverDir);
  fs.renameSync(displaced, serverDir);
  logger.warn(
    'Recovered a world displaced by a restore that was cut off. The restore did not complete; the pre-restore world is back in place.',
    { serverId }
  );
  return {
    serverId,
    summary: 'A restore was cut off before it finished. The files from before the restore are back in place.',
    details: {},
  };
}

/** The servers whose restored files are in place, but whose restore was cut off after that. */
function restoredServers() {
  const serversDir = path.join(config.dataDir, 'servers');
  const names = fs.readdirSync(serversDir);
  // A displaced folder that could not be removed still needs the marker as its proof.
  const undecided = new Set(names.map((name) => DISPLACED.exec(name)?.[1]));
  return names.filter(
    (name) => !name.startsWith('.') && !undecided.has(name) && fs.existsSync(path.join(serversDir, name, MARKER))
  );
}

/** Put what boot recovery (here and in worldSwap.js) did into the servers' history, once the database is open. */
function recordRecoveries(notices) {
  const { recordEvent } = require('../events');
  for (const notice of notices) recordEvent({ type: 'backup-warning', ...notice });
}

module.exports = {
  swapNames,
  markComplete,
  clearMarker,
  recoverInterruptedRestores,
  restoredServers,
  recordRecoveries,
};
