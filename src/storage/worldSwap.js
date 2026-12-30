'use strict';

// How a world install puts new world folders in place of the old ones, and how
// the next start finishes one that was cut off (#146).
//
// Everything happens inside the server's own folder, so each step is one rename
// on one filesystem even when data/tmp is a different disk:
//
//   .msm-world-install-<suffix>/
//     new/<world>[_nether|_the_end]   the world being installed
//     old/<world>[_nether|_the_end]   what it replaces
//     swap.json                       the plan, written once new/ is whole
//
// Without swap.json nothing live has been touched, so a leftover folder is just
// deleted. With it, every remaining step can be told from what is on disk, so the
// next start carries on where the last one stopped. Going forward is right: the
// new world is complete, and the server was backed up before the install.

const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');
const logger = require('../logger')(path.basename(__filename));

const PREFIX = '.msm-world-install-';
const PLAN = 'swap.json';

/**
 * Folders for one install, inside the server's folder.
 * @param {string} serverDir
 */
function openInstall(serverDir) {
  const suffix = Date.now().toString(36);
  const dir = path.join(serverDir, `${PREFIX}${suffix}`);
  const fresh = path.join(dir, 'new');
  const old = path.join(dir, 'old');
  fs.mkdirSync(fresh, { recursive: true });
  fs.mkdirSync(old, { recursive: true });
  return { dir, fresh, old };
}

/**
 * Do every step of the plan that hasn't been done yet.
 * @param {string} dir the install's folder
 * @param {string[]} names world folders this install is about; one that isn't in
 *   `incoming` is only moved away (the old Nether of a world that had one)
 * @param {string[]} incoming the names new/ held when the plan was written
 */
function roll(dir, names, incoming) {
  const serverDir = path.dirname(dir);
  for (const name of names) {
    const live = path.join(serverDir, name);
    const next = path.join(dir, 'new', name);
    const old = path.join(dir, 'old', name);
    const waiting = fs.existsSync(next);
    if (incoming.includes(name) && !waiting) continue; // already in place
    if (fs.existsSync(live)) {
      if (fs.existsSync(old))
        throw Object.assign(new Error(`${name} came back while it was replaced`), { code: 'KEPT' });
      fs.renameSync(live, old);
    }
    if (waiting) fs.renameSync(next, live);
  }
}

/** Put everything back as it was before roll(). */
function rollBack(dir, names, incoming) {
  const serverDir = path.dirname(dir);
  for (const name of names) {
    const live = path.join(serverDir, name);
    const next = path.join(dir, 'new', name);
    const old = path.join(dir, 'old', name);
    if (incoming.includes(name) && !fs.existsSync(next) && fs.existsSync(live)) fs.renameSync(live, next);
    if (fs.existsSync(old) && !fs.existsSync(live)) fs.renameSync(old, live);
  }
}

/**
 * Swap the prepared folders in. On an error the server is as it was before.
 * The caller ends with closeInstall().
 * @param {string} dir
 * @param {string[]} names see roll()
 */
function swapIn(dir, names) {
  const incoming = fs.readdirSync(path.join(dir, 'new'));
  const plan = path.join(dir, PLAN);
  fs.writeFileSync(`${plan}.tmp`, JSON.stringify({ names, incoming }));
  fs.renameSync(`${plan}.tmp`, plan);
  try {
    roll(dir, names, incoming);
  } catch (err) {
    rollBack(dir, names, incoming);
    fs.rmSync(plan, { force: true }); // undone, so the next start must not redo it
    throw err;
  }
  fs.rmSync(plan, { force: true }); // done: what is left in dir can go
}

/**
 * Delete an install's folder, whether it worked or not. One that still has its
 * plan could be neither finished nor undone and may hold the only copy of the
 * old world, so it stays for the next start to settle.
 * @param {string} dir
 */
async function closeInstall(dir) {
  if (fs.existsSync(path.join(dir, PLAN))) {
    logger.error('A world install could not be undone. The next start of the panel finishes it.', {
      serverId: path.basename(path.dirname(dir)),
    });
    return;
  }
  await fs.promises.rm(dir, { recursive: true, force: true }).catch((err) => {
    logger.warn('Could not delete the leftovers of a world install. The next start tries again.', {
      serverId: path.basename(path.dirname(dir)),
      err: err.message,
    });
  });
}

/**
 * Finish or drop installs that were cut off. Runs at boot, before the database is
 * open, so what a person should know is returned for recordRecoveries().
 * @returns {{serverId: string, type: string, summary: string, details: object}[]}
 */
function recoverInterruptedInstalls() {
  const serversDir = path.join(config.dataDir, 'servers');
  const notices = [];
  for (const entry of fs.readdirSync(serversDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const serverDir = path.join(serversDir, entry.name);
    /** @type {string[]} */
    let installs;
    try {
      installs = fs.readdirSync(serverDir).filter((name) => name.startsWith(PREFIX));
    } catch {
      continue; // a folder the panel can't read has no install of ours to finish
    }
    for (const name of installs) {
      try {
        const notice = settle(path.join(serverDir, name), entry.name);
        if (notice) notices.push(notice);
      } catch (err) {
        logger.error('Could not finish a world install that was cut off. The next start tries again.', {
          serverId: entry.name,
          entry: name,
          err: /** @type {Error} */ (err).message,
        });
      }
    }
  }
  return notices;
}

function settle(dir, serverId) {
  const plan = path.join(dir, PLAN);
  if (!fs.existsSync(plan)) {
    fs.rmSync(dir, { recursive: true, force: true });
    logger.info('Removed the unfinished extraction of a world install.', { serverId });
    return null;
  }
  const { names, incoming } = JSON.parse(fs.readFileSync(plan, 'utf8'));
  try {
    roll(dir, names, incoming);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'KEPT') throw err;
    // The server ran in between and made a world of its own: nothing here can
    // say which one is wanted, so all of them stay.
    const kept = `world-install-kept-${path.basename(dir).slice(PREFIX.length)}`;
    fs.renameSync(dir, path.join(path.dirname(dir), kept));
    logger.warn('Kept every copy of a world whose install was cut off, because the server made a new one since.', {
      serverId,
      kept,
    });
    return {
      serverId,
      type: 'backup-warning',
      summary:
        `A world install was cut off, and the server has made new world files since, so every copy was kept. ` +
        `The installed world and the one before it are in ${kept} in this server's files.`,
      details: { kept },
    };
  }
  fs.rmSync(dir, { recursive: true, force: true });
  logger.info('Finished a world install that was cut off.', { serverId, world: names[0] });
  return {
    serverId,
    type: 'world-installed',
    summary: `A world install was cut off when the panel stopped. It was finished at the next start, as "${names[0]}".`,
    details: { installedAs: names[0] },
  };
}

module.exports = { openInstall, swapIn, closeInstall, recoverInterruptedInstalls };
