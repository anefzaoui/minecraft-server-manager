'use strict';

// The made-up world of the documentation pictures: servers, people, players and
// console lines. The seed writes it into the database, and the stand-in for
// Docker (docker.js) answers from it. Nothing here belongs to anybody: example
// addresses, invented names, and ids that are no Minecraft account.

const crypto = require('node:crypto');

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const GB = 1024 ** 3;

/** The same "random" numbers on every run, so a new picture shows what the old one did. */
function makeRandom(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const between = (min, max) => min + next() * (max - min);
  return {
    next,
    between,
    int: (min, max) => Math.floor(between(min, max + 1)),
    pick: (list) => list[Math.floor(next() * list.length)],
  };
}

/** An id with a player's shape. Version 3 is what offline servers make, never an account of Mojang's. */
function idOf(name) {
  const h = crypto.createHash('md5').update(`docs:${name}`).digest();
  h[6] = (h[6] & 0x0f) | 0x30;
  h[8] = (h[8] & 0x3f) | 0x80;
  return h.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

const containerId = (id) => crypto.createHash('sha256').update(`docs:${id}`).digest('hex');

const PUBLIC_HOST = 'play.example.net';
const LAN_ADDRESS = '192.168.1.50';
/** Where a panel in Docker keeps its data; shown instead of the throwaway folder. */
const SHOWN_DATA_DIR = '/app/data';

const USERS = [
  { username: 'alex', role: 'admin', avatar: 0, days: 236 },
  { username: 'jamie', role: 'operator', avatar: 3, days: 221 },
  { username: 'sam', role: 'viewer', avatar: 5, days: 94 },
  { username: 'riley', role: 'viewer', avatar: 7, days: 33 },
];

/** `era` is how the game names its rules: new since 1.21.11 (src/services/gameRules.js). */
const SERVERS = {
  harbor: {
    id: 'srv_harbor01',
    name: 'Harbor SMP',
    description: 'The main survival world. Whitelist on, new season since spring.',
    icon: 'grass',
    accent: '#3fa62b',
    tags: ['smp', 'friends'],
    type: 'PAPER',
    mc: '26.3',
    era: 'new',
    port: 25565,
    bedrock: 19132,
    heapMb: 8192,
    limitMb: 12288,
    cpus: 4,
    quotaGb: 60,
    max: 40,
    status: 'running',
    upMs: 2 * DAY + 5 * HOUR,
    cpu: 46,
    memMb: 7340,
    mspt: 21.4,
    online: ['MossyBrick', 'CopperKettle', 'QuietCreeper', 'LanternFox', 'PebbleSkipper', 'DuskMiner', '.BerryBasket'],
    policy: 'notify',
    env: {
      MOTD: '§aHarbor SMP §7| §fseason four',
      MAX_PLAYERS: '40',
      VIEW_DISTANCE: '12',
      DIFFICULTY: 'normal',
    },
    autoStart: true,
    createdDaysAgo: 236,
  },
  emerald: {
    id: 'srv_emerald1',
    name: 'Emerald Depths',
    description: 'A light modpack for weekend evenings.',
    icon: 'diamond',
    accent: '#21a7ab',
    tags: ['modpack', 'weekend'],
    type: 'MODRINTH',
    mc: '1.21.8',
    era: 'old',
    port: 25566,
    heapMb: 6144,
    limitMb: 9216,
    cpus: 4,
    quotaGb: 40,
    max: 20,
    status: 'running',
    upMs: 9 * HOUR + 12 * MINUTE,
    cpu: 28,
    memMb: 5210,
    mspt: 14.2,
    online: ['TinkerWren', 'SaltyAnchor'],
    policy: 'auto',
    env: { MOTD: '§bEmerald Depths', MAX_PLAYERS: '20' },
    autoStart: true,
    createdDaysAgo: 148,
  },
  fabric: {
    id: 'srv_fabric01',
    name: 'Fabric Playground',
    description: 'Where new mods are tried before they go anywhere else.',
    icon: 'portal',
    accent: '#9a5cc6',
    tags: ['modded', 'test'],
    type: 'FABRIC',
    mc: '1.21.8',
    era: 'old',
    port: 25567,
    heapMb: 4096,
    limitMb: 6144,
    cpus: 2,
    quotaGb: 25,
    max: 10,
    status: 'crashed',
    downMs: 2 * HOUR + 40 * MINUTE,
    cpu: 0,
    memMb: 0,
    online: [],
    policy: 'notify',
    env: { MOTD: '§dFabric Playground', MAX_PLAYERS: '10' },
    createdDaysAgo: 97,
  },
  redstone: {
    id: 'srv_redston1',
    name: 'Redstone Overlook',
    description: 'Create contraptions and trains.',
    icon: 'tnt',
    accent: '#e5484d',
    tags: ['modded', 'building'],
    type: 'NEOFORGE',
    mc: '1.21.1',
    era: 'old',
    port: 25568,
    heapMb: 6144,
    limitMb: 9216,
    cpus: 4,
    quotaGb: 40,
    max: 12,
    status: 'stopped',
    downMs: 19 * HOUR,
    cpu: 0,
    memMb: 0,
    online: [],
    policy: 'notify',
    env: { MOTD: '§cRedstone Overlook', MAX_PLAYERS: '12' },
    createdDaysAgo: 61,
  },
  molten: {
    id: 'srv_molten01',
    name: 'Molten Hideout',
    description: 'Vanilla, hard, no coordinates.',
    icon: 'creeper',
    accent: '#e99417',
    tags: ['vanilla'],
    type: 'VANILLA',
    mc: '26.3',
    era: 'new',
    port: 25569,
    heapMb: 3072,
    limitMb: 4608,
    cpus: 2,
    quotaGb: 20,
    max: 8,
    status: 'stopped',
    downMs: 5 * DAY,
    cpu: 0,
    memMb: 0,
    online: [],
    policy: 'manual',
    env: { MOTD: '§6Molten Hideout', MAX_PLAYERS: '8', DIFFICULTY: 'hard', ENABLE_AUTOSTOP: 'true' },
    createdDaysAgo: 33,
  },
};

/** A server that already runs in Docker, for the page that brings one in. */
const OTHER_CONTAINER = {
  id: containerId('family-survival'),
  name: 'family-survival',
  env: ['EULA=TRUE', 'TYPE=PAPER', 'VERSION=1.21.8', 'MEMORY=4G', 'MAX_PLAYERS=12', 'MOTD=Family survival'],
  port: 25590,
  bytes: 3.1 * GB,
};

const PLAYERS = [
  ...SERVERS.harbor.online,
  ...SERVERS.emerald.online,
  ...`CobbleQueen NorthwindSam OakAndIron PixelPlover GravelGus HoneyHusk IvyLedger JuniperJet KelpKnight LavaLark
  MapleMason NetherNell OrchidOwl PuddleJumper QuartzQuill RustyRail SnowySprocket ThistleTom UmberVole VelvetVex
  WillowWatt YarrowYak ZincZebra AmberAcorn BasaltBee CloverCart DriftDahlia EmberElk FernFable GlowGecko HazelHoof
  InkyIbis JadeJackdaw KiteKettle`.split(/\s+/),
].filter((name, i, all) => all.indexOf(name) === i);

const two = (n) => String(n).padStart(2, '0');
const clock = (ms) => {
  const d = new Date(ms);
  return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
};

/** What the console of a server says: [when, text] in order, as its container printed it. */
function consoleLines(server, now) {
  const paper = server.type === 'PAPER';
  const info = (ms, text) => [
    ms,
    paper ? `[${clock(ms)} INFO]: ${text}` : `[${clock(ms)}] [Server thread/INFO]: ${text}`,
  ];
  const warn = (ms, text) => [
    ms,
    paper ? `[${clock(ms)} WARN]: ${text}` : `[${clock(ms)}] [Server thread/WARN]: ${text}`,
  ];
  if (server.status === 'stopped') {
    const end = now - server.downMs;
    return [
      info(end - 4000, 'Stopping the server'),
      info(end - 3000, 'Saving players'),
      info(end - 2600, 'Saving worlds'),
      info(end, 'ThreadedAnvilChunkStorage: All dimensions are saved'),
    ];
  }
  if (server.status === 'crashed') {
    const end = now - server.downMs;
    return [
      info(end - 60_000, `Done (11.284s)! For help, type "help"`),
      info(end - 52_000, 'There are 0 of a max of 10 players online:'),
      warn(end - 3000, "Can't keep up! Is the server overloaded? Running 2311ms or 46 ticks behind"),
      [end - 900, `[${clock(end - 900)}] [Server thread/ERROR]: Encountered an unexpected exception`],
      [end - 890, 'java.lang.NullPointerException: Cannot invoke "WaystoneData.owner()" because "data" is null'],
      [end - 880, '\tat net.blay09.mods.waystones.core.WaystoneManagerImpl.sync(WaystoneManagerImpl.java:148)'],
      [end - 870, '\tat net.minecraft.server.MinecraftServer.tickServer(MinecraftServer.java:1018)'],
      [end, `[${clock(end)}] [Server thread/ERROR]: This crash report has been saved to: ./crash-reports/`],
    ];
  }
  const boot = now - server.upMs;
  const lines = [
    info(boot + 1000, `Starting minecraft server version ${server.mc}`),
    info(boot + 1400, 'Loading properties'),
    info(boot + 1600, `Default game type: SURVIVAL`),
    info(boot + 2100, 'Starting Minecraft server on *:25565'),
    info(boot + 4200, 'Preparing level "world"'),
    info(boot + 9100, 'Preparing spawn area: 100%'),
    info(boot + 11_900, 'Done (11.862s)! For help, type "help"'),
    info(boot + 12_000, 'Starting remote control listener'),
  ];
  const [a, b, c, d, e] = server.online;
  const recent = [
    [58, `${a} joined the game`],
    [55, `<${a}> evening everyone`],
    [51, `${b} joined the game`],
    [50, `<${b}> hi! is the nether hub open yet?`],
    [48, `<${a}> almost, the east tunnel still needs a floor`],
    ...(c
      ? [
          [44, `${c} joined the game`],
          [41, `${c} has made the advancement [Subspace Bubble]`],
          [37, `${d} joined the game`],
          [33, `<${d}> who left a boat in the portal`],
          [32, `<${b}> art installation, please do not touch`],
          [27, `${e} joined the game`],
          [22, `${c} was slain by Piglin Brute`],
          [21, `<${c}> brb getting my stuff`],
          [14, `<${e}> market day on Saturday, bring diamonds`],
          [9, `<${a}> the lighthouse is done, come and look`],
          [6, `${d} has made the advancement [Hired Help]`],
        ]
      : [
          [30, `${b} has made the advancement [Ice Bucket Challenge]`],
          [12, `<${b}> found a geode at -240 31 512`],
        ]),
  ];
  for (const [minutesAgo, text] of recent) lines.push(info(now - minutesAgo * MINUTE, text));
  lines.push(info(now - 4 * MINUTE, 'Automatic saving is now disabled'));
  lines.push(info(now - 4 * MINUTE + 2100, 'Saved the game'));
  lines.push(info(now - 4 * MINUTE + 2400, 'Automatic saving is now enabled'));
  return lines.sort((x, y) => x[0] - y[0]);
}

// Config files of a few mods and plugins, below config/ or the plugin's own folder. The rest get one with nothing in it.
/** @type {Record<string, Record<string, string>>} */
const CONFIG_FILES = {
  waystones: {
    'waystones-common.toml': `[general]
# Where waystones appear in newly made villages.
# Allowed values: DISABLED, REGULAR, FREQUENT
villageWaystones = "REGULAR"
# How many chunks lie between two waystones in the wild. 0 makes none.
chunksBetweenWildWaystones = 25
# Dimensions in which wild waystones may appear.
wildWaystonesDimensions = ["minecraft:overworld", "minecraft:the_nether"]

[restrictions]
# Players need operator rights to break a waystone somebody else placed.
protectPlacedWaystones = true
# Players may name a waystone again after it was placed.
allowRenaming = true

[travel]
# The most experience levels a trip may cost.
maximumLevelCost = 3.0
# Blocks a player travels for one experience level.
blocksPerLevel = 1000
# Seconds until the same player can travel again.
cooldownInSeconds = 30
# Animals on a lead come along.
transportLeashedAnimals = true
`,
  },
  'fabric-api': {},
  krypton: {},
  lithium: { 'lithium.properties': 'mixin.ai.pathing=true\nmixin.entity.collisions=true\n' },
  jade: { 'jade/jade.json': '{}\n', 'jade/plugins.json': '{}\n' },
  spark: { 'spark/config.json': '{}\n' },
  essentialsx: { 'config.yml': '{}\n', 'kits.yml': '{}\n', 'worth.yml': '{}\n' },
  geyser: { 'config.yml': '{}\n' },
  bluemap: { 'core.conf': 'accept-download: true\n', 'plugin.conf': '{}\n', 'webserver.conf': 'enabled: true\n' },
};

module.exports = {
  CONFIG_FILES,
  DAY,
  HOUR,
  MINUTE,
  GB,
  makeRandom,
  idOf,
  containerId,
  PUBLIC_HOST,
  LAN_ADDRESS,
  SHOWN_DATA_DIR,
  USERS,
  SERVERS,
  OTHER_CONTAINER,
  PLAYERS,
  consoleLines,
};
