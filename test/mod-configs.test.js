'use strict';

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const app = require('./helpers/app');
const config = require('../src/config');
const db = require('../src/db');
const mods = require('../src/services/mods');
const modConfigs = require('../src/services/modConfigs');
const packs = require('../src/services/packs');
const servers = require('../src/services/servers');
const { jarBuffer } = require('./helpers/zipfix');

const SID = 'srv_mod_configs';
const configFile = 'config/example-mod.toml';
const lithiumConfig = 'config/lithium.properties';
let adminCookie;
let absoluteFile;
let fixtureListContent;
const originalListContent = mods.listContent;

test.before(async () => {
  await app.start();
  adminCookie = await app.adminCookie();
  app.seedServer(SID);
  db.run("UPDATE servers SET type = 'FABRIC' WHERE id = ?", SID);
  absoluteFile = path.join(config.dataDir, 'servers', SID, configFile);
  fs.mkdirSync(path.dirname(absoluteFile), { recursive: true });
  fs.writeFileSync(absoluteFile, '[general]\nenabled = true\n');
  const jarPath = path.join(config.dataDir, 'servers', SID, 'mods', 'example-mod.jar');
  fs.mkdirSync(path.dirname(jarPath), { recursive: true });
  fs.writeFileSync(
    jarPath,
    await jarBuffer({ 'fabric.mod.json': JSON.stringify({ id: 'example_mod', name: 'Example Mod', version: '1.0' }) })
  );
  const lithiumJar = path.join(config.dataDir, 'servers', SID, 'mods', 'lithium.jar');
  fs.writeFileSync(
    lithiumJar,
    await jarBuffer({
      'fabric.mod.json': JSON.stringify({ id: 'lithium', name: 'Lithium', version: '0.15.4' }),
      'lithium-fabric-mixin-config.md':
        '# Lithium options\n### `mixin.ai.pathing`\n(default: false)\nImproves path-finding node checks and chunk access.\n\nRequirements:\n- `mixin.util.chunk_access=true`\n\n### `mixin.ai.poi`\n(default: true)\nImplements a faster POI search.\n',
    })
  );
  fs.writeFileSync(path.join(config.dataDir, 'servers', SID, lithiumConfig), 'mixin.ai.pathing=false\n');
  fixtureListContent = async () => [
    { kind: 'mod', file: 'example-mod.jar', name: 'Example Mod', enabled: true, version: '1.0' },
    { kind: 'mod', file: 'lithium.jar', name: 'Lithium', enabled: true, version: '0.15.4' },
  ];
  mods.listContent = fixtureListContent;
});

test.after(async () => {
  mods.listContent = originalListContent;
  await app.stop();
});

test('Configs groups confidently matched files by detected mod and separates unmatched files', async () => {
  const unmatchedPath = path.join(config.dataDir, 'servers', SID, 'config', 'common.toml');
  fs.writeFileSync(unmatchedPath, 'enabled = false\n');

  const listing = await modConfigs.list(SID);
  assert.equal(listing.groups.length, 2);
  const example = listing.groups.find((group) => group.name === 'Example Mod');
  assert.deepEqual(
    example.files.map((file) => file.path),
    [configFile]
  );
  const lithium = listing.groups.find((group) => group.name === 'Lithium');
  assert.deepEqual(
    lithium.files.map((file) => file.path),
    [lithiumConfig]
  );
  assert.match(lithium.descriptions['mixin.ai.pathing'], /path-finding node checks/);
  assert.deepEqual(
    listing.unassigned.map((file) => file.path),
    ['config/common.toml']
  );
});

test('unchanged mod jars are not read again during later Configs listings', async () => {
  await modConfigs.list(SID);
  const originalReadFile = fsp.readFile;
  let jarReads = 0;
  fsp.readFile = async (...args) => {
    if (String(args[0]).endsWith('.jar')) jarReads += 1;
    return originalReadFile(...args);
  };
  try {
    await modConfigs.list(SID);
    assert.equal(jarReads, 0);
  } finally {
    fsp.readFile = originalReadFile;
  }
});

test('a plugin server shows the files right in the folders of its plugins, under each plugin', async () => {
  const id = 'srv_plugin_configs';
  app.seedServer(id);
  db.run("UPDATE servers SET type = 'PAPER' WHERE id = ?", id);
  const write = (rel, text) => {
    const abs = path.join(config.dataDir, 'servers', id, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  };
  write('plugins/Homes/config.yml', 'max: 3\n');
  write('plugins/Homes/homes-extra.yml', 'on: true\n');
  write('plugins/Homes/userdata/steve.yml', 'home: 1\n');
  write('plugins/Metrics/config.yml', 'enabled: true\n');
  write('config/paper-global.yml', 'a: 1\n');
  write('mods/left-over.toml', 'a = 1\n');
  mods.listContent = async () => [
    { kind: 'plugin', file: 'Homes-2.1.jar', name: 'Homes', enabled: true, version: '2.1' },
    { kind: 'plugin', file: 'HomesExtra.jar', name: 'Homes Extra', enabled: true, version: '1.0' },
  ];
  try {
    const listing = await modConfigs.list(id);
    assert.deepEqual(
      listing.groups.map((g) => [g.name, g.files.map((f) => f.path)]),
      [
        ['Homes', ['plugins/Homes/config.yml', 'plugins/Homes/homes-extra.yml']],
        ['Homes Extra', []],
      ]
    );
    assert.deepEqual(
      listing.unassigned.map((f) => f.path),
      ['config/paper-global.yml', 'plugins/Metrics/config.yml']
    );
    assert.equal((await modConfigs.read(id, 'plugins/Homes/config.yml')).content, 'max: 3\n');
    await assert.rejects(modConfigs.read(id, 'plugins/Homes/userdata/steve.yml'), /not found/);

    const page = await app.req('GET', `/servers/${id}/configs`, {
      cookie: adminCookie,
      headers: { Accept: 'text/html' },
    });
    assert.match(page.text, /Plugin Configs/);
    assert.match(page.text, /Plugins Without a Config File/);
    assert.doesNotMatch(page.text, /Mod Configs|No Mods/);
  } finally {
    mods.listContent = fixtureListContent;
  }
});

test('the Configs tab shows mod groups and unassigned configs without a file explorer', async () => {
  const page = await app.req('GET', `/servers/${SID}/configs`, {
    cookie: adminCookie,
    headers: { Accept: 'text/html' },
  });
  assert.equal(page.status, 200);
  assert.match(page.text, /Mod Configs/);
  assert.match(page.text, /Example Mod/);
  assert.match(page.text, /Other Config Files/);
  assert.match(page.text, /data-open-mod-config/);
  assert.match(page.text, /\/js\/pages\/configs\.js/);
  assert.doesNotMatch(page.text, /assetVersion/);
  assert.doesNotMatch(page.text, /Open File Manager|data-files-server/);

  const modsPage = await app.req('GET', `/servers/${SID}/mods`, {
    cookie: adminCookie,
    headers: { Accept: 'text/html' },
  });
  assert.equal(modsPage.status, 200);
  assert.match(modsPage.text, new RegExp(`/servers/${SID}/configs`));
});

test('config API reads and writes only discovered text configs', async () => {
  await modConfigs.list(SID);
  mods.listContent = async () => {
    throw new Error('read and write must not rescan mod jars');
  };
  try {
    const read = await app.req('GET', `/api/servers/${SID}/configs/file?path=${encodeURIComponent(configFile)}`, {
      cookie: adminCookie,
    });
    assert.equal(read.status, 200);
    assert.match(read.json.content, /enabled = true/);

    const described = await app.req(
      'GET',
      `/api/servers/${SID}/configs/file?path=${encodeURIComponent(lithiumConfig)}`,
      {
        cookie: adminCookie,
      }
    );
    assert.equal(described.status, 200);
    assert.match(described.json.descriptions['mixin.ai.pathing'], /path-finding node checks/);

    const write = await app.req('PUT', `/api/servers/${SID}/configs/file`, {
      cookie: adminCookie,
      body: { path: configFile, content: '[general]\nenabled = false\n' },
    });
    assert.equal(write.status, 200);
    assert.equal(fs.readFileSync(absoluteFile, 'utf8'), '[general]\nenabled = false\n');

    const largerContent = `# Large config preview\n${'x'.repeat(300_000)}\n`;
    const largerWrite = await app.req('PUT', `/api/servers/${SID}/configs/file`, {
      cookie: adminCookie,
      body: { path: configFile, content: largerContent },
    });
    assert.equal(largerWrite.status, 200);
    assert.equal(fs.readFileSync(absoluteFile, 'utf8'), largerContent);

    const rejected = await app.req('PUT', `/api/servers/${SID}/configs/file`, {
      cookie: adminCookie,
      body: { path: 'server.properties', content: 'motd=wrong scope' },
    });
    assert.equal(rejected.status, 404);
  } finally {
    mods.listContent = fixtureListContent;
  }
});

test('a save writes only what changed since the file was opened', async () => {
  await modConfigs.list(SID);
  const url = `/api/servers/${SID}/configs/file`;
  const open = async () =>
    (await app.req('GET', `${url}?path=${encodeURIComponent(configFile)}`, { cookie: adminCookie })).json;
  const save = (content, version) =>
    app.req('PUT', url, { cookie: adminCookie, body: { path: configFile, content, version } });
  const written = () => db.get("SELECT COUNT(*) AS n FROM events WHERE type = 'file-written'").n;

  const text = '\ufeff# top\r\nseed = 1234567890123456789\r\n\r\nlast = 1.50';
  fs.writeFileSync(absoluteFile, text);
  const { content, version, readOnly } = await open();
  assert.equal(content, text);
  assert.equal(readOnly, false);

  const before = [written(), fs.statSync(absoluteFile).ino, fs.statSync(absoluteFile).mtimeMs];
  const same = await save(content, version);
  assert.equal(same.json.unchanged, true);
  assert.deepEqual([written(), fs.statSync(absoluteFile).ino, fs.statSync(absoluteFile).mtimeMs], before);

  const changed = content.replace('1.50', '2.50');
  assert.equal((await save(changed, version)).status, 200);
  assert.deepEqual(fs.readFileSync(absoluteFile), Buffer.from(changed, 'utf8'));

  const stale = await save(content, version);
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, 'FILE_CHANGED');
  assert.equal(fs.readFileSync(absoluteFile, 'utf8'), changed);
  assert.equal((await save(content, (await open()).version)).status, 200, 'after reading the file again');
});

test('the size of a config counts in bytes, for opening and for saving', async () => {
  await modConfigs.list(SID);
  const url = `/api/servers/${SID}/configs/file`;
  const save = (content) => app.req('PUT', url, { cookie: adminCookie, body: { path: configFile, content } });
  const small = 'enabled = true\n';
  fs.writeFileSync(absoluteFile, small);

  const tooLarge = await save(`a = "${'é'.repeat(1_200_000)}"\n`);
  assert.equal(tooLarge.status, 413);
  assert.match(tooLarge.json.error, /larger than 2 MB/);
  assert.equal(fs.readFileSync(absoluteFile, 'utf8'), small);

  // The largest one that opens can also be saved, though every line break is two characters on the way.
  const largest = '\n'.repeat(2 * 1024 * 1024);
  assert.equal((await save(largest)).status, 200);
  const opened = await modConfigs.read(SID, configFile);
  assert.equal(opened.content, largest);
  assert.equal(opened.maxBytes, largest.length);
  fs.writeFileSync(absoluteFile, small);
});

test('a config that is not UTF-8 is shown, not saved', async () => {
  await modConfigs.list(SID);
  const bytes = Buffer.from('name = "\xe9"\n', 'latin1');
  fs.writeFileSync(absoluteFile, bytes);
  assert.equal((await modConfigs.read(SID, configFile)).readOnly, true);
  await assert.rejects(modConfigs.write(SID, configFile, 'name = "e"\n'), /not saved as UTF-8/);
  assert.deepEqual(fs.readFileSync(absoluteFile), bytes);
  fs.writeFileSync(absoluteFile, 'enabled = true\n');
});

test('saving a config on a Modrinth pack excludes overrides and stale-file cleanup', async () => {
  db.run(
    'UPDATE servers SET type = ?, env_json = ? WHERE id = ?',
    'MODRINTH',
    JSON.stringify({ MODRINTH_MODPACK: 'example-pack', MODRINTH_VERSION: 'v1' }),
    SID
  );
  await modConfigs.list(SID);
  const manifestPath = path.join(config.dataDir, 'servers', SID, '.modrinth-modpack-manifest.json');
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      projectSlug: 'example-pack',
      files: [configFile, 'mods/example.jar'],
    })
  );

  const first = await modConfigs.write(SID, configFile, '[general]\nenabled = false\n', { actor: 'admin' });
  assert.equal(first.protectedFromPackOverrides, true);
  assert.equal(first.rebuildNeeded, true);
  assert.equal(fs.readFileSync(absoluteFile, 'utf8'), '[general]\nenabled = false\n');

  const server = servers.getServer(SID);
  assert.deepEqual(server.env.MODRINTH_OVERRIDES_EXCLUSIONS.split('\n'), [configFile]);
  assert.equal(server.pending_recreate, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).files, ['mods/example.jar']);

  await modConfigs.write(SID, configFile, '[general]\nenabled = true\n', { actor: 'admin' });
  assert.deepEqual(servers.getServer(SID).env.MODRINTH_OVERRIDES_EXCLUSIONS.split('\n'), [configFile]);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).files, ['mods/example.jar']);

  await packs.applyPack(
    SID,
    {
      platform: 'modrinth',
      projectRef: 'example-pack',
      projectName: 'Example Pack',
      versionId: 'v2',
      versionName: 'v2',
      mcVersion: '1.21.1',
      loaders: ['fabric'],
    },
    { actor: 'admin', force: true }
  );
  assert.equal(servers.getServer(SID).env.MODRINTH_VERSION, 'v2');
  assert.equal(servers.getServer(SID).env.MODRINTH_OVERRIDES_EXCLUSIONS, configFile);
  assert.ok(fs.existsSync(absoluteFile), 'the edited config remains on disk for the new pack version');
  assert.deepEqual(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).files, ['mods/example.jar']);
});

test('a symlinked config root is refused', async () => {
  const serverRoot = path.join(config.dataDir, 'servers', SID);
  const configRoot = path.join(serverRoot, 'config');
  const savedRoot = path.join(serverRoot, 'config-test-backup');
  const externalRoot = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mod-config-link-'));
  fs.renameSync(configRoot, savedRoot);
  try {
    fs.symlinkSync(externalRoot, configRoot, 'junction');
    await assert.rejects(modConfigs.list(SID), /Path escapes the panel data directory/);
  } finally {
    fs.rmSync(configRoot, { recursive: true, force: true });
    fs.renameSync(savedRoot, configRoot);
    fs.rmSync(externalRoot, { recursive: true, force: true });
  }
});

test('a symlink inside config is skipped without hiding the other configs', async () => {
  const configRoot = path.join(config.dataDir, 'servers', SID, 'config');
  const linkedRoot = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mod-config-entry-link-'));
  const linkedPath = path.join(configRoot, 'external');
  fs.writeFileSync(path.join(linkedRoot, 'outside.toml'), 'enabled = true\n');
  try {
    fs.symlinkSync(linkedRoot, linkedPath, 'junction');
    const listing = await modConfigs.list(SID);
    const matchedPaths = listing.groups.flatMap((group) => group.files.map((file) => file.path));
    assert.ok(matchedPaths.includes(configFile), `Expected ${configFile} to remain listed after skipping the symlink.`);
    assert.ok(!matchedPaths.some((file) => file.startsWith('config/external/')));
    assert.ok(!listing.unassigned.some((file) => file.path === 'config/external/outside.toml'));
  } finally {
    fs.rmSync(linkedPath, { recursive: true, force: true });
    fs.rmSync(linkedRoot, { recursive: true, force: true });
  }
});

test('a scan past the config file limit keeps server configs and reports how many were left out', async () => {
  const serverRoot = path.join(config.dataDir, 'servers', SID);
  const bulkDir = path.join(serverRoot, 'config', 'zz-bulk');
  const serverConfig = 'world/serverconfig/example-mod-server.toml';
  fs.mkdirSync(bulkDir, { recursive: true });
  fs.mkdirSync(path.join(serverRoot, 'world', 'serverconfig'), { recursive: true });
  fs.writeFileSync(path.join(serverRoot, serverConfig), 'enabled = true\n');
  for (let i = 0; i < 1501; i += 1) fs.writeFileSync(path.join(bulkDir, `file-${i}.toml`), 'x = 1\n');
  const paths = (listing) => [
    ...listing.groups.flatMap((group) => group.files.map((file) => file.path)),
    ...listing.unassigned.map((file) => file.path),
  ];
  try {
    const capped = await modConfigs.list(SID);
    const total = paths(await modConfigs.list(SID, { limit: 5000 })).length;
    assert.equal(total, 1501 + 4);
    assert.equal(capped.truncated, true);
    assert.equal(capped.total, total);
    assert.equal(capped.limit, 1500);
    assert.equal(paths(capped).length, 1500);
    assert.ok(paths(capped).includes(serverConfig), 'Expected the per-world server config to survive the cap.');

    const page = await app.req('GET', `/servers/${SID}/configs`, {
      cookie: adminCookie,
      headers: { Accept: 'text/html' },
    });
    assert.match(page.text, new RegExp(`Showing the first 1500 of ${total} config files\\.`));

    const full = await modConfigs.list(SID, { limit: 5000 });
    assert.equal(full.truncated, false);
    assert.equal(full.total, total);
    assert.ok(paths(full).includes('config/zz-bulk/file-1500.toml'));
  } finally {
    fs.rmSync(bulkDir, { recursive: true, force: true });
    fs.rmSync(path.join(serverRoot, 'world'), { recursive: true, force: true });
  }
});
