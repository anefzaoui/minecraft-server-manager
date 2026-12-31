// @ts-nocheck - dynamic Docker/NBT/HTTP-JSON interop; not yet under checkJs (incremental typing).
'use strict';

// Invites & client modpack generation (MP7).
// - inviteInfo: everything a friend needs to join (address candidates, version,
//   flavor, whitelist state) plus a ready-to-paste text block.
// - generateMrpack: Modrinth-format client pack built from the server's overlay
//   mods, with a hand-written servers.dat in overrides/ so launchers (Prism,
//   Modrinth App) pre-add the server to the multiplayer list.
// - No UPnP: we detect the public IPs (ipify, cached 1h) and give manual
//   port-forward guidance instead.

const httpError = require('../utils/httpError');
const fs = require('node:fs');
const net = require('node:net');
const { ZipArchive } = require('archiver');
const db = require('../db');
const { connectAddresses, hostPort } = require('../utils/hostAddresses');
const { dataPath } = require('../storage/pathGuard');
const serversService = require('../services/servers');
const modsService = require('../services/mods');
const modrinth = require('../services/modrinthApi');
const { getVersionManifest } = require('../services/mojang');
const { versionForPlayers, flavorLabel } = require('../web/viewModels');
const players = require('../services/players');

function mustGet(serverId) {
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  return server;
}

// ---------------------------------------------------------------------------
// Public IP detection (replaces UPnP - no new dependencies).

let publicIpCache = { v4: null, v6: null, at: 0 };

async function askForIp(url, isValid) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const ip = res.ok ? (await res.text()).trim() : '';
    return isValid(ip) ? ip : null;
  } catch {
    return null;
  }
}

/** This line's public IPv4 and IPv6 addresses, each null when it has none. */
async function detectPublicIps() {
  if (Date.now() - publicIpCache.at >= 60 * 60 * 1000) {
    const [v4, v6] = await Promise.all([
      askForIp('https://api.ipify.org', net.isIPv4),
      askForIp('https://api6.ipify.org', net.isIPv6),
    ]);
    publicIpCache = { v4, v6, at: Date.now() };
  }
  return { v4: publicIpCache.v4, v6: publicIpCache.v6 };
}

function portForwardGuidance(port) {
  return [
    `To let friends outside your network join, forward TCP port ${port} on your router to this machine.`,
    'Open your router admin page (usually 192.168.1.1 or 192.168.0.1), find "Port Forwarding" (sometimes under NAT or Virtual Server),',
    `and add a rule: external port ${port} → this computer's LAN IP, port ${port}, protocol TCP.`,
    'Then share your public IP with the port.',
  ].join(' ');
}

function sharedAddressGuidance(port) {
  return [
    "If your router shows a different WAN address than the public IPv4 here, your provider shares that address between customers (CGNAT or DS-Lite), and port forwarding won't work.",
    `Friends who have IPv6 can still join: allow incoming TCP port ${port} to this machine in your router's IPv6 firewall, then share the IPv6 address, or a DynDNS name with an AAAA record, which keeps working when the address changes.`,
    'For everyone else, use a tunnel (for example, playit.gg).',
  ].join(' ');
}

// ---------------------------------------------------------------------------
// Invite info

async function inviteInfo(serverId, { seenAs } = {}) {
  const server = mustGet(serverId);
  const port = server.port_game;
  const addresses = connectAddresses(port, { seenAs });
  const candidates = addresses.map((entry) => entry.address);

  const mcVersion = await versionForPlayers(server);
  const flavor = flavorLabel(server.type);
  const whitelistEnforced = players.getWhitelistEnforced(serverId);

  const content = await modsService.listContent(serverId).catch(() => []);
  const activeMods = content.filter((m) => m.enabled && !m.missing && (m.kind === 'mod' || m.kind === 'plugin'));
  const { manual } = splitOverlay(serverId);
  const publicIps = await detectPublicIps();
  const pack = packToShare(server);
  const modded = !isPluginFlavor(server.type) && (Boolean(pack) || activeMods.length > 0);

  const address = candidates[0] || `<this machine's IP>:${port}`;
  const lines = [
    `You're invited to "${server.display_name}"!`,
    `Address: ${address}`,
    `Version: Minecraft ${mcVersion} (${flavor})`,
  ];
  if (server.port_bedrock) {
    lines.push(`Bedrock (phone, console, Windows): the same address without the port, and port ${server.port_bedrock}`);
  }
  if (whitelistEnforced) lines.push('Whitelist is on. Send me your Minecraft username so I can add you.');
  if (pack) {
    lines.push(`Modpack: ${pack.label}. Install it in your launcher first${pack.url ? `: ${pack.url}` : '.'}`);
    if (pack.added.length) {
      lines.push('Then add these mods to it:', ...pack.added.map((m) => `- ${m.name}${m.url ? `: ${m.url}` : ''}`));
    }
  } else if (modded && server.type === 'CLEANROOM') {
    lines.push(
      `Mods: ${activeMods.length}. Set up Cleanroom for Minecraft ${mcVersion} in your launcher, then add these mods to it:`,
      ...activeMods.map((m) => `- ${m.name}`)
    );
  } else if (modded) {
    lines.push(
      `Mods: ${activeMods.length}. Grab the client modpack (.mrpack) I sent and import it into your launcher (Prism or Modrinth App).`
    );
    if (manual.length)
      lines.push(`Also install these manually (not on Modrinth): ${manual.map((m) => m.name).join(', ')}.`);
  }

  return {
    serverId,
    name: server.display_name,
    port,
    bedrockPort: server.port_bedrock,
    candidates,
    addresses,
    publicIp: publicIps.v4,
    publicIpv6: publicIps.v6,
    publicAddress: publicIps.v4 ? hostPort(publicIps.v4, port) : null,
    publicAddressV6: publicIps.v6 ? hostPort(publicIps.v6, port) : null,
    portForwardGuidance: portForwardGuidance(port),
    sharedAddressGuidance: sharedAddressGuidance(port),
    mcVersion,
    flavor,
    whitelistEnforced,
    modCount: activeMods.length,
    manualMods: manual.map((m) => ({ name: m.name, filename: m.filename })),
    inviteText: lines.join('\n'),
    modded,
    pack,
  };
}

function isPluginFlavor(type) {
  // Plugin servers (Paper & friends) need nothing on the client.
  return ['PAPER', 'PURPUR', 'PUFFERFISH', 'LEAF', 'FOLIA', 'SPIGOT', 'BUKKIT', 'CANYON'].includes(type);
}

/**
 * The modpack this server runs, as friends need to hear about it, or null. A
 * launcher makes an instance of its own from every .mrpack, so a file with only
 * the added mods could never be put on top of the pack: friends install the pack
 * itself and add those mods to it (#107).
 */
function packToShare(server) {
  if (!modsService.isPackServer(server)) return null;
  const id = require('../services/packs').packIdentity(server.id);
  const { modrinth: known, manual } = splitOverlay(server.id);
  const added = [...known, ...manual].map((row) => ({
    name: row.name,
    url: row.platform === 'modrinth' && row.project_id ? `https://modrinth.com/project/${row.project_id}` : null,
  }));
  if (!id) return { label: 'the same modpack file this server uses', url: null, added };
  const version = id.pinned_version_name || id.pinned_version_id;
  const ref = String(id.project_ref || '');
  const page = /^https?:\/\//.test(ref) ? ref.replace(/\/+$/, '') : null;
  let url = null;
  if (id.platform === 'modrinth') {
    url = page || `https://modrinth.com/modpack/${encodeURIComponent(ref)}`;
    if (id.pinned_version_id) url += `/version/${encodeURIComponent(id.pinned_version_id)}`;
  } else if (id.platform === 'curseforge' && (page || !/^\d+$/.test(ref))) {
    url = page || `https://www.curseforge.com/minecraft/modpacks/${encodeURIComponent(ref)}`;
    if (id.pinned_version_id) url += `/files/${encodeURIComponent(id.pinned_version_id)}`;
  } else if (id.platform === 'gtnh') {
    url = 'https://www.gtnewhorizons.com/downloads/';
  }
  const name = id.project_name || (page ? page.split('/').pop() : ref);
  return { label: version && !String(name).includes(version) ? `${name}, version ${version}` : name, url, added };
}

/** Overlay rows split into mrpack-embeddable (Modrinth) vs install-manually. */
function splitOverlay(serverId) {
  const rows = db
    .all(
      `SELECT sc.name, sc.filename, sc.enabled, lf.platform, lf.file_id, lf.project_id
       FROM server_content sc LEFT JOIN library_files lf ON lf.id = sc.library_id
      WHERE sc.server_id = ? AND sc.managed_by = 'overlay' AND sc.kind IN ('mod', 'plugin')`,
      serverId
    )
    .filter((r) => r.enabled);
  return {
    modrinth: rows.filter((r) => r.platform === 'modrinth' && r.file_id),
    manual: rows.filter((r) => !(r.platform === 'modrinth' && r.file_id)),
  };
}

// ---------------------------------------------------------------------------
// .mrpack generation

/** Concrete MC version for the pack manifest (LATEST/SNAPSHOT: the installed one, or resolved now). */
async function resolvedMcVersion(server) {
  const known = require('../services/installedVersion').effectiveMc(server);
  if (known) return known;
  // A plugin-family LATEST pin is resolved to what the loader actually ships
  // (#53) so the generated .mrpack's `minecraft` field is honest about what the
  // server runs, not Mojang's newest. Registry down → the Mojang fallback.
  if (server.mc_version === 'LATEST' && modsService.loaderOf(server) === 'paper') {
    try {
      const mc = await require('../services/loaderVersions').newestMcSupportedByServerType(server.type, {
        channel: server.env.PAPER_CHANNEL || 'default',
      });
      if (mc) return mc;
    } catch {
      // no data at all - fall through to the Mojang fallback below
    }
  }
  try {
    const manifest = await getVersionManifest();
    return server.mc_version === 'LATEST' ? manifest.latest.release : manifest.latest.snapshot;
  } catch {
    return server.mc_version; // offline - better than nothing
  }
}

// itzg env var → Modrinth loader dependency id
const LOADER_ENVS = {
  FABRIC_LOADER_VERSION: 'fabric-loader',
  QUILT_LOADER_VERSION: 'quilt-loader',
  FORGE_VERSION: 'forge',
  NEOFORGE_VERSION: 'neoforge',
};

/**
 * Build a client .mrpack into data/tmp and return { absPath, filename,
 * fileCount, manual }. Caller streams it to the user and deletes it after.
 * `host` is the address the user picked for the bundled servers.dat entry.
 */
async function generateMrpack(serverId, { host } = {}) {
  const server = mustGet(serverId);
  if (modsService.isPackServer(server)) {
    throw httpError(
      409,
      'This server runs a modpack, so friends install that modpack itself. Copy the invite text for them.'
    );
  }
  if (server.type === 'CLEANROOM') {
    // The format has a name for Forge, NeoForge, Fabric and Quilt only.
    throw httpError(
      409,
      'A client modpack file cannot name Cleanroom as its loader. Copy the invite text instead: it lists what your friends need.'
    );
  }
  const { modrinth: embeddable, manual } = splitOverlay(serverId);

  const files = [];
  for (const row of embeddable) {
    let version;
    try {
      version = await modrinth.getVersion(row.file_id);
    } catch {
      manual.push(row); // metadata gone from Modrinth - fall back to manual
      continue;
    }
    const file = modrinth.primaryFile(version);
    files.push({
      path: `mods/${file.filename}`,
      hashes: { sha1: file.hashes.sha1, sha512: file.hashes.sha512 },
      env: { client: 'required', server: 'required' },
      downloads: [file.url],
      fileSize: file.size,
    });
  }

  const dependencies = { minecraft: await resolvedMcVersion(server) };
  for (const [envVar, depId] of Object.entries(LOADER_ENVS)) {
    const v = server.env[envVar];
    if (v && v.toUpperCase() !== 'LATEST') dependencies[depId] = v;
  }
  // A server that follows the newest loader pins none, but a pack without a loader
  // opens as plain Minecraft: name the build this server has installed.
  const loader = require('../services/loaderPin').loaderVersionInfo(server);
  const loaderDep = loader && (LOADER_ENVS[loader.envKey] || null);
  if (loaderDep && !dependencies[loaderDep] && loader.installed) dependencies[loaderDep] = loader.installed;

  const index = {
    formatVersion: 1,
    game: 'minecraft',
    versionId: `${server.display_name} 1.0`,
    name: server.display_name,
    summary: `Client pack for the "${server.display_name}" server (generated by Minecraft Server Manager).`,
    dependencies,
    files,
  };

  const address = host || connectAddresses(server.port_game)[0]?.address || `localhost:${server.port_game}`;
  const serversDat = buildServersDat({ name: server.display_name, ip: address });

  fs.mkdirSync(dataPath('tmp'), { recursive: true });
  const filename = `${slugify(server.display_name)}.mrpack`;
  const absPath = dataPath('tmp', `invite-${serverId}-${Date.now()}.mrpack`);

  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(absPath);
    const archive = new ZipArchive({ zlib: { level: 9 } });
    out.on('close', resolve);
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    archive.append(JSON.stringify(index, null, 2), { name: 'modrinth.index.json' });
    archive.append(serversDat, { name: 'overrides/servers.dat' });
    archive.finalize();
  });

  return { absPath, filename, fileCount: files.length, manual: manual.map((m) => m.name) };
}

function slugify(name) {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'server'
  );
}

// ---------------------------------------------------------------------------
// Minimal NBT writer - servers.dat is a tiny fixed structure, so we emit the
// bytes directly instead of pulling in an NBT dependency. Uncompressed NBT:
// root TAG_Compound("") { TAG_List("servers") of TAG_Compound { ip, name } }.

const TAG_END = 0x00;
const TAG_STRING = 0x08;
const TAG_LIST = 0x09;
const TAG_COMPOUND = 0x0a;

function nbtStr(s) {
  const bytes = Buffer.from(String(s), 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(Math.min(bytes.length, 0xffff));
  return Buffer.concat([len, bytes.subarray(0, 0xffff)]);
}

function namedTag(type, name, payload) {
  return Buffer.concat([Buffer.from([type]), nbtStr(name), payload]);
}

function buildServersDat({ name, ip }) {
  // List entries are compound PAYLOADS (no type byte / name of their own).
  const entry = Buffer.concat([
    namedTag(TAG_STRING, 'ip', nbtStr(ip)),
    namedTag(TAG_STRING, 'name', nbtStr(name)),
    Buffer.from([TAG_END]),
  ]);
  const count = Buffer.alloc(4);
  count.writeInt32BE(1);
  const listPayload = Buffer.concat([Buffer.from([TAG_COMPOUND]), count, entry]);
  return Buffer.concat([
    Buffer.from([TAG_COMPOUND]),
    nbtStr(''),
    namedTag(TAG_LIST, 'servers', listPayload),
    Buffer.from([TAG_END]),
  ]);
}

module.exports = {
  inviteInfo,
  resolvedMcVersion,
  generateMrpack,
  detectPublicIps,
  portForwardGuidance,
  buildServersDat,
};
