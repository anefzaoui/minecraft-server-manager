'use strict';

// A page shows what somebody may read, and offers only what they may do: nothing on it
// that the panel would refuse anyway.

const app = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const auth = require('../src/services/auth');
const db = require('../src/db');
const permissions = require('../src/services/permissions');
const { dataPath } = require('../src/storage/pathGuard');

const ID = 'srv_read';
const cookies = {};
let viewerId;

async function page(role, url) {
  const r = await app.req('GET', url, { cookie: cookies[role], headers: { Accept: 'text/html' } });
  return { status: r.status, html: r.text };
}
/** The opening tag of the fieldset around the first place the text stands. */
const fieldsetBefore = (html, text) => {
  const at = html.indexOf(text);
  assert.ok(at > 0, text);
  return html.slice(html.lastIndexOf('<fieldset', at)).split('>')[0];
};

test.before(async () => {
  await app.start();
  cookies.admin = await app.adminCookie();
  for (const role of ['operator', 'viewer']) {
    const user = await auth.createUser({ username: role, password: 'somepassword123', role }, { actor: 'test' });
    if (role === 'viewer') viewerId = user.id;
    const r = await app.req('POST', '/login', { body: { username: role, password: 'somepassword123' } });
    cookies[role] = r.setCookie.map((c) => c.split(';')[0]).join('; ');
  }
  app.seedServer(ID);
  fs.mkdirSync(dataPath('servers', ID), { recursive: true });
  fs.writeFileSync(
    dataPath('servers', ID, 'ops.json'),
    JSON.stringify([
      { uuid: '00000000-0000-4000-8000-000000000001', name: 'Alex', level: 3, bypassesPlayerLimit: false },
    ])
  );
});
test.after(() => app.stop());

test('Automations without any server: whoever can create one is told to, a viewer is not', async () => {
  const servers = db.all('SELECT id FROM servers');
  assert.equal(servers.length, 1);
  db.run('UPDATE servers SET deleted_at = 1 WHERE id = ?', ID);
  try {
    for (const role of ['admin', 'operator']) {
      const { html } = await page(role, '/schedules/automations');
      assert.match(html, /create a server first/, role);
      assert.doesNotMatch(html, /You need the Console permission/, role);
    }
    const { html } = await page('viewer', '/schedules/automations');
    assert.doesNotMatch(html, /create a server first/);
  } finally {
    db.run('UPDATE servers SET deleted_at = NULL WHERE id = ?', ID);
  }
});

test('Players: a viewer sees the roles, and no button that changes them', async () => {
  const { html } = await page('viewer', `/servers/${ID}/players`);
  assert.match(html, /Op L3/);
  assert.match(html, /needs the Players permission/);
  assert.match(html, /id="players-wl-enforce"[^>]* disabled/);
  for (const gone of [
    'data-role-toggle',
    'id="players-add"',
    'id="banip-add"',
    'data-act="teleport"',
    'data-act="op-level"',
  ]) {
    assert.ok(!html.includes(gone), gone);
  }
  const own = await page('viewer', `/servers/${ID}/players/Alex`);
  assert.match(own.html, /Op L3/);
  for (const gone of ['data-role-toggle', 'data-notes-add', 'id="inv-give"', 'id="inv-clear"']) {
    assert.ok(!own.html.includes(gone), gone);
  }
});

test('Settings and World Controls: a viewer reads them, switched off, with the reason', async () => {
  const { html } = await page('viewer', `/servers/${ID}/settings`);
  assert.match(html, /needs the Settings permission/);
  for (const field of ['id="st-name"', 'id="st-heap"']) assert.match(fieldsetBefore(html, field), / disabled/);
  for (const gone of [
    'id="st-save"',
    'id="st-export-bp"',
    'id="st-clone"',
    'data-server-action="delete"',
    'id="st-advanced"',
  ]) {
    assert.ok(!html.includes(gone), gone);
  }
  assert.match(html, /needs the Console permission/);
  assert.match(html, /<fieldset class="min-w-0" disabled data-reading>/);
});

test('an operator and an admin keep every control', async () => {
  for (const role of ['operator', 'admin']) {
    const settings = (await page(role, `/servers/${ID}/settings`)).html;
    assert.doesNotMatch(fieldsetBefore(settings, 'id="st-name"'), / disabled/);
    for (const there of [
      'id="st-save"',
      'id="st-export-bp"',
      'id="st-clone"',
      'data-server-action="delete"',
      'id="st-advanced"',
    ]) {
      assert.ok(settings.includes(there), `${role} ${there}`);
    }
    assert.doesNotMatch(settings, /data-reading|needs the \w+ permission/);
    const players = (await page(role, `/servers/${ID}/players`)).html;
    for (const there of ['data-role-toggle="op"', 'id="players-add"', 'id="banip-add"', 'data-act="op-level"']) {
      assert.ok(players.includes(there), `${role} ${there}`);
    }
    assert.ok((await page(role, '/')).html.includes('href="/servers/new"'));
    assert.equal((await page(role, '/servers/new')).status, 200);
  }
});

test('creating a server is not offered to a viewer, and the wizard says who can', async () => {
  for (const url of ['/', '/servers', '/modpacks', '/blueprints', `/servers/${ID}`]) {
    const { status, html } = await page('viewer', url);
    assert.equal(status, 200, url);
    assert.ok(!html.includes('href="/servers/new"') && !html.includes('data-bp-create'), url);
  }
  const wizard = await page('viewer', '/servers/new');
  assert.equal(wizard.status, 403);
  assert.match(wizard.html, /An operator or an admin can create a server\./);
});

test('what a viewer was given on one server is there to use', async () => {
  permissions.setGrant(viewerId, ID, ['view', 'players', 'settings', 'console'], { actor: 'admin' });
  const players = (await page('viewer', `/servers/${ID}/players`)).html;
  assert.ok(players.includes('data-role-toggle="op"') && !players.includes('data-reading'));
  const settings = (await page('viewer', `/servers/${ID}/settings`)).html;
  assert.ok(settings.includes('id="st-save"') && !settings.includes('id="st-export-bp"'));
});

test('a table has no column for buttons somebody does not have', async () => {
  const other = 'srv_read_two';
  app.seedServer(other);
  fs.mkdirSync(dataPath('servers', other, 'world'), { recursive: true });
  fs.writeFileSync(dataPath('servers', other, 'world', 'level.dat'), 'x');
  // Not through the API: a schedule that is switched on would keep this process running.
  db.run(
    "INSERT INTO schedules (id, server_id, task_type, cron, payload_json, enabled) VALUES ('sch_read', ?, 'backup', '0 4 * * *', '{}', 1)",
    other
  );
  const urls = ['/schedules', `/servers/${other}/worlds`];
  for (const url of urls) {
    assert.match((await page('admin', url)).html, /data-col="actions"/, url);
    assert.doesNotMatch((await page('viewer', url)).html, /data-col="actions"/, url);
  }
});

test('Modpacks and Worlds tell a viewer only what a viewer can do', async () => {
  db.run(
    `INSERT INTO server_packs (server_id, platform, project_ref, project_name, pinned_version_id, pinned_version_name)
     VALUES (?, 'modrinth', 'abc', 'Some Pack', 'v1', '1.0')`,
    ID
  );
  const buttons = /data-pack-versions|data-pack-check|data-pack-upgrade/;
  const packs = (await page('viewer', '/modpacks')).html;
  assert.match(packs, /Some Pack/);
  assert.doesNotMatch(packs, buttons);
  assert.match((await page('operator', '/modpacks')).html, buttons);

  assert.match((await page('operator', '/worlds')).html, /You can upload one, save one from a server, install one/);
  const worlds = (await page('viewer', '/worlds')).html;
  assert.match(worlds, /You can download any of them\./);
  assert.doesNotMatch(worlds, /Upload a world|buttons above/);
});

test('a page a role cannot open says who can help, still with a 403', async () => {
  const { status, html } = await page('viewer', '/settings/permissions');
  assert.equal(status, 403);
  assert.match(html, /This Page Is for Admins/);
  assert.match(html, /Your role is Viewer\. Ask an admin/);
  assert.match(html, /Back to the Dashboard/);
});
