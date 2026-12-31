'use strict';

// Defaults for every setting of the create wizard (#158): what an admin may
// set, what is refused, what the wizard shows afterwards, and who never gets
// them (servers made through the API, blueprints, servers that exist).

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = require('./helpers/app');
const db = require('../src/db');
const settings = require('../src/services/settings');
const catalog = require('../src/config/field-catalog');
const wizardDefaults = require('../src/services/wizardDefaults');
const ports = require('../src/services/ports');
const containers = require('../src/docker/containers');
const images = require('../src/docker/images');

const API = '/api/settings/wizard-defaults';
let cookie;
let operatorCookie;
let viewerCookie;

async function login(username, role) {
  await require('../src/services/auth').createUser(
    { username, password: `${username}-pass-123`, role },
    { actor: 'test' }
  );
  const r = await app.req('POST', '/login', { body: { username, password: `${username}-pass-123` } });
  return r.setCookie.map((c) => c.split(';')[0]).join('; ');
}

const save = (body, as = cookie) => app.req('POST', API, { cookie: as, body });
const wizard = async (as = cookie) => (await app.req('GET', '/servers/new', { cookie: as })).text;
/** The tag that holds a catalog control. */
const control = (html, key) =>
  new RegExp(`<(?:input|select|textarea)[^>]*data-catalog-key="${key}"[^>]*>`).exec(html)?.[0];

test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
  operatorCookie = await login('wdoperator', 'operator');
  viewerCookie = await login('wdviewer', 'viewer');
  db.run(
    `INSERT INTO api_cache (key, value_json, fetched_at) VALUES ('mojang-version-manifest', ?, datetime('now'))`,
    JSON.stringify({
      latest: { release: '1.21.4' },
      versions: [
        { id: '1.21.4', type: 'release', releaseTime: '2024-12-03T14:30:00+00:00' },
        { id: '1.20.1', type: 'release', releaseTime: '2023-06-12T13:00:00+00:00' },
      ],
    })
  );
  // Creating a server reaches for the image, a container and free ports.
  images.ensureImage = images.ensureRecentImage = async () => {};
  containers.createContainer = async () => 'container-id';
  ports.probe = async () => true;
});

test.beforeEach(() => settings.remove('wizard_defaults'));
test.after(async () => {
  // A new server gets a backup schedule, whose timer would keep this process alive.
  const scheduler = require('../src/services/scheduler');
  for (const s of scheduler.listSchedules()) scheduler.deleteSchedule(s.id, { actor: 'test' });
  await app.stop();
});

test('every setting the wizard shows has a row on the page, and nothing secret or panel-managed does', async () => {
  const html = (await app.req('GET', '/settings/new-servers', { cookie })).text;
  const shown = [...html.matchAll(/data-catalog-key="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(shown).size, shown.length, 'no setting twice');
  const inWizard = [...(await wizard()).matchAll(/data-catalog-key="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(inWizard.length > 80);
  for (const key of inWizard) assert.ok(shown.includes(key), `${key} is in the wizard but has no default`);
  for (const key of ['TYPE', 'VERSION', 'SEED', 'DIFFICULTY', 'MODE', 'PVP', 'MOTD', 'MAX_PLAYERS', 'TZ']) {
    assert.ok(shown.includes(key), key);
  }
  for (const f of catalog.fields) {
    if (f.hidden || f.type === 'password') assert.ok(!shown.includes(f.key), `${f.key} must not be offered`);
  }
});

test('only admins see the page, read the defaults, or change them', async () => {
  for (const c of [operatorCookie, viewerCookie]) {
    assert.equal((await app.req('GET', '/settings/new-servers', { cookie: c })).status, 403);
    assert.equal((await app.req('GET', API, { cookie: c })).status, 403);
    assert.equal((await save({ values: { PVP: 'false' } }, c)).status, 403);
  }
  assert.equal(settings.get('wizard_defaults'), null);
});

test('saved defaults fill in the wizard for everybody who can create, and null goes back', async () => {
  const r = await save({
    values: { PVP: 'false', DIFFICULTY: 'hard', MAX_PLAYERS: '25', TYPE: 'PAPER', MOTD: '&bHello "you"' },
  });
  assert.equal(r.status, 200, r.text);
  await save({
    values: { ALLOW_FLIGHT: 'true', TZ: 'Europe/Paris', AUTOPAUSE_TIMEOUT_EST: '900', OPS: 'Steve\r\nAlex' },
    extraEnv: 'CFG_COLOR=red',
  });
  for (const c of [cookie, operatorCookie]) {
    const html = await wizard(c);
    assert.match(html, /<option value="false" selected>Off/);
    assert.match(html, /<option value="hard" selected>Hard/);
    assert.match(html, /id="wz-maxplayers"[^>]*value="25"/);
    assert.match(html, /data-type="PAPER"[^>]*aria-pressed="true"/);
    assert.match(html, /data-type="VANILLA"[^>]*aria-pressed="false"/);
    assert.match(html, /id="wz-motd" value="&amp;bHello &quot;you&quot;"/);
    assert.match(control(html, 'ALLOW_FLIGHT'), /data-catalog-default=""[^>]*data-catalog-preset[^>]*checked/);
    assert.match(control(html, 'TZ'), /value="Europe\/Paris"/);
    assert.match(control(html, 'AUTOPAUSE_TIMEOUT_EST'), /data-catalog-default="3600"[^>]*value="900"/);
    assert.match(html, /data-catalog-key="OPS"[^>]*>Steve\nAlex<\/textarea>/);
    assert.match(html, /id="wz-extra-env"[^>]*>CFG_COLOR&#x3D;red<\/textarea>/);
  }
  const back = await save({ values: { PVP: null, DIFFICULTY: 'normal', TZ: '' } });
  assert.deepEqual(Object.keys(back.json.values).sort(), [
    'ALLOW_FLIGHT',
    'AUTOPAUSE_TIMEOUT_EST',
    'MAX_PLAYERS',
    'MOTD',
    'OPS',
    'TYPE',
  ]);
  const html = await wizard();
  assert.match(html, /<option value="true" selected>On/);
  assert.match(html, /<option value="normal" selected>Normal/);
  assert.doesNotMatch(control(html, 'TZ'), /data-catalog-preset/);

  assert.equal((await save({ reset: true })).status, 200);
  assert.equal(settings.get('wizard_defaults'), null);
});

test('a setting that is on one of the cards is not in the Advanced list a second time', async () => {
  const html = await wizard();
  for (const f of catalog.wizardCardFields()) assert.equal(control(html, f.key), undefined, f.key);
});

test('what a server type cannot use is marked, so the wizard leaves it out for the others', async () => {
  await save({ values: { HANGAR_PROJECTS: 'ViaVersion', MODS: 'https://example.com/a.jar', ALLOW_FLIGHT: 'true' } });
  const html = await wizard();
  const typesOf = (key) => /data-catalog-types="([^"]*)"/.exec(control(html, key))?.[1].split(',');
  assert.ok(typesOf('HANGAR_PROJECTS').includes('PAPER'));
  assert.ok(!typesOf('HANGAR_PROJECTS').includes('VANILLA'));
  assert.ok(typesOf('MODS').includes('FABRIC') && !typesOf('MODS').includes('PAPER'));
  assert.equal(typesOf('ALLOW_FLIGHT'), undefined);
  const known = new Set(catalog.getField('env', 'TYPE').options.map((o) => o.value));
  for (const f of catalog.fields) for (const t of f.types || []) assert.ok(known.has(t), `${f.key}: ${t}`);
});

test('values that could not work are refused with a reason, and nothing is saved', async () => {
  settings.setDefaults({ heapMb: 2048 });
  const cases = [
    [{ MAX_PLAYERS: '0' }, /Max players: the lowest value is 1/],
    [{ MAX_PLAYERS: '2.5' }, /whole number/],
    [{ MAX_PLAYERS: 'many' }, /whole number/],
    [{ DIFFICULTY: 'impossible' }, /pick one of the listed/],
    [{ TYPE: 'FABRIC' }, /pick one of the listed/], // the wizard has no tile for it
    [{ PVP: 'maybe' }, /on or off/],
    [{ TZ: 'Mars/Base' }, /no time zone called/],
    [{ AUTOPAUSE_STATUS_RETRY_INTERVAL: 'soon' }, /a time such as/],
    [{ SEED: 'a\nb' }, /single line/],
    [{ VERSION: '1.99.9' }, /no Minecraft version called/],
    [{ ENABLE_AUTOPAUSE: 'true', ENABLE_AUTOSTOP: 'true' }, /can't both be on/],
    [{ INIT_MEMORY: '4096' }, /can't be larger than the default memory for Minecraft/],
    [{ CURSEFORGE_FILES: 'jei' }, /need an API key/],
    [{ RCON_PASSWORD: 'x' }, /no setting called/],
    [{ CF_API_KEY: 'x' }, /no setting called/],
    [{ NOT_A_SETTING: 'x' }, /no setting called/],
  ];
  for (const [values, reason] of cases) {
    const r = await save({ values });
    assert.equal(r.status, 400, JSON.stringify(values));
    assert.match(r.json.error, reason);
  }
  assert.equal(settings.get('wizard_defaults'), null);
  assert.equal((await save({ values: { VERSION: '1.20.1' } })).status, 200);
  assert.match(await wizard(), /<option value="1\.20\.1" selected>/);
});

test('a conflict with a default saved earlier is refused too', async () => {
  await save({ values: { ENABLE_AUTOPAUSE: 'true' } });
  assert.equal((await save({ values: { ENABLE_AUTOSTOP: 'true' } })).status, 400);
  assert.equal((await save({ values: { ENABLE_AUTOSTOP: 'true', ENABLE_AUTOPAUSE: null } })).status, 200);
});

test('passwords and keys are not taken as defaults, in a field or in the extra variables', async () => {
  const refused = [
    { values: { JVM_DD_OPTS: 'db.password=hunter2' } },
    { values: { RESOURCE_PACK: 'https://me:hunter2@example.com/pack.zip' } },
    { extraEnv: 'DISCORD_TOKEN=abc' },
    { extraEnv: 'MY_SECRET=abc' },
    { extraEnv: 'PACK_URL=https://example.com/a.zip?api_key=abc' },
    { extraEnv: 'CHAT=https://discord.com/api/webhooks/123/abc' },
    { extraEnv: 'CHAT=https://hooks.slack.com/services/T0/B0/abc' },
    { extraEnv: 'NOTIFY_WEBHOOK=https://example.com/abc' },
    { values: { RESOURCE_PACK: 'https://b.s3.amazonaws.com/p.zip?X-Amz-Signature=abc&x=1' } },
    { values: { MODS: 'https://example.com/a.jar,https://store.blob.core.windows.net/b.jar?sv=1&sig=abc' } },
  ];
  for (const body of refused) {
    const r = await save(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.json.error, /password or a key/);
    assert.doesNotMatch(r.json.error, /hunter2|abc/);
  }
  assert.match((await save({ extraEnv: 'ALLOW_FLIGHT=true' })).json.error, /has its own field, "Allow Flight"/);
  assert.match((await save({ extraEnv: 'RCON_PASSWORD=x' })).json.error, /password or a key/);
  assert.match((await save({ extraEnv: 'SERVER_PORT=1' })).json.error, /sets SERVER_PORT itself/);
  assert.match((await save({ extraEnv: 'not a line' })).json.error, /not a KEY=value line/);
  for (const key of ['MODPACK_PLATFORM', 'MOD_PLATFORM', 'LOAD_ENV_FROM_FILE', 'SERVER_RUNNER']) {
    assert.match((await save({ extraEnv: `${key}=x` })).json.error, new RegExp(`sets ${key} itself`));
  }
  // Ordinary links are fine.
  const fine = { MOTD: 'Join https://discord.com/invite/abc', RESOURCE_PACK: 'https://example.com/p.zip?dl=1' };
  assert.equal((await save({ values: fine })).status, 200);
});

test('only Vanilla can follow the newest snapshot', async () => {
  assert.equal((await save({ values: { VERSION: 'SNAPSHOT' } })).status, 200);
  const r = await save({ values: { TYPE: 'PAPER' } });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /Only Vanilla servers can follow the newest snapshot/);
});

test('the default heap and the default starting heap always fit together', async () => {
  settings.setDefaults({ heapMb: 4096 });
  await save({ values: { INIT_MEMORY: '4096' } });
  const memory = (body) => app.req('POST', '/api/settings/defaults', { cookie, body });
  const r = await memory({ heapMb: 2048 });
  assert.equal(r.status, 400);
  assert.match(
    r.json.error,
    /memory at the start \(4096 MB\) can't be larger than the default memory for Minecraft \(2048 MB\)/
  );
  assert.equal(settings.getDefaults().heapMb, 4096);
  assert.equal((await memory({ heapMb: 6144, cpus: 2 })).status, 200);
  await save({ values: { INIT_MEMORY: '1024' } });
  assert.equal((await memory({ heapMb: 2048 })).status, 200);
});

test('the wizard leaves out a default that does not fit the server being made', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'lib', 'presetFits.js'), 'utf8');
  const { presetFits } = await import(`data:text/javascript,${encodeURIComponent(src)}`);
  const server = { types: ['PAPER'], heapMb: 2048 };
  assert.equal(presetFits({ key: 'INIT_MEMORY', value: '4096' }, server), false);
  assert.equal(presetFits({ key: 'INIT_MEMORY', value: '2048' }, server), true);
  assert.equal(presetFits({ key: 'VIEW_DISTANCE', value: '4096' }, server), true);
  assert.equal(presetFits({ key: 'MODS', value: 'x', types: 'FABRIC,FORGE' }, server), false);
  assert.equal(presetFits({ key: 'HANGAR_PROJECTS', value: 'x', types: 'PAPER' }, server), true);
});

test('a saved value that stopped being valid is ignored, not shown', () => {
  settings.set('wizard_defaults', {
    values: { DIFFICULTY: 'gone', LEFT_THE_CATALOG: 'x', PVP: 'false' },
    extraEnv: '?',
  });
  assert.deepEqual(wizardDefaults.get(), { values: { PVP: 'false' }, extraEnv: '' });
});

test('a server made through the API and one that exists never get them', async () => {
  const before = app.seedServer('srv_wd_old');
  await save({ values: { ALLOW_FLIGHT: 'true', PVP: 'false', DIFFICULTY: 'hard' }, extraEnv: 'CFG_A=1' });
  const r = await app.req('POST', '/api/servers', {
    cookie,
    body: { name: 'Bare', type: 'VANILLA', env: { MODE: 'creative' }, start: false },
  });
  assert.equal(r.status, 201, r.text);
  const envOf = (id) => JSON.parse(db.get('SELECT env_json FROM servers WHERE id = ?', id).env_json);
  assert.deepEqual(envOf(r.json.server.id), { MODE: 'creative' });
  assert.deepEqual(envOf(before), {});
});

test('a blueprint keeps its own values', async () => {
  const blueprints = require('../src/blueprints');
  await blueprints.seedStarters();
  const [starter] = blueprints.listBlueprints();
  const envAfterImport = async () => {
    const r = await app.req('POST', '/api/blueprints/import', {
      cookie,
      body: { blueprintId: starter.id, overrides: { name: 'From Blueprint' } },
    });
    assert.ok(r.json?.ok, r.text);
    const row = db.get('SELECT env_json, type FROM servers WHERE id = ?', r.json.server.id);
    return [row.type, JSON.parse(row.env_json)];
  };
  const plain = await envAfterImport();
  await save({ values: { ALLOW_FLIGHT: 'true', DIFFICULTY: 'peaceful', TYPE: 'PURPUR', TZ: 'Asia/Tokyo' } });
  assert.deepEqual(await envAfterImport(), plain);
});

test('the change is in the history, by name and without the values', async () => {
  await save({ values: { MOTD: 'Our private words', ALLOW_FLIGHT: 'true' } });
  const row = db.get("SELECT summary, details_json FROM events WHERE type = 'config-changed' ORDER BY id DESC LIMIT 1");
  assert.equal(row.summary, 'Defaults for new servers changed: Message in the Server List, Allow Flight.');
  assert.doesNotMatch(row.details_json, /private/);
});
