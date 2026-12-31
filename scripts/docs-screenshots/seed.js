'use strict';

// Fills a throwaway data folder with the sample world of the documentation
// pictures (sample.js). Whatever the panel's own services can store goes
// through them; the past (events, sessions, backups) is written as rows.
//
// Real mods and plugins are looked up on Modrinth, so their names, versions,
// sizes and icons are the real ones. Nothing is installed: the files in the
// data folder are placeholders, and sizes.json says how large each would be.
//
// Started by scripts/docs-screenshots.mjs. Refuses a folder that has a panel in it.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const nbt = require('prismarine-nbt');
const zlib = require('node:zlib');
const {
  DAY,
  HOUR,
  MINUTE,
  GB,
  makeRandom,
  idOf,
  containerId,
  PUBLIC_HOST,
  USERS,
  SERVERS,
  PLAYERS,
  CONFIG_FILES,
  consoleLines,
} = require('./sample');

const dataDir = path.resolve(String(process.env.DATA_DIR || ''));
if (!process.env.DATA_DIR || !process.env.DOCS_SIZES || !process.env.DOCS_PASSWORD) {
  throw new Error('Start this through scripts/docs-screenshots.mjs.');
}
if (fs.existsSync(path.join(dataDir, 'panel.db')) || fs.existsSync(path.join(dataDir, 'servers'))) {
  throw new Error(`${dataDir} already has a panel in it. The sample data only goes into an empty folder.`);
}

require('../../src/storage/dataRoot').ensureDataRoot();
require('../../src/db/migrate').migrate();
const db = require('../../src/db');
const secrets = require('../../src/services/secrets');
const auth = require('../../src/services/auth');
const permissions = require('../../src/services/permissions');
const settings = require('../../src/services/settings');
const scheduler = require('../../src/services/scheduler');
const players = require('../../src/services/players');
const playerNotes = require('../../src/services/playerNotes');
const chatCommands = require('../../src/services/chatCommands');
const automations = require('../../src/automations');
const { AVATAR_PRESETS } = require('../../src/config/avatars');

const NOW = Date.now();
const random = makeRandom(20_26);
const S = SERVERS;
const everyServer = Object.values(S);
const actor = 'alex';
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');

// ---------------------------------------------------------------------------
// Files

/** @type {Record<string, number>} what a placeholder is meant to weigh */
const sizes = {};
function put(rel, content = '', size = 0) {
  const abs = path.join(dataDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  if (size) sizes[path.normalize(rel)] = Math.round(size);
}
const age = (rel, ms) => fs.utimesSync(path.join(dataDir, rel), new Date(ms), new Date(ms));

/** What the server's image writes down about the loader it installed. */
const LOADER_BUILDS = {
  fabric: { origin: { loader: '0.17.2' } },
  neoforge: { forgeVersion: '21.1.215' },
};

/** Files of a server that has been around for a while, not all from the minute this ran. */
function ageServerFiles() {
  for (const { id } of everyServer) {
    const base = path.join(dataDir, 'servers', id);
    for (const name of fs.readdirSync(base)) {
      if (name === 'crash-reports' || name === 'logs') continue;
      const daysAgo = name.startsWith('world') ? 0.01 : random.between(0.2, 40);
      fs.utimesSync(path.join(base, name), new Date(NOW - daysAgo * DAY), new Date(NOW - daysAgo * DAY));
    }
  }
}

/** level.dat: what the panel reads the version, the clock and the day from. */
function levelDat(server) {
  const long = (n) => ({ type: /** @type {const} */ ('long'), value: [Math.floor(n / 2 ** 32), n | 0] });
  const data = {
    LevelName: { type: 'string', value: 'world' },
    Version: { type: 'compound', value: { Name: { type: 'string', value: server.mc } } },
    Time: long(9_984_000),
    DayTime: long(9_988_300),
    LastPlayed: long(NOW - (server.downMs || 0)),
  };
  const root = { type: 'compound', name: '', value: { Data: { type: 'compound', value: data } } };
  return zlib.gzipSync(nbt.writeUncompressed(/** @type {any} */ (root), 'big'));
}

function world(server, name, bytes) {
  const base = `servers/${server.id}/${name}`;
  put(`${base}/level.dat`, levelDat(server), 2900);
  const split = [
    ['region', 0.74, 14],
    ['DIM-1/region', 0.17, 6],
    ['DIM1/region', 0.06, 4],
    ['entities', 0.03, 5],
  ];
  for (const [dir, share, files] of /** @type {[string, number, number][]} */ (split)) {
    for (let i = 0; i < files; i++) {
      put(
        `${base}/${dir}/r.${(i % 5) - 2}.${Math.floor(i / 5) - 1}.mca`,
        '',
        ((bytes * share) / files) * random.between(0.7, 1.3)
      );
    }
  }
}

function serverFiles(server) {
  const base = `servers/${server.id}`;
  const props = {
    motd: server.env.MOTD,
    'max-players': server.max,
    difficulty: server.env.DIFFICULTY || 'normal',
    'view-distance': server.env.VIEW_DISTANCE || 10,
    'white-list': server === S.harbor,
    'enforce-whitelist': server === S.harbor,
    pvp: true,
    'online-mode': true,
    'level-name': 'world',
    'level-seed': server === S.harbor ? '-4172144997902289642' : '',
    'server-port': 25565,
    'enable-rcon': true,
  };
  put(
    `${base}/server.properties`,
    `#Minecraft server properties\n${Object.entries(props)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n')}\n`
  );
  put(`${base}/eula.txt`, 'eula=true\n');
  const jar = { PAPER: `paper-${server.mc}.jar`, VANILLA: `minecraft_server.${server.mc}.jar` }[server.type];
  put(`${base}/${jar || 'server.jar'}`, '', 51_400_000);
  const manifest = { PAPER: 'papermc', VANILLA: 'vanilla', FABRIC: 'fabric', NEOFORGE: 'neoforge', MODRINTH: 'fabric' }[
    server.type
  ];
  put(
    `${base}/.${manifest}-manifest.json`,
    JSON.stringify({ minecraftVersion: server.mc, ...LOADER_BUILDS[manifest], files: [] })
  );
  const log = consoleLines(server, NOW)
    .map(([, line]) => line)
    .join('\n');
  put(`${base}/logs/latest.log`, `${log}\n`);
  for (let d = 1; d <= 6; d++) {
    const name = `${base}/logs/${new Date(NOW - d * DAY).toISOString().slice(0, 10)}-1.log.gz`;
    put(name, zlib.gzipSync(log), random.between(60_000, 900_000));
    age(name, NOW - d * DAY);
  }
}

// ---------------------------------------------------------------------------
// Real projects from Modrinth

async function modrinth(route) {
  const res = await fetch(`https://api.modrinth.com/v2${route}`, {
    headers: { 'User-Agent': 'minecraft-server-manager docs pictures' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Modrinth answered ${res.status} for ${route}.`);
  return res.json();
}

/** Newest first, stable builds before others; one entry per version number. */
async function buildsOf(slug, loaders, mc) {
  const query = new URLSearchParams({ loaders: JSON.stringify(loaders) });
  if (mc) query.set('game_versions', JSON.stringify([mc]));
  const all = await modrinth(`/project/${slug}/version?${query}`);
  const stable = all.filter((v) => v.version_type === 'release');
  const list = stable.length ? stable : all;
  return list.filter((v, i) => list.findIndex((x) => x.version_number === v.version_number) === i);
}

/** One file of the library, with its icon, as if it had been downloaded. */
async function libraryRow(project, version, kind, installedAt) {
  const file = version.files.find((f) => f.primary) || version.files[0];
  const sha = hash(file.hashes.sha512);
  const known = db.get('SELECT * FROM library_files WHERE sha256 = ?', sha);
  if (known) return known;
  const id = `lib_${sha.slice(0, 8)}`;
  const rel = `library/mods/${id}/${file.filename}`;
  put(rel, 'placeholder', file.size);
  let icon = null;
  if (project.icon_url) {
    const res = await fetch(project.icon_url, { signal: AbortSignal.timeout(20_000) });
    if (res.ok) {
      icon = `library/icons/mods/${id}${path.extname(new URL(project.icon_url).pathname) || '.png'}`;
      put(icon, Buffer.from(await res.arrayBuffer()));
    }
  }
  db.run(
    `INSERT INTO library_files (id, category, name, filename, rel_path, sha256, size_bytes, source_url, platform,
       project_id, file_id, version, mc_versions_json, loaders_json, icon_url, icon_rel_path, created_at, meta_checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'modrinth', ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
    id,
    kind,
    project.title,
    file.filename,
    rel,
    sha,
    file.size,
    file.url,
    project.id,
    version.id,
    version.version_number,
    JSON.stringify(version.game_versions),
    JSON.stringify(version.loaders),
    project.icon_url,
    icon,
    sqlTime(installedAt)
  );
  return db.get('SELECT * FROM library_files WHERE id = ?', id);
}

/**
 * Put projects on a server.
 * @param {any} server
 * @param {string[]} slugs
 * @param {{ kind?: string, loaders: string[], by?: string, behind?: string[], reverted?: string, off?: string }} opts
 *   behind: these stay one version back, so there is an update to show
 */
async function install(server, slugs, { kind = 'mod', loaders, by = 'overlay', behind = [], reverted, off }) {
  const folder = { mod: 'mods', plugin: 'plugins', datapack: 'world/datapacks' }[kind];
  const names = [];
  for (const slug of slugs) {
    const project = await modrinth(`/project/${slug}`);
    let builds = await buildsOf(slug, loaders, server.mc);
    if (!builds.length) builds = await buildsOf(slug, loaders, null); // a plugin that lists fewer versions than it runs on
    if (!builds.length)
      throw new Error(`${slug} has no build for ${loaders.join('/')} any more. Pick another project.`);
    const late = behind.includes(slug) && builds.length > 1;
    const version = builds[late ? 1 : 0];
    const at = NOW - random.between(6, 60) * DAY;
    const lib = await libraryRow(project, version, kind, at);
    const id = `cnt_${hash(server.id + slug).slice(0, 8)}`;
    const older = slug === reverted && builds[2] ? await libraryRow(project, builds[2], kind, at - 20 * DAY) : null;
    db.run(
      `INSERT INTO server_content (id, server_id, library_id, kind, managed_by, name, filename, version, icon_url,
         enabled, installed_at, previous_library_id, previous_version, previous_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      server.id,
      lib.id,
      kind,
      by,
      project.title,
      lib.filename,
      version.version_number,
      project.icon_url,
      slug === off ? 0 : 1,
      sqlTime(at),
      older && older.id,
      older && older.version,
      older && sqlTime(at)
    );
    put(
      `servers/${server.id}/${folder}/${lib.filename}${slug === off ? '.disabled' : ''}`,
      'placeholder',
      lib.size_bytes
    );
    if (kind !== 'datapack') {
      const own = kind === 'plugin' ? `plugins/${project.title.replace(/[^\w-]/g, '')}` : 'config';
      const usual = kind === 'plugin' ? { 'config.yml': 'enabled: true\n' } : { [`${slug}.json`]: '{}\n' };
      for (const [file, text] of Object.entries(CONFIG_FILES[slug] || usual)) {
        put(`servers/${server.id}/${own}/${file}`, text);
      }
    }
    db.run(
      `INSERT INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name, changelog_url, checked_at)
       VALUES ('content', ?, ?, ?, ?, ?, ?)`,
      id,
      version.version_number,
      late ? builds[0].id : null,
      late ? builds[0].version_number : null,
      late ? `https://modrinth.com/project/${project.slug}/changelog` : null,
      sqlTime(NOW - 5 * HOUR)
    );
    names.push({ title: project.title, version: version.version_number, at, file: lib.filename, from: version });
  }
  return names;
}

// ---------------------------------------------------------------------------
// The past

/** @type {{ at: number, server: any, actor: string, type: string, summary: string, details: object }[]} */
const past = [];
const event = (at, server, who, type, summary, details = {}) =>
  past.push({ at, server, actor: who, type, summary, details });

const REASON_WORDS = {
  scheduled: 'scheduled',
  manual: 'manual',
  'pre-update': 'pre-update',
  'pre-restore': 'pre-restore',
};
let backupCount = 0;
function backup(server, at, bytes, reason, note = '', who = 'scheduler') {
  const slug = server.name.toLowerCase().replace(/\W+/g, '-');
  const stamp = new Date(at).toISOString().slice(0, 16).replace(/[T:]/g, '-');
  const filename = `${slug}-${stamp}-${reason}.zip`;
  const rel = `backups/${server.id}/${filename}`;
  put(rel, 'placeholder', bytes);
  age(rel, at);
  const id = `bk_docs${String(++backupCount).padStart(4, '0')}`;
  db.run(
    `INSERT INTO backups (id, server_id, filename, rel_path, size_bytes, sha256, reason, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    server.id,
    filename,
    rel,
    Math.round(bytes),
    hash(filename),
    reason,
    note,
    sqlTime(at)
  );
  event(at, server, who, 'backup-created', `Backup created (${REASON_WORDS[reason]}, ${(bytes / GB).toFixed(2)} GB).`, {
    id,
    filename,
    reason,
  });
}

const CHAT = [
  'anyone selling glowstone?',
  'the farm at spawn is ready',
  'who wants to raid a trial chamber',
  'gg',
  'back in 5',
  'my dog sat on the pressure plate again',
  'found a cherry grove north of the harbor',
];
const DEATHS = [
  'was slain by Zombie',
  'fell from a high place',
  'was blown up by Creeper',
  'tried to swim in lava',
  'was shot by Skeleton',
];
const ADVANCEMENTS = [
  'Stone Age',
  'Hot Stuff',
  'Diamonds!',
  'Sniper Duel',
  'Cover Me with Debris',
  'The End?',
  'Bee Our Guest',
];

/** Months of evenings: more people on weekends, more on the big server, each with their own habits. */
function sessions() {
  const addSession = (server, name, from, to) =>
    db.run(
      'INSERT INTO player_sessions (server_id, player, started_at, ended_at, player_uuid) VALUES (?, ?, ?, ?, ?)',
      server.id,
      name,
      new Date(from).toISOString(),
      to ? new Date(to).toISOString() : null,
      idOf(name)
    );
  const events = [];
  const addEvent = (server, at, type, name, message = '') => events.push({ server, at, type, name, message });
  const share = new Map([
    [S.harbor, 0.3],
    [S.emerald, 0.13],
    [S.fabric, 0.05],
    [S.redstone, 0.07],
    [S.molten, 0.04],
  ]);
  for (const [server, chance] of share) {
    PLAYERS.forEach((name, i) => {
      // Everybody plays on the big server; the others have a smaller circle.
      if (server !== S.harbor && (i * 7 + server.port) % 5 > 1 && !server.online.includes(name)) return;
      const keen = server.online.includes(name) ? 1.8 : random.between(0.25, 1.5);
      const joinedDaysAgo = Math.min(server.createdDaysAgo, random.between(12, 200));
      for (let d = Math.floor(joinedDaysAgo); d >= 1; d--) {
        const day = new Date(NOW - d * DAY);
        const weekend = [0, 5, 6].includes(day.getUTCDay()) ? 1.7 : 1;
        if (random.next() > chance * keen * weekend) continue;
        const start =
          Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) + random.between(14.5, 21) * HOUR;
        const end = start + random.between(18, 190) * MINUTE;
        if (end > NOW - 3 * HOUR) continue;
        addSession(server, name, start, end);
        if (d > 20) continue;
        addEvent(server, start, 'join', name);
        if (random.next() < 0.5) addEvent(server, start + 9 * MINUTE, 'chat', name, random.pick(CHAT));
        if (random.next() < 0.3) addEvent(server, start + 14 * MINUTE, 'death', name, `${name} ${random.pick(DEATHS)}`);
        if (random.next() < 0.2) addEvent(server, start + 16 * MINUTE, 'advancement', name, random.pick(ADVANCEMENTS));
        addEvent(server, end, 'leave', name);
      }
    });
    // Whoever is on now came during the last hour, as the console says.
    server.online.forEach((name, i) => {
      const from = NOW - (58 - i * 7) * MINUTE;
      addSession(server, name, from, null);
      addEvent(server, from, 'join', name);
    });
  }
  // What the console shows them saying.
  for (const [at, line] of consoleLines(S.harbor, NOW)) {
    const said = /<(\S+)> (.+)$/.exec(line);
    if (said) addEvent(S.harbor, at, 'chat', said[1], said[2]);
  }
  // The timeline lists them in the order they were written down.
  for (const { server, at, type, name, message } of events.sort((a, b) => a.at - b.at)) {
    db.run(
      "INSERT INTO player_events (server_id, ts, type, player, target, message, raw) VALUES (?, ?, ?, ?, '', ?, '')",
      server.id,
      new Date(at).toISOString(),
      type,
      name,
      message
    );
  }
}

/** Weekly statistics per player, growing the way the game counts them. */
function statistics() {
  for (const server of [S.harbor, S.emerald]) {
    PLAYERS.slice(0, server === S.harbor ? 30 : 12).forEach((name) => {
      const pace = random.between(0.3, 1.6);
      const digger = random.between(0.5, 2);
      for (let week = 12; week >= 0; week--) {
        const hours = (13 - week) * 7 * pace;
        const n = (perHour) => Math.round(hours * perHour * random.between(0.97, 1));
        const stats = {
          playtimeTicks: Math.round(hours * 72_000),
          deaths: n(0.4),
          mobKills: n(22),
          playerKills: n(0.05),
          damageDealt: n(4200),
          damageTaken: n(900),
          jumps: n(420),
          distanceCm: n(620_000),
          blocksMinedTotal: n(310 * digger),
          stoneMined: n(190 * digger),
          diamondsMined: n(0.9 * digger),
          ironMined: n(7 * digger),
          ancientDebrisMined: n(0.12),
          blocksUsedTotal: n(260),
        };
        db.run(
          'INSERT INTO player_stat_snapshots (server_id, uuid, name, ts, stats_json) VALUES (?, ?, ?, ?, ?)',
          server.id,
          idOf(name),
          name,
          new Date(NOW - week * 7 * DAY - 2 * HOUR).toISOString(),
          JSON.stringify(stats)
        );
      }
    });
  }
}

const CRASHES = [
  {
    ago: S.fabric.downMs,
    description: 'Exception in server tick loop',
    exception: 'java.lang.NullPointerException: Cannot invoke "WaystoneData.owner()" because "data" is null',
    frames: ['net.blay09.mods.waystones.core.WaystoneManagerImpl.sync(WaystoneManagerImpl.java:148)'],
    mod: 'Waystones (waystones), Version: 21.8.5',
  },
  {
    ago: 9 * DAY,
    description: 'Ticking entity',
    exception: 'java.lang.IllegalStateException: Entity was removed while it was ticking',
    frames: ['me.jellysquid.mods.lithium.common.entity.movement.ChunkAwareBlockCollisionSweeper.next(Sweeper.java:92)'],
    mod: 'Lithium (lithium), Version: 0.18.1',
  },
  {
    ago: 26 * DAY,
    description: 'Watching Server',
    exception: 'java.lang.Error: ServerHangWatchdog detected that a single server tick took 60.00 seconds',
    frames: ['com.ishland.c2me.threading.worldgen.common.Tasks.run(Tasks.java:41)'],
    mod: 'Concurrent Chunk Management Engine (c2me), Version: 0.3.4',
  },
];

function crashFiles() {
  return CRASHES.map((c) => {
    const at = Math.floor((NOW - c.ago) / 1000) * 1000;
    const stamp = new Date(at).toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '.');
    const rel = `servers/${S.fabric.id}/crash-reports/crash-${stamp}-server.txt`;
    put(
      rel,
      [
        '---- Minecraft Crash Report ----',
        "// Don't be sad, have a hug! <3",
        '',
        `Time: ${sqlTime(at)}`,
        `Description: ${c.description}`,
        '',
        c.exception,
        ...c.frames.map((f) => `\tat ${f}`),
        '\tat net.minecraft.server.MinecraftServer.tickServer(MinecraftServer.java:1018)',
        '\tat net.minecraft.server.MinecraftServer.runServer(MinecraftServer.java:697)',
        '\tat java.base/java.lang.Thread.run(Thread.java:1583)',
        '',
        '-- Suspected Mod --',
        'Details:',
        `\tMod: ${c.mod}`,
        '',
        '-- System Details --',
        'Details:',
        `\tMinecraft Version: ${S.fabric.mc}`,
        '\tOperating System: Linux (amd64)',
        '\tJava Version: 21.0.8, Eclipse Adoptium',
        '\tMemory: 1841299456 bytes / 4294967296 bytes',
        '',
      ].join('\n')
    );
    age(rel, at);
    return { ...c, at };
  });
}

// ---------------------------------------------------------------------------

async function people() {
  for (const u of USERS) {
    const made = await auth.createUser({
      username: u.username,
      password: String(process.env.DOCS_PASSWORD),
      role: /** @type {any} */ (u.role),
    });
    auth.setAvatarPreset(made.id, AVATAR_PRESETS[u.avatar].key);
    db.run('UPDATE users SET created_at = ? WHERE id = ?', sqlTime(NOW - u.days * DAY), made.id);
  }
  const byName = Object.fromEntries(auth.listUsers().map((u) => [u.username, u]));
  permissions.setGrant(byName.jamie.id, S.fabric.id, ['view', 'power', 'console', 'players', 'content', 'backups'], {
    actor,
  });
  permissions.setGrant(byName.sam.id, S.redstone.id, ['view', 'power'], { actor });
  permissions.setGrant(byName.riley.id, S.molten.id, [], { actor });
  return byName;
}

function addServers() {
  for (const s of everyServer) {
    const last = s.status === 'running' ? NOW - s.upMs : NOW - s.downMs - 6 * HOUR;
    db.run(
      `INSERT INTO servers (id, display_name, description, icon, accent, tags_json, notes, type, mc_version, env_json,
         port_game, port_rcon, port_bedrock, rcon_password_cipher, heap_mb, container_memory_mb, cpus, disk_quota_bytes,
         update_policy, auto_start, auto_restart, container_id, status, last_started_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      s.id,
      s.name,
      s.description,
      s.icon,
      s.accent,
      JSON.stringify(s.tags),
      s === S.harbor ? 'Nether hub: 8 wide, stone brick. Market day is Saturday.' : '',
      s.type,
      s.mc,
      JSON.stringify(s.env),
      s.port,
      s.port + 1000,
      s.bedrock || null,
      secrets.encrypt(secrets.generatePassword()),
      s.heapMb,
      s.limitMb,
      s.cpus,
      s.quotaGb * GB,
      s.policy,
      s.autoStart ? 1 : 0,
      s.status === 'crashed' ? 0 : 1, // or the panel would start it again while the pictures are taken
      containerId(s.id),
      s.status,
      sqlTime(last),
      sqlTime(NOW - s.createdDaysAgo * DAY)
    );
    serverFiles(s);
  }
  // Asleep since the last player left, the way a join finds it.
  db.run(
    'UPDATE servers SET wake_on_join = 1, sleeping_since = ? WHERE id = ?',
    sqlTime(NOW - S.molten.downMs),
    S.molten.id
  );
  db.run('UPDATE servers SET stay_off = 1 WHERE id = ?', S.redstone.id);
  world(S.harbor, 'world', 11.4 * GB);
  world(S.harbor, 'season-three', 6.2 * GB);
  world(S.emerald, 'world', 3.8 * GB);
  world(S.fabric, 'world', 0.9 * GB);
  world(S.redstone, 'world', 2.6 * GB);
  world(S.molten, 'world', 1.3 * GB);
}

async function rosters() {
  const names = (server) =>
    server === S.harbor
      ? PLAYERS
      : PLAYERS.filter((n, i) => (i * 7 + server.port) % 5 < 2 || server.online.includes(n));
  const files = { running: false, actor };
  for (const server of everyServer) {
    // The game keeps a name for a month, and the panel counts back from there to the last visit.
    const expiresOn = (name, i) => {
      const at = new Date(server.online.includes(name) ? NOW : NOW - (0.4 + i * 0.6) * DAY);
      at.setUTCMonth(at.getUTCMonth() + 1);
      return `${at.toISOString().replace('T', ' ').slice(0, 19)} +0000`;
    };
    players.writeJson(
      server.id,
      'usercache.json',
      names(server).map((name, i) => ({ name, uuid: idOf(name), expiresOn: expiresOn(name, i) }))
    );
  }
  for (const name of PLAYERS.slice(0, 26)) await players.setWhitelisted(S.harbor.id, name, true, files);
  await players.setOp(S.harbor.id, 'MossyBrick', true, 4, files);
  await players.setOp(S.harbor.id, 'LanternFox', true, 2, files);
  await players.setOp(S.emerald.id, 'TinkerWren', true, 4, files);
  await players.banPlayer(S.harbor.id, 'KelpKnight', 'Took apart the lighthouse', files);
  await players.banPlayer(S.harbor.id, 'RustyRail', 'Two days off after the TNT minecart', {
    ...files,
    durationMs: 2 * DAY,
  });
  await players.banIp(S.harbor.id, '203.0.113.77', 'Same address as KelpKnight', { ...files, player: 'KelpKnight' });
  const note = (name, text, by) => playerNotes.addNote(S.harbor.id, { uuid: idOf(name), name }, text, { actor: by });
  note('PebbleSkipper', 'Runs the market on Saturdays. Ask before moving the stalls.', 'alex');
  note('QuietCreeper', 'Wants to help with the nether hub.', 'jamie');
}

function habits(owner) {
  const schedule = (serverId, taskType, cron, payload = {}) =>
    scheduler.createSchedule({ serverId, taskType, cron, payload }, { actor });
  scheduler.startScheduler(); // the panel's own maintenance rows
  schedule(S.harbor.id, 'backup', '0 4 * * *');
  schedule(S.harbor.id, 'restart', '30 4 * * *', { warnMinutes: 5 });
  schedule(S.harbor.id, 'rcon', '0 18 * * 6', { command: 'say Market day! Meet at the harbor.' });
  schedule(S.emerald.id, 'backup', '15 4 * * *');
  schedule(S.redstone.id, 'start', '0 17 * * 5');
  schedule(S.redstone.id, 'stop', '0 23 * * 0');
  schedule(null, 'backup-all', '0 5 * * 1');
  db.run("UPDATE schedules SET last_run_at = ? WHERE task_type NOT IN ('rcon', 'start')", sqlTime(NOW - 6 * HOUR));

  const command = (trigger, description, action, params, permission, cooldownSec) =>
    chatCommands.createCommand(
      S.harbor.id,
      { trigger, description, action, params, permission, cooldownSec },
      { actor }
    );
  command(
    'rtp',
    'Somewhere new, up to 5,000 blocks away',
    'rtp',
    { minDistance: 500, maxDistance: 5000 },
    'everyone',
    300
  );
  command(
    'village',
    'To a random village',
    'structure',
    { structure: '#minecraft:village', maxDistance: 8000 },
    'whitelist',
    600
  );
  command('cherry', 'To the nearest cherry grove', 'biome', { biome: 'minecraft:cherry_grove' }, 'everyone', 600);
  command(
    'kit',
    'Bread and torches',
    'console',
    { commands: ['give {player} bread 16', 'give {player} torch 32'] },
    'whitelist',
    3600
  );
  command('day', 'Turns the night off', 'console', { commands: ['time set day'] }, 'ops', 0);
  for (const [trigger, uses, ago] of [
    ['rtp', 184, 25 * MINUTE],
    ['village', 61, 5 * HOUR],
    ['cherry', 33, 1 * DAY],
    ['kit', 97, 3 * HOUR],
    ['day', 12, 2 * DAY],
  ]) {
    db.run(
      'UPDATE chat_commands SET uses = ?, last_used_at = ? WHERE trigger = ?',
      uses,
      sqlTime(NOW - Number(ago)),
      trigger
    );
  }

  const automation = (input, runs, ago, did, target = S.harbor.id) => {
    const made = automations.create(target, input, owner);
    if (!runs) return;
    db.run(
      `UPDATE automation_servers SET runs = ?, last_run_at = ?, last_try_at = ?, last_status = 'ok', last_note = ?
        WHERE automation_id = ?`,
      runs,
      NOW - ago,
      NOW - ago,
      `It ${did}.`,
      made.id
    );
  };
  automation(
    { event: 'player-first-join', action: 'say', text: 'Welcome to {server}, {player}! Say hi, everyone.' },
    44,
    2 * DAY,
    `said "Welcome to ${S.harbor.name}, KiteKettle! Say hi, everyone." in chat`
  );
  automation(
    { event: 'player-first-join', action: 'command', command: 'give {player} minecraft:bread 16' },
    44,
    2 * DAY,
    'ran a console command'
  );
  automation({ event: 'server-empty', minutes: 5, action: 'backup' }, 71, 14 * HOUR, 'made a backup');
  automation(
    { event: 'disk-low', gb: 20, action: 'notify', text: 'Only {free} left on the disk {server} is on.' },
    0,
    0,
    '',
    { scope: 'all', serverIds: [] }
  );
  automation({ event: 'server-empty', minutes: 30, action: 'restart' }, 23, 9 * HOUR, 'restarted the server', {
    scope: 'servers',
    serverIds: [S.emerald.id, S.redstone.id],
  });
}

function connections() {
  settings.setPublicHost(PUBLIC_HOST);
  settings.setTimezone('Europe/London');
  settings.setCountry('GB');
  settings.setPublicApiEnabled(true);
  const tokens = require('../../src/services/apiTokens');
  tokens.createToken({ label: 'Status board', scopeAll: true }, { actor });
  tokens.createToken({ label: 'Phone shortcut', power: true, serverIds: [S.harbor.id, S.emerald.id] }, { actor });
  db.run('UPDATE api_tokens SET created_at = ?, last_used_at = ?', sqlTime(NOW - 40 * DAY), sqlTime(NOW - 11 * MINUTE));
  require('../../src/integrations/statusPage').setStatusPage(S.harbor.id, { enabled: true, slug: 'harbor' });
  db.run(
    "INSERT INTO integrations (server_id, kind, enabled, config_json) VALUES (?, 'bluemap', 1, ?)",
    S.harbor.id,
    JSON.stringify({ hostPort: 8100 })
  );
  require('../../src/integrations/publicMap').setPublicMap(S.harbor.id, { enabled: true, slug: 'harbor' });
  require('../../src/integrations/discord').setConfig(S.harbor.id, {
    enabled: true,
    webhookUrl: `https://discord.com/api/webhooks/100000000000000042/${'x'.repeat(40)}`,
  });
  // Stored by hand: setConfig() would connect right away. The panel does later, to the stand-in.
  const { TOKEN, IDS } = require('../../test/helpers/fakeDiscord');
  require('../../src/services/apiKeys').setKey('discord-bot', TOKEN, { actor });
  settings.set('discord_bot', { enabled: true, guildId: IDS.guild });
  const bot = require('../../src/integrations/discordBot');
  bot.setAccess(S.harbor.id, { roleIds: [IDS.modRole, IDS.otherRole], userIds: [] }, { actor });
  bot.setAccess(S.emerald.id, { roleIds: [IDS.modRole], userIds: [IDS.alex] }, { actor });

  require('../../src/services/wizard').saveConfig(S.harbor.id, {
    enabled: true,
    baseUrl: 'http://127.0.0.1:11434',
    invocationName: 'Sage',
    model: 'llama3.2',
    welcomeEnabled: false,
    checkinMinutes: 0,
    retentionDays: 30,
  });
  const talk = [
    ['LanternFox', 'user', 'sage how do i find a trial chamber'],
    [
      'LanternFox',
      'assistant',
      'Trial chambers sit between y -40 and -20. A cartographer in a village can sell you a map to one.',
    ],
    ['CobbleQueen', 'user', 'sage what do bees need'],
    [
      'CobbleQueen',
      'assistant',
      'Flowers near the hive, and a campfire under it when you take the honey, so they stay calm.',
    ],
    ['QuietCreeper', 'user', 'sage is it going to rain today'],
    [
      'QuietCreeper',
      'assistant',
      'I cannot see the weather from here, but a daylight detector in inverted mode can tell you.',
    ],
  ];
  talk.forEach(([player, role, content], i) =>
    db.run(
      'INSERT INTO wizard_transcripts (server_id, server_name, player, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      S.harbor.id,
      S.harbor.name,
      player,
      role,
      content,
      sqlTime(NOW - (talk.length - i) * 37 * MINUTE)
    )
  );
}

async function pack() {
  const project = await modrinth('/project/adrenaline');
  const builds = await buildsOf('adrenaline', ['fabric'], S.emerald.mc);
  const [newest, pinned = newest] = builds;
  db.run(
    `INSERT INTO server_packs (server_id, platform, project_ref, project_name, pinned_version_id, pinned_version_name, installed_at)
     VALUES (?, 'modrinth', ?, ?, ?, ?, ?)`,
    S.emerald.id,
    project.slug,
    project.title,
    pinned.id,
    pinned.version_number,
    sqlTime(NOW - 34 * DAY)
  );
  db.run(
    'UPDATE servers SET env_json = ? WHERE id = ?',
    JSON.stringify({
      ...S.emerald.env,
      MODRINTH_MODPACK: project.slug,
      MODRINTH_VERSION: pinned.id,
      MODRINTH_LOADER: 'fabric',
    }),
    S.emerald.id
  );
  if (newest !== pinned) {
    db.run(
      `INSERT INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name, changelog_url, checked_at)
       VALUES ('pack', ?, ?, ?, ?, ?, ?)`,
      S.emerald.id,
      pinned.id,
      newest.id,
      newest.version_number,
      `https://modrinth.com/modpack/${project.slug}/changelog`,
      sqlTime(NOW - 5 * HOUR)
    );
  }
  return { name: project.title, version: pinned.version_number };
}

function history(crashes, installed, packInfo) {
  for (const s of everyServer) {
    event(
      NOW - s.createdDaysAgo * DAY,
      s,
      'alex',
      'created',
      `Server created: ${s.name} (${s.type} ${s.mc}, port ${s.port}).`
    );
  }
  for (let d = 9; d >= 0; d--) {
    const night =
      Date.UTC(new Date(NOW).getUTCFullYear(), new Date(NOW).getUTCMonth(), new Date(NOW).getUTCDate()) - d * DAY;
    if (night + 4.6 * HOUR > NOW) continue;
    backup(S.harbor, night + 4 * HOUR, (5.9 - d * 0.03) * GB, 'scheduled');
    backup(S.emerald, night + 4.25 * HOUR, (2.1 - d * 0.01) * GB, 'scheduled');
    event(night + 4.5 * HOUR, S.harbor, 'scheduler', 'restarted', 'Server restarted.');
    event(
      night + 3 * HOUR,
      null,
      'scheduler',
      'update-check',
      `Update check finished: ${6 + (d % 3)} updates available.`
    );
  }
  backup(S.harbor, NOW - 34 * DAY, 5.1 * GB, 'manual', 'End of season three', 'alex');
  backup(S.harbor, NOW - 12 * DAY, 5.5 * GB, 'pre-update', 'Before Paper 26.3', 'alex');
  backup(S.harbor, NOW - 3 * DAY, 5.7 * GB, 'manual', 'Before the spawn rebuild', 'jamie');
  backup(S.emerald, NOW - 34 * DAY, 1.7 * GB, 'pre-update', `Before ${packInfo.name} ${packInfo.version}`, 'alex');
  backup(S.fabric, NOW - 6 * DAY, 0.42 * GB, 'manual', 'Before trying C2ME', 'jamie');
  backup(S.redstone, NOW - 5 * DAY, 1.2 * GB, 'manual', 'Train station finished', 'jamie');
  backup(S.molten, NOW - 5 * DAY, 0.61 * GB, 'manual', '', 'alex');

  event(
    NOW - 12 * DAY + 5 * MINUTE,
    S.harbor,
    'alex',
    'mc-version-updated',
    'Minecraft version changed from 26.2 to 26.3.'
  );
  event(
    NOW - 34 * DAY + 4 * MINUTE,
    S.emerald,
    'alex',
    'update-applied',
    `${packInfo.name} updated to ${packInfo.version}.`
  );
  for (const m of installed)
    event(
      m.at,
      m.server,
      m.server === S.fabric ? 'jamie' : 'alex',
      'mod-installed',
      `Custom ${m.kind} installed: ${m.title} ${m.version}.`
    );
  for (const c of crashes) {
    event(c.at + 2000, S.fabric, 'system', 'crashed', 'Server crashed (exit code 1).', { exitCode: 1 });
  }
  event(NOW - 9 * DAY + 3 * MINUTE, S.fabric, 'system', 'auto-restarted', 'Auto-restart attempt 1/3 after a crash.');
  event(NOW - S.redstone.downMs - 6 * HOUR, S.redstone, 'jamie', 'started', 'Server start requested.');
  event(NOW - S.redstone.downMs, S.redstone, 'jamie', 'stopped', 'Server stopped gracefully.');
  event(
    NOW - S.molten.downMs,
    S.molten,
    'system',
    'asleep',
    'Nobody was playing, so the server went to sleep. Joining it starts it again.'
  );
  event(NOW - S.emerald.upMs, S.emerald, 'alex', 'started', 'Server start requested.');
  event(NOW - 7 * HOUR, S.harbor, 'jamie', 'player-whitelist', 'KiteKettle added to the whitelist.');
  event(NOW - 5 * HOUR, S.harbor, 'jamie', 'player-ban', 'RustyRail banned: Two days off after the TNT minecart.');
  event(
    NOW - 14 * HOUR,
    S.harbor,
    'alex',
    'automation-ran',
    'Automation ran because everyone had left: made a backup.'
  );
  event(
    NOW - 2 * DAY,
    S.harbor,
    'alex',
    'automation-ran',
    'Automation ran because KiteKettle joined for the first time: said something in chat.'
  );
  event(
    NOW - 25 * MINUTE,
    S.harbor,
    'system',
    'chat-command',
    'LanternFox ran !rtp (Random teleport 500 to 5000 blocks).',
    { success: true }
  );
  event(NOW - 3 * HOUR, S.harbor, 'system', 'chat-command', 'CobbleQueen ran !kit (2 console commands).', {
    success: true,
  });
  event(NOW - 52 * MINUTE, S.harbor, 'alex', 'config-changed', 'Settings changed: view distance 10 to 12.');
  event(NOW - 26 * MINUTE, S.redstone, 'jamie', 'config-changed', 'Settings changed: Message in the Server List.');
  event(NOW - 90 * MINUTE, null, 'jamie', 'login', 'jamie signed in.');
  const say = (ago, who, text, mode = 'say', target = '@a') =>
    event(NOW - ago, S.harbor, who, 'chat-sent', `Chat (${mode}) → ${target}: ${text}.`, { mode, target, text });
  say(3 * HOUR, 'alex', 'The server restarts at 04:30 tonight, as always');
  say(47 * MINUTE, 'jamie', 'Nether hub: please keep to the marked tunnel');
  say(16 * MINUTE, 'alex', 'Market day is on Saturday at 18:00');

  // Only what is written above: the services recorded their own lines while seeding.
  db.run('UPDATE crash_reports SET event_id = NULL');
  db.run('DELETE FROM alert_dismissals');
  db.run('DELETE FROM events');
  past.sort((a, b) => a.at - b.at);
  for (const e of past) {
    db.run(
      'INSERT INTO events (server_id, actor, type, summary, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      e.server ? e.server.id : null,
      e.actor,
      e.type,
      e.summary,
      JSON.stringify(e.details),
      sqlTime(e.at)
    );
  }
}

function library() {
  const worlds = [
    ['Harbor, season two', 'PAPER', '1.21.8', 4.4 * GB, `extract:${S.harbor.id}`],
    ['Skyblock starter', 'VANILLA', '26.2', 0.04 * GB, 'upload'],
    ['Train test track', 'NEOFORGE', '1.21.1', 0.7 * GB, `extract:${S.redstone.id}`],
    ['Spawn town', 'PAPER', '26.3', 0.31 * GB, 'upload'],
  ];
  worlds.forEach(([name, flavor, version, bytes, source], i) => {
    const file = `${String(name).toLowerCase().replace(/\W+/g, '-')}.zip`;
    put(`library/worlds/${file}`, 'placeholder', Number(bytes));
    db.run(
      `INSERT INTO library_files (id, category, name, filename, rel_path, sha256, size_bytes, version, world_source, world_flavor, created_at)
       VALUES (?, 'world', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `lib_world${i}`,
      name,
      file,
      `library/worlds/${file}`,
      hash(file),
      Math.round(Number(bytes)),
      version,
      source,
      flavor,
      sqlTime(NOW - (8 + i * 21) * DAY)
    );
  });
  const { version } = require('../../package.json');
  const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace(/[T:]/g, '-');
  for (let d = 1; d <= 5; d++) put(`backups/_panel/panel-${stamp(NOW - d * DAY)}.db`, 'x', (31 - d * 0.2) * 1024 ** 2);
  put(`backups/_panel/manual-${stamp(NOW - 8 * DAY)}.db`, 'x', 29.4 * 1024 ** 2);
  put(`backups/_panel/pre-upgrade-${stamp(NOW - 16 * DAY)}-v0.14.0-to-v${version}.db`, 'x', 27.9 * 1024 ** 2);
  for (let i = 39; i >= 0; i--) {
    db.run(
      'INSERT INTO storage_snapshots (total_bytes, per_server_json, created_at) VALUES (?, ?, ?)',
      Math.round((130 - i * 0.55 + (i % 7) * 0.4) * GB),
      '{}',
      sqlTime(NOW - i * 6 * HOUR)
    );
  }
}

/** The Minecraft version that is out now, for the server that is one behind. */
async function newMinecraft() {
  const [latest] = await require('../../src/services/mojang').listVersions({ limit: 1 });
  if (latest.id !== S.harbor.mc) {
    db.run(
      `INSERT INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name, checked_at)
       VALUES ('mc_version', ?, ?, ?, ?, ?)`,
      S.harbor.id,
      S.harbor.mc,
      latest.id,
      latest.id,
      sqlTime(NOW - 5 * HOUR)
    );
  }
  db.run(
    "INSERT INTO api_cache (key, value_json, fetched_at) VALUES ('last-update-check', '{}', ?)",
    sqlTime(NOW - 5 * HOUR)
  );
}

/** A small Modrinth pack file made of the sample's own mods, for the picture of a pack import. */
async function packFile(mods) {
  const { ZipArchive } = require('archiver');
  const files = mods.map(({ file, from }) => {
    const f = from.files.find((x) => x.filename === file);
    return { path: `mods/${file}`, hashes: f.hashes, downloads: [f.url], fileSize: f.size };
  });
  const index = {
    formatVersion: 1,
    game: 'minecraft',
    versionId: '1.2.0',
    name: 'Weekend Pack',
    files,
    dependencies: { minecraft: S.fabric.mc, 'fabric-loader': '0.17.2' },
  };
  const zip = new ZipArchive();
  const out = fs.createWriteStream(path.join(dataDir, '..', 'weekend-pack.mrpack'));
  const written = new Promise((resolve, reject) => out.on('close', resolve).on('error', reject));
  zip.pipe(out);
  zip.append(JSON.stringify(index), { name: 'modrinth.index.json' });
  for (const name of ['sodium-options.json', 'jade/jade.json', 'waystones-common.toml']) {
    zip.append('{}', { name: `overrides/config/${name}` });
  }
  await zip.finalize();
  await written;
}

async function main() {
  addServers();
  const users = await people();
  await rosters();
  habits(users.alex);
  connections();
  sessions();
  statistics();
  library();

  const packInfo = await pack();
  const installed = [];
  const add = async (server, slugs, opts) => {
    for (const m of await install(server, slugs, opts)) installed.push({ ...m, server, kind: opts.kind || 'mod' });
  };
  await add(
    S.harbor,
    ['geyser', 'viaversion', 'luckperms', 'chunky', 'essentialsx', 'worldedit', 'coreprotect', 'bluemap'],
    {
      kind: 'plugin',
      loaders: ['paper', 'bukkit', 'spigot'],
      behind: ['worldedit', 'essentialsx'],
    }
  );
  await add(
    S.fabric,
    [
      'fabric-api',
      'sodium',
      'lithium',
      'ferrite-core',
      'waystones',
      'balm',
      'appleskin',
      'jade',
      'krypton',
      'c2me-fabric',
      'spark',
    ],
    { loaders: ['fabric'], behind: ['fabric-api', 'balm'], reverted: 'sodium', off: 'c2me-fabric' }
  );
  await packFile(installed.filter((m) => m.server === S.fabric));
  await add(S.fabric, ['terralith'], { kind: 'datapack', loaders: ['datapack'] });
  await add(S.redstone, ['create', 'jei', 'mouse-tweaks', 'sophisticated-backpacks', 'farmers-delight'], {
    loaders: ['neoforge'],
    behind: ['create', 'farmers-delight'],
  });
  await install(S.emerald, ['lithium', 'ferrite-core', 'krypton'], { loaders: ['fabric'], by: 'pack' });
  await add(S.emerald, ['appleskin', 'waystones', 'balm'], { loaders: ['fabric'], behind: ['waystones'] });

  await require('../../src/blueprints').exportBlueprint(S.fabric.id, { includeConfig: true }, { actor });
  await require('../../src/blueprints').exportBlueprint(S.redstone.id, { includeConfig: true }, { actor });

  await newMinecraft();

  const crashes = crashFiles();
  await require('../../src/crashes').scanServer(S.fabric.id);
  history(crashes, installed, packInfo);
  db.run('UPDATE crash_reports SET viewed = 1 WHERE file_mtime < ?', new Date(NOW - DAY).toISOString());
  db.run(
    "UPDATE crash_reports SET mclogs_id = 'exampLe', mclogs_url = 'https://mclo.gs/exampLe' WHERE file_mtime = (SELECT MAX(file_mtime) FROM crash_reports)"
  );

  ageServerFiles();
  // Making the blueprints measured the folder too, with the small files this script writes.
  db.run("DELETE FROM storage_snapshots WHERE per_server_json <> '{}'");
  fs.writeFileSync(String(process.env.DOCS_SIZES), JSON.stringify(sizes));
  console.log(
    `Sample data ready: ${everyServer.length} servers, ${PLAYERS.length} players, ${past.length} history lines.`
  );
}

main().then(
  () => process.exit(0), // the scheduler has timers of its own
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
