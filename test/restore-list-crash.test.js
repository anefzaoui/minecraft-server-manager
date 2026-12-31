'use strict';

// The panel dies in the middle of a restore, after the restored files are in place:
// the next start makes the mod list follow them. The restore runs in a process that is
// really killed, and the next start is the real server.js.

require('./helpers/env');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const app = require('./helpers/app');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const { ensureDataRoot } = require('../src/storage/dataRoot');
const backups = require('../src/services/backups');
require('../src/docker/containers').inspectStatus = async () => ({ exists: false });

const SRC = path.join(__dirname, '..', 'src');
const MARKER = '.msm-restore-complete';

/** Run code as a process of its own, in this test's data folder and without the internet. */
function run(code, env = {}) {
  const offline = "globalThis.fetch = async () => { throw new TypeError('fetch failed'); };";
  const setup = `const SRC = ${JSON.stringify(SRC)}; const fs = require('node:fs'); const fsp = require('node:fs/promises');`;
  return spawn(process.execPath, ['-e', `${offline}${setup}${code}`], {
    cwd: os.tmpdir(), // no .env there
    env: { ...process.env, ...env },
    stdio: 'ignore',
  });
}

/** A restore that ends its own process when it gets to `moment`. */
async function dieDuringRestore(id, moment, { followFiles = true } = {}) {
  const child = run(`
    const die = () => { process.kill(process.pid, 'SIGKILL'); return new Promise(() => {}); };
    ${moment}
    require(SRC + '/docker/containers').inspectStatus = async () => ({ exists: false });
    require(SRC + '/services/servers').stopServerUnguarded = async () => {};
    require(SRC + '/services/backups')
      .restoreBackup('${id}', 'bk_${id}', { skipSafety: true, followFiles: ${followFiles} })
      .then(() => process.exit(7), () => process.exit(8));
  `);
  const [code, signal] = await once(child, 'exit');
  assert.ok(signal === 'SIGKILL' || (process.platform === 'win32' && code === 1), `died by itself (${code})`);
}
const REMOVING_THE_OLD_FOLDER = `const rm = fsp.rm;
  fsp.rm = (target, ...rest) => (String(target).includes('.restore-displaced-') ? die() : rm(target, ...rest));`;
const READING_THE_MODS = 'fs.createReadStream = die;';

async function freePort() {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = /** @type {net.AddressInfo} */ (probe.address());
  probe.close();
  await once(probe, 'close');
  return port;
}

/** Start the panel, wait for it to answer and for `until`, and end it. */
async function startPanel(until, trouble = '') {
  const port = await freePort();
  const child = run(`${trouble} require(SRC + '/server.js');`, { PANEL_PORT: String(port), PANEL_HOST: '127.0.0.1' });
  const ended = once(child, 'exit');
  try {
    const answers = () =>
      fetch(`http://127.0.0.1:${port}/healthz`).then(
        (r) => r.ok,
        () => false
      );
    for (const wanted of [answers, until]) {
      const giveUp = Date.now() + 120_000;
      while (!(await wanted())) {
        assert.equal(child.exitCode, null, 'the panel runs');
        assert.ok(Date.now() < giveUp, `waited too long for ${wanted.name}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  } finally {
    child.kill('SIGKILL');
    await ended;
  }
}

/** A backup with "old" in it, and since then "old" was removed and "new" added. */
async function seed(id) {
  ensureDataRoot();
  app.seedServer(id);
  db.run("UPDATE servers SET type = 'FABRIC' WHERE id = ?", id);
  const file = (name) => dataPath('servers', id, 'mods', `${name}.jar`);
  fs.mkdirSync(path.dirname(file('x')), { recursive: true });
  for (const name of ['old', 'new']) {
    const text = `${name} of ${id}`;
    db.run(
      `INSERT INTO library_files (id, category, name, filename, rel_path, sha256, size_bytes)
       VALUES (?, 'mod', ?, ?, 'x', ?, ?)`,
      ...[`${id}-${name}`, name, `${name}.jar`, require('node:crypto').hash('sha256', text), text.length]
    );
  }
  fs.writeFileSync(file('old'), `old of ${id}`);
  const b = await backups.createBackup(id);
  db.run('UPDATE backups SET id = ? WHERE id = ?', `bk_${id}`, b.id);
  fs.rmSync(file('old'));
  fs.writeFileSync(file('new'), `new of ${id}`);
  db.run(
    `INSERT INTO server_content (id, server_id, library_id, kind, managed_by, name, filename)
     VALUES (?, ?, ?, 'mod', 'overlay', 'new', 'new.jar')`,
    ...[`c_${id}`, id, `${id}-new`]
  );
}
const listed = (id) =>
  db.all('SELECT name FROM server_content WHERE server_id = ? ORDER BY name', id).map((r) => r.name);
const marked = (id) => fs.existsSync(dataPath('servers', id, MARKER));
const onDisk = (id) => fs.readdirSync(dataPath('servers', id, 'mods'));
const history = (id) => db.all("SELECT 1 FROM events WHERE server_id = ? AND type = 'mods-restored'", id).length;

for (const [when, moment] of [
  ['while the old folder is removed', REMOVING_THE_OLD_FOLDER],
  ['while the mods are read', READING_THE_MODS],
]) {
  test(`killed ${when}: the next start matches the list, once`, async () => {
    const id = `srv_${when.split(' ').pop()}`;
    await seed(id);
    await dieDuringRestore(id, moment);
    assert.deepEqual(onDisk(id), ['old.jar'], 'the restored files are in place');
    assert.deepEqual(listed(id), ['new'], 'the list is not matched yet');

    await startPanel(() => !marked(id));
    assert.deepEqual(listed(id), ['old']);
    assert.equal(history(id), 1);

    db.run('DELETE FROM server_content WHERE server_id = ?', id);
    ensureDataRoot();
    await require('../src/services/restoredContent').matchAfterRestart();
    assert.deepEqual(listed(id), [], 'a later start leaves the list alone');
  });
}

test('trouble with the list does not keep the panel from starting, and the next start tries again', async () => {
  const id = 'srv_trouble';
  await seed(id);
  await dieDuringRestore(id, READING_THE_MODS);
  const seen = dataPath('tmp-trouble');
  await startPanel(
    () => fs.existsSync(seen),
    `const readdir = fsp.readdir;
     fsp.readdir = async (dir, ...rest) => {
       if (!/${id}.mods$/.test(String(dir))) return readdir(dir, ...rest);
       fs.writeFileSync(${JSON.stringify(seen)}, '');
       throw Object.assign(new Error('not allowed'), { code: 'EACCES' });
     };`
  );
  assert.deepEqual(listed(id), ['new'], 'as it was');
  assert.ok(marked(id));
  await startPanel(() => !marked(id));
  assert.deepEqual(listed(id), ['old']);
});

test('an automatic mod update that was going back puts its entries back itself', async () => {
  const id = 'srv_ownwork';
  await seed(id);
  await dieDuringRestore(id, REMOVING_THE_OLD_FOLDER, { followFiles: false });
  require('../src/updates/runningUpdates').save(id, 'mods', 'undoing');
  ensureDataRoot();
  await require('../src/services/restoredContent').matchAfterRestart();
  assert.deepEqual(listed(id), ['new']);
  assert.ok(!marked(id), 'and no later start does it');
});
