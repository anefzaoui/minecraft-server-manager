'use strict';

// Whatever moment the panel dies at during a restore, the next start must leave
// the server with one complete world: the one from before, or the restored one
// (#100). The restore runs for real here, with tmp/ on "another filesystem"
// (renames between it and servers/ fail with EXDEV), and is cut off at every
// file operation in turn.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { migrate } = require('../src/db/migrate');
migrate();
const db = require('../src/db');
const containers = require('../src/docker/containers');
// No Docker: stubbed before backups.js loads, since it takes inspectStatus at load time.
containers.inspectStatus = async () => ({ exists: false });
const servers = require('../src/services/servers');
const { dataPath } = require('../src/storage/pathGuard');
const { ensureDataRoot } = require('../src/storage/dataRoot');
const backups = require('../src/services/backups');
servers.stopServerUnguarded = async () => {};

const FILES = ['server.properties', 'world/level.dat', 'world/region/r.0.0.mca', 'world/region/r.0.1.mca'];

function writeServer(dir, content) {
  for (const rel of FILES) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
}

/** { 'world/level.dat': 'content', … } for every file under dir. */
function readTree(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const abs = path.join(e.parentPath, e.name);
    out[path.relative(dir, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
  }
  return out;
}
const holds = (dir, content) => {
  const tree = readTree(dir);
  return FILES.every((rel) => tree[rel] === content);
};
const siblingsOf = (id) =>
  fs.readdirSync(dataPath('servers')).filter((name) => name.startsWith('.restore-') && name.includes(id));

/** A server holding 'old', and a backup of it holding 'new'. */
async function seed(id) {
  ensureDataRoot();
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb)
     VALUES (?, 'Crash', 'PAPER', 47500, 48500, 'x', 1024, 1536)`,
    id
  );
  const dir = dataPath('servers', id);
  writeServer(dir, 'new');
  fs.mkdirSync(dataPath('backups', id), { recursive: true });
  await backups.zipDirectory(dir, dataPath('backups', id, 'a.zip'));
  db.run(
    `INSERT INTO backups (id, server_id, filename, rel_path, size_bytes, reason) VALUES (?, ?, 'a.zip', ?, 1, 'manual')`,
    `bk_${id}`,
    id,
    `backups/${id}/a.zip`
  );
  writeServer(dir, 'old');
  return dir;
}

/** Do `action` on the first half of the files under `dir`, the way a cut-off copy or delete would. */
function halfOf(dir, action) {
  const files = Object.keys(readTree(dir));
  for (const rel of files.slice(0, Math.ceil(files.length / 2))) action(rel);
}

/**
 * Put tmp/ on another filesystem, and kill the "process" at the step-th file
 * operation that touches servers/: that one is left half done, and nothing
 * after it ever runs.
 */
function interruptAt(step) {
  const real = { rename: fsp.rename, cp: fsp.cp, rm: fsp.rm, writeFile: fsp.writeFile };
  const root = dataPath('servers');
  const inServers = (p) => typeof p === 'string' && p.startsWith(root + path.sep);
  const never = () => new Promise(() => {});
  let count = 0;
  let deadAt = null;
  let reportDeath;
  const died = new Promise((resolve) => (reportDeath = resolve));

  const half = {
    rename() {}, // atomic: it happened or it didn't
    cp: (from, to) =>
      halfOf(from, (rel) => {
        fs.mkdirSync(path.dirname(path.join(to, rel)), { recursive: true });
        fs.copyFileSync(path.join(from, rel), path.join(to, rel));
      }),
    rm: (target) => {
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
        halfOf(target, (rel) => fs.rmSync(path.join(target, rel)));
      }
    },
    writeFile: (file) => fs.writeFileSync(file, ''),
  };
  for (const op of Object.keys(real)) {
    fsp[op] = async (...args) => {
      if (deadAt) return never();
      if (!args.slice(0, 2).some(inServers)) return real[op](...args);
      if (op === 'rename' && inServers(args[0]) !== inServers(args[1])) {
        throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
      }
      count += 1;
      if (count !== step) return real[op](...args);
      half[op](...args);
      deadAt = `${op} ${path.basename(args[0])}`;
      reportDeath();
      return never();
    };
  }
  return { died, diedAt: () => deadAt, putBack: () => Object.assign(fsp, real) };
}

test('a restore cut off at any file operation leaves a complete world after the next start', async () => {
  const outcomes = [];
  for (let step = 1; ; step += 1) {
    assert.ok(step < 50, 'the restore should finish within 50 file operations');
    const id = `srv_cut${step}`;
    const dir = await seed(id);
    const crash = interruptAt(step);
    try {
      await Promise.race([backups.restoreBackup(id, `bk_${id}`, { skipSafety: true }), crash.died]);
    } finally {
      crash.putBack();
    }
    ensureDataRoot(); // the next start
    outcomes.push({
      cutOffAt: crash.diedAt() || 'not cut off',
      world: holds(dir, 'old') ? 'old' : holds(dir, 'new') ? 'new' : readTree(dir),
      leftovers: siblingsOf(id),
    });
    if (!crash.diedAt()) break;
  }

  const broken = outcomes.filter((o) => typeof o.world !== 'string' || o.leftovers.length);
  assert.deepEqual(broken, [], 'every cut-off must end with one complete world and nothing left behind');
  assert.equal(outcomes.at(-1).world, 'new', 'a restore that is not cut off puts the backup in place');
  assert.ok(outcomes.length > 3, `the restore was cut off at only ${outcomes.length - 1} places`);
});

test('a world parked by a restore that failed is not deleted when something recreated the server folder', async () => {
  const id = 'srv_failedswap';
  const dir = await seed(id);
  // The swap fails halfway and so does putting the world back (a locked folder, say).
  const realRename = fsp.rename;
  fsp.rename = async (from, to) => {
    if (to === dir) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    return realRename(from, to);
  };
  try {
    await assert.rejects(backups.restoreBackup(id, `bk_${id}`, { skipSafety: true }), { code: 'EPERM' });
  } finally {
    fsp.rename = realRename;
  }
  // The panel keeps running, and saving a setting writes a new server folder.
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'server.properties'), 'fresh');

  ensureDataRoot();

  const places = [dir, ...siblingsOf(id).map((name) => dataPath('servers', name))];
  assert.deepEqual(
    places.filter((p) => holds(p, 'old')).length,
    1,
    `the old world should still exist, found only ${JSON.stringify(places.map(readTree))}`
  );
});
