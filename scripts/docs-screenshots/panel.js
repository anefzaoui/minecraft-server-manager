'use strict';

// Starts the real panel on a made-up machine, for the documentation pictures.
// What would show the computer it runs on (name, addresses, memory, disk) is
// replaced, and services that would publish something or need an account get an
// example answer. Everything else is the panel as it is.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { LAN_ADDRESS, GB, PLAYERS, idOf, makeRandom } = require('./sample');

// Ends together with the script that started it, whatever happens to that one.
process.on('disconnect', () => process.exit(0));

// ---------------------------------------------------------------------------
// The machine

os.hostname = () => 'minecraft-host';
os.totalmem = () => 32 * GB;
os.freemem = () => 9 * GB;
os.networkInterfaces = () => ({
  eth0: [
    {
      address: LAN_ADDRESS,
      netmask: '255.255.255.0',
      family: 'IPv4',
      mac: '02:00:00:00:00:01',
      internal: false,
      cidr: `${LAN_ADDRESS}/24`,
    },
  ],
});
const disk = { bsize: 4096, blocks: (1000 * GB) / 4096, bfree: (438 * GB) / 4096, bavail: (412 * GB) / 4096 };
fs.promises.statfs = /** @type {any} */ (async () => ({ type: 0, files: 0, ffree: 0, ...disk }));

// The seed leaves small files where a real server has worlds of gigabytes, and
// writes down how large each one is meant to be.
const dataDir = path.resolve(String(process.env.DATA_DIR));
const claimed = new Map(
  Object.entries(JSON.parse(fs.readFileSync(String(process.env.DOCS_SIZES), 'utf8'))).map(([rel, size]) => [
    path.join(dataDir, rel),
    size,
  ])
);
const resize = (file, st) => {
  const size = st && claimed.get(path.resolve(String(file)));
  if (size) st.size = size;
  return st;
};
for (const [owner, name] of /** @type {[any, string][]} */ ([
  [fs, 'statSync'],
  [fs, 'lstatSync'],
])) {
  const real = owner[name];
  owner[name] = (file, ...rest) => resize(file, real(file, ...rest));
}
for (const name of ['stat', 'lstat']) {
  const real = fs.promises[name];
  fs.promises[name] = async (file, ...rest) => resize(file, await real(file, ...rest));
}

// ---------------------------------------------------------------------------
// Players' faces: drawn here, so no real player's skin is in a picture

const SKIN_TONES = [0xf0c8a0, 0xd9a47a, 0xb87d52, 0x8a5a3a, 0x6b4430];
const HAIR = [0x2b1d14, 0x5a3a22, 0x8c5a2b, 0xc98f3c, 0xa63d2f, 0x3b4a6b, 0x4f7a4a, 0x8a8f98, 0xe3c16f, 0x6f4a8a];
const EYES = [0x3a5fcd, 0x2f7d4f, 0x5b3a1e, 0x4a4a4a, 0x7a3fa0];

/** A 64x64 skin with only the head drawn. The eight middle pixels of row 8 to 16 are the face. */
function drawSkin(name) {
  const random = makeRandom(Number.parseInt(idOf(name).slice(0, 8), 16));
  const [tone, hair, eye] = [random.pick(SKIN_TONES), random.pick(HAIR), random.pick(EYES)];
  const fringe = random.int(1, 3);
  const beard = random.next() < 0.3;
  const px = Buffer.alloc(64 * 64 * 4);
  const dot = (x, y, color) => {
    px.writeUInt32BE(((color << 8) | 0xff) >>> 0, (y * 64 + x) * 4);
  };
  for (let y = 0; y < 16; y++) for (let x = 0; x < 32; x++) dot(x, y, y < 8 ? hair : tone);
  for (let x = 0; x < 8; x++) {
    for (let y = 0; y < fringe; y++) dot(8 + x, 8 + y, hair);
    if (beard) dot(8 + x, 15, hair);
  }
  for (let y = 0; y < 4; y++) for (const x of [0, 7]) dot(8 + x, 8 + y, hair);
  for (const [white, iris] of [
    [9, 10],
    [14, 13],
  ]) {
    dot(white, 12, 0xffffff);
    dot(iris, 12, eye);
  }
  for (const x of [11, 12]) dot(x, 14, 0x9a4b3c);
  return png(px, 64, 64);
}

function png(rgba, width, height) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) rgba.copy(rows, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    chunk('IDAT', zlib.deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const faces = new Map(PLAYERS.map((name) => [idOf(name).replace(/-/g, ''), name]));

// ---------------------------------------------------------------------------
// Services outside

const ok = (value) => Response.json(value);
const text = (value) => new Response(value, { headers: { 'Content-Type': 'text/plain' } });

/** The panel's own newest release: one step ahead, so the pages have an update to show. */
function releases() {
  const { version } = require('../../package.json');
  const [major, minor] = version.split('.').map(Number);
  const next = `v${major}.${minor + 1}.0`;
  return ok([
    {
      tag_name: next,
      name: next,
      prerelease: false,
      draft: false,
      published_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      html_url: `https://github.com/anefzaoui/minecraft-server-manager/releases/tag/${next}`,
      body: '',
      assets: [],
    },
  ]);
}

const INSIGHTS = {
  id: 'fabric/server',
  name: 'Fabric',
  type: 'Server Log',
  version: '1.21.8',
  title: 'Fabric 1.21.8 Server Log',
  analysis: {
    problems: [
      {
        message: "The mod 'waystones' (Waystones) crashed while saving its data.",
        counter: 1,
        solutions: [
          { message: "Update the mod 'waystones' to its newest version." },
          { message: "Remove the mod 'waystones' to see if the crash stops." },
        ],
      },
    ],
    information: [
      { label: 'Minecraft version', value: '1.21.8' },
      { label: 'Mod loader', value: 'Fabric 0.17.2' },
      { label: 'Java version', value: '21.0.8' },
    ],
  },
};

const realFetch = globalThis.fetch;

/** A made-up Modrinth collection of real mods, so the picture shows nobody's own. */
async function collection() {
  const slugs = [
    'lithium',
    'ferrite-core',
    'carpet',
    'servux',
    'no-chat-reports',
    'sodium',
    'iris',
    'rei',
    'xaeros-minimap',
  ];
  const found = await realFetch(`https://api.modrinth.com/v2/projects?ids=${JSON.stringify(slugs)}`);
  const projects = (await found.json()).map((p) => p.id);
  return ok({ id: 'WeekEnd1', name: 'Weekend Favorites', description: '', icon_url: null, projects });
}

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  switch (url.hostname) {
    case 'sessionserver.mojang.com': {
      const name = faces.get(url.pathname.split('/').pop() || '');
      if (!name) return new Response(null, { status: 204 });
      const skin = { textures: { SKIN: { url: `http://textures.minecraft.net/texture/${name}` } } };
      const value = Buffer.from(JSON.stringify(skin)).toString('base64');
      return ok({ id: '', name, properties: [{ name: 'textures', value }] });
    }
    case 'textures.minecraft.net':
      return new Response(new Uint8Array(drawSkin(url.pathname.split('/').pop())), {
        headers: { 'Content-Type': 'image/png' },
      });
    case 'api.mojang.com':
      return new Response(null, { status: 204 });
    case 'api.ipify.org':
      return text('203.0.113.24');
    case 'api6.ipify.org':
      return text('2001:db8::24');
    case 'api.github.com':
      return url.pathname.includes('/anefzaoui/') ? releases() : realFetch(input, init);
    case 'api.modrinth.com':
      return url.pathname.startsWith('/v3/collection/') ? collection() : realFetch(input, init);
    case 'api.mclo.gs':
      return url.pathname.includes('/insights/') ? ok(INSIGHTS) : new Response(null, { status: 503 });
    case 'discord.com':
      return new Response(null, { status: 503 }); // nothing is ever sent
    default:
      return realFetch(input, init);
  }
};

// ---------------------------------------------------------------------------

async function main() {
  // The bot talks to the same stand-in the tests use, so its card says Connected.
  const { startFakeDiscord } = require('../../test/helpers/fakeDiscord');
  (await startFakeDiscord()).takeOver();
  // A sleeping server's port is not really opened on this computer.
  require('../../src/wake/listener').createListener = () =>
    /** @type {any} */ ({ listen: async () => {}, update() {}, close: async () => {} });
  // Part of the panel's Docker image, but not of its source code.
  const pinned = fs.readFileSync(path.join(__dirname, '..', 'fetch-mdm.js'), 'utf8').match(/VERSION = '([\d.]+)'/);
  require('../../src/services/mdm').status = async () => pinned && { version: pinned[1] };
  require('../../src/server.js');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
