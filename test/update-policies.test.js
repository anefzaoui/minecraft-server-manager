'use strict';

// The two update policies of a server (#160) from the outside: the settings API
// and page, blueprints, the pin that keeps one mod out, and who may do what.

require('./helpers/env');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = require('./helpers/app');
const db = require('../src/db');
const auth = require('../src/services/auth');
const servers = require('../src/services/servers');
const { dataPath } = require('../src/storage/pathGuard');

const A = 'srv_policy_a';
const cookies = {};
const get = (url, cookie = cookies.admin) => app.req('GET', url, { cookie, headers: { Accept: 'text/html' } });
const patch = (body) => app.req('PATCH', `/api/servers/${A}`, { cookie: cookies.admin, body });
const policies = () => {
  const { update_policy, mod_update_policy } = servers.getServer(A);
  return [update_policy, mod_update_policy];
};
/** Which option of a radio group is checked on a page. */
const checked = (html, name) => new RegExp(`name="${name}"[^>]*value="(\\w+)"[^>]*checked`).exec(html)?.[1];

before(async () => {
  await app.start();
  cookies.admin = await app.adminCookie();
  for (const role of ['viewer', 'operator']) {
    await auth.createUser({ username: `pol_${role}`, password: 'policypass123', role }, { actor: 'test' });
    const r = await app.req('POST', '/login', { body: { username: `pol_${role}`, password: 'policypass123' } });
    cookies[role] = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  }
  app.seedServer(A);
  db.run("UPDATE servers SET mc_version = '1.21.8', update_policy = 'notify' WHERE id = ?", A);
  const dir = dataPath('servers', A, 'plugins');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'luck.jar'), 'jar');
  db.run(
    `INSERT INTO library_files (id, category, name, filename, rel_path, sha256, size_bytes, platform, project_id, version, meta_checked_at)
     VALUES ('lib_l', 'plugin', 'LuckPerms', 'luck.jar', 'library/plugins/l', 'sha-l', 3, 'modrinth', 'lp', '5.4', datetime('now'))`
  );
  db.run(
    `INSERT INTO server_content (id, server_id, library_id, kind, managed_by, name, filename, version)
     VALUES ('c_l', ?, 'lib_l', 'plugin', 'overlay', 'LuckPerms', 'luck.jar', '5.4')`,
    A
  );
  db.run(
    "INSERT INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name) VALUES ('content', 'c_l', '5.4', 'x', '5.5')"
  );
});
after(() => app.stop());

test('a client that only knows the old policy changes what it always changed', async () => {
  assert.equal((await patch({ updatePolicy: 'manual' })).status, 200);
  assert.deepEqual(policies(), ['manual', null]);
  assert.equal(checked((await get(`/servers/${A}/settings`)).text, 'up-mods'), 'manual');
  await patch({ updatePolicy: 'auto' });
  const page = (await get(`/servers/${A}/settings`)).text;
  assert.equal(checked(page, 'up'), 'auto');
  assert.equal(checked(page, 'up-mods'), 'notify', 'auto never meant mods, and still does not');
});

test('the mod policy is its own setting, with its own line in the history', async () => {
  await patch({ updatePolicy: 'notify', modUpdatePolicy: 'auto' });
  assert.deepEqual(policies(), ['notify', 'auto']);
  await patch({ updatePolicy: 'manual' });
  assert.deepEqual(policies(), ['manual', 'auto'], 'chosen once, it no longer follows');
  assert.equal((await patch({ modUpdatePolicy: 'sometimes' })).status, 400);
  const page = (await get(`/servers/${A}/settings`)).text;
  assert.doesNotMatch(page, /name="up"[^>]*value="auto"/, 'without a modpack there is nothing to update by itself');
  assert.doesNotMatch(page, /id="up-mods-latest"/);
  const updates = (await get('/updates')).text;
  assert.match(updates, /Test Server<\/a> \(modpack and server software\)/);
  assert.match(updates, /LuckPerms/, 'and its plugin updates are listed');
});

test('a server that follows the newest Minecraft is told why its mods cannot update by themselves', async () => {
  db.run("UPDATE servers SET mc_version = 'LATEST' WHERE id = ?", A);
  assert.match((await get(`/servers/${A}/settings`)).text, /id="up-mods-latest"/);
  assert.match((await get(`/servers/${A}/mods`)).text, /always moves to the newest Minecraft version/);
  db.run("UPDATE servers SET mc_version = '1.21.8' WHERE id = ?", A);
});

test('a blueprint carries the mod policy when one was chosen', async () => {
  const blueprints = require('../src/blueprints');
  const exported = await blueprints.exportBlueprint(A, { includeConfig: false }, { actor: 'test' });
  assert.equal(JSON.parse(exported.manifest_json).resources.modUpdatePolicy, 'auto');
  db.run('UPDATE servers SET mod_update_policy = NULL WHERE id = ?', A);
  const old = await blueprints.exportBlueprint(A, { includeConfig: false }, { actor: 'test' });
  assert.equal('modUpdatePolicy' in JSON.parse(old.manifest_json).resources, false);
  db.run("UPDATE servers SET mod_update_policy = 'auto' WHERE id = ?", A);
});

test('pinning a mod: operators and admins may, a viewer may not, and the Mods tab shows it', async () => {
  const pin = (cookie, pinned) =>
    app.req('POST', `/api/servers/${A}/mods/pin`, { cookie, body: { file: 'luck.jar', pinned } });
  const row = () => db.get("SELECT update_pinned FROM server_content WHERE id = 'c_l'").update_pinned;
  assert.equal((await pin(cookies.viewer, true)).status, 403);
  assert.equal(row(), 0);
  assert.match((await get(`/servers/${A}/mods`)).text, /data-mod-pin="true"/);
  assert.equal((await pin(cookies.operator, true)).status, 200);
  assert.equal(row(), 1);
  assert.match((await get(`/servers/${A}/mods`)).text, /data-mod-pin="false"/);
  assert.equal((await pin(cookies.admin, false)).status, 200);
  assert.equal(row(), 0);
  assert.equal(
    (await app.req('POST', `/api/servers/${A}/mods/pin`, { cookie: cookies.admin, body: { pinned: true } })).status,
    400
  );
});

test('the Mods tab says when automatic updates wait for a person, until one has started the server', async () => {
  const { save, NEEDS_PERSON } = require('../src/updates/runningUpdates');
  const { recordEvent } = require('../src/events');
  db.run("UPDATE servers SET mod_update_policy = 'auto' WHERE id = ?", A);
  const onHold = async () => /Automatic mod updates are on hold/.test((await get(`/servers/${A}/mods`)).text);
  assert.equal(await onHold(), false);
  save(A, 'mods', NEEDS_PERSON);
  assert.equal(await onHold(), true);
  recordEvent({ serverId: A, actor: 'steve', type: 'started', summary: 'Server start requested.' });
  assert.equal(await onHold(), false);
  db.run('DELETE FROM running_updates');
});

test('the Mods tab says why a newer build did not go in by itself', async () => {
  const note = async (state, detail = null) => {
    db.run(
      "UPDATE server_content SET auto_state = ?, auto_version = '5.5', auto_detail = ? WHERE id = 'c_l'",
      state,
      detail
    );
    return /data-auto-note>([^<]*)</.exec((await get(`/servers/${A}/mods`)).text)?.[1];
  };
  assert.match(await note('put-back'), /^5\.5 was put back/);
  assert.match(await note('needs-mod', 'Vault'), /it needs Vault, which isn/);
  assert.match(await note('unknown-minecraft'), /which Minecraft version/);
  assert.match(await note('installed-gone'), /no longer has the build you run/);
  assert.match(await note('put-back-unfinished'), /could not be finished/);
  db.run("UPDATE server_content SET kind = 'datapack' WHERE id = 'c_l'");
  assert.match(await note(null), /^5\.5 waits for you: the server also starts with a broken datapack/);
  db.run("UPDATE server_content SET kind = 'plugin' WHERE id = 'c_l'");
  db.run("UPDATE servers SET mod_update_policy = 'notify' WHERE id = ?", A);
  assert.equal(await note('needs-mod', 'Vault'), undefined, 'nothing waits when nothing goes by itself');
  assert.match(await note('put-back'), /^5\.5 was put back/, 'worth knowing before pressing Update');
});
