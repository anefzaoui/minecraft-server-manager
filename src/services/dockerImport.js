// @ts-nocheck - dynamic Docker interop; not yet under checkJs (incremental typing).
'use strict';

// Bring in a Minecraft server that already runs in Docker (#159): find the
// containers on this host that run the server image and aren't the panel's, say
// what a copy would take over and what it can't, then copy.
//
// Copy, never move. The original container is only ever stopped (after the
// admin agreed) and started again; its files are read and nothing else. The
// copy is built up in a folder of its own and becomes a server in one step at
// the end, so a cancel or a failure leaves nothing behind.

const fsp = require('node:fs/promises');
const path = require('node:path');
const { nanoid } = require('nanoid');
const db = require('../db');
const config = require('../config');
const catalog = require('../config/field-catalog');
const docker = require('../docker/otherContainers');
const networks = require('../docker/networks');
const indexer = require('../storage/indexer');
const { dataPath } = require('../storage/pathGuard');
const { recordEvent } = require('../events');
const { serializeError } = require('../utils/logSanitize');
const { usableForBedrock } = require('../utils/bedrockPort');
const { extractTarStream, SKIP } = require('../utils/tarStream');
const { MAX_EXTRACT_BYTES } = require('../utils/zip');
const { containerLimitFor } = require('../utils/memoryRoom');
const httpError = require('../utils/httpError');
const orNone = require('../utils/orNone');
const { parseMemMb } = require('./jvm');
const { unpinnedPackSelectors } = require('./packPins');
const { holdsSecret } = require('./wizardDefaults');
const ports = require('./ports');
const servers = require('./servers');
const settings = require('./settings');
const tasks = require('./tasks');
const { decode } = require('../storage/serverProperties');
const { withValue } = require('../utils/javaProperties');
const logger = require('../logger')(path.basename(__filename));

const GB = 1024 ** 3;
const GAME = 25565;
const RCON = 25575;
const BEDROCK = 19132;
/** Room that stays free on the disk next to the copy. */
const SPARE_BYTES = 512 * 1024 ** 2;
/**
 * What is left to undo of a copy that did not end well, also after a crash:
 * { containerId, name, startAgain, restart, stage, serverId, tries }.
 * restart: the original has to be started; startAgain: the person wants it to
 * run next to the copy; stage: the folder the files are copied into; serverId:
 * the new server, from before it exists until it is complete.
 */
const STATE_KEY = 'docker_import_state';
const timing = { lookAgainMs: 1500, retryMs: 30_000 };
/** An original that ends right after its start is started this often, then only watched. */
const MAX_TRIES = 3;

const sizeText = (bytes) =>
  bytes >= GB ? `${(bytes / GB).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;

// ---------------------------------------------------------------------------
// Which containers

/** "docker.io/itzg/minecraft-server:java21@sha256:…" → { repo, tag } */
function parseImage(ref) {
  const plain = String(ref || '').split('@')[0];
  const colon = plain.lastIndexOf(':');
  const hasTag = colon > plain.lastIndexOf('/');
  const repo = (hasTag ? plain.slice(0, colon) : plain).replace(/^(index\.)?docker\.io\//, '');
  return { repo, tag: hasTag ? plain.slice(colon + 1) : '' };
}

const isServerImage = (ref) =>
  ['itzg/minecraft-server', 'ghcr.io/itzg/minecraft-server', parseImage(config.mcImageRepo).repo].includes(
    parseImage(ref).repo
  );

/** The image name a container was made from: Docker lists a bare id once the tag moved on to a newer image. */
const imageName = (info) => info.Config.Image || '';

function ownContainerIds() {
  return new Set(db.all('SELECT container_id FROM servers WHERE container_id IS NOT NULL').map((r) => r.container_id));
}

/** Docker's "not found" in words. Docker not answering at all is the route's error handler's to say. */
async function dockerCall(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err.statusCode === 404) throw httpError(404, 'That container is gone. Reload the list.');
    throw err;
  }
}

/** Inspect one container, or 404 unless it is one this page may touch. */
async function inspectCandidate(id) {
  const info = await dockerCall(() => docker.inspect(id));
  if (docker.isOurs(info.Config.Labels) || ownContainerIds().has(info.Id) || !isServerImage(imageName(info))) {
    throw httpError(404, 'That container is not a Minecraft server the panel can bring in.');
  }
  return info;
}

const displayName = (info) => String(info.Name || '').replace(/^\//, '') || info.Id.slice(0, 12);
const envOf = (list) =>
  Object.fromEntries((list || []).map((line) => [line.split('=')[0], line.split('=').slice(1).join('=')]));

/** @returns the containers that can be looked at, running ones first */
async function list() {
  const own = ownContainerIds();
  const rows = await dockerCall(() => docker.list());
  const maybe = rows.filter(
    (c) => !own.has(c.Id) && (isServerImage(c.Image) || /^(sha256:)?[0-9a-f]{12,64}$/.test(c.Image))
  );
  const out = [];
  for (const row of maybe) {
    try {
      const info = await inspectCandidate(row.Id);
      const env = envOf(info.Config.Env);
      const { type } = typeOf(env);
      out.push({
        id: info.Id,
        name: displayName(info),
        image: imageName(info),
        running: Boolean(info.State.Running),
        type: typeLabel(type),
        version: env.VERSION || 'LATEST',
        port: publishedPorts(info, env).game,
        composeProject: info.Config.Labels?.['com.docker.compose.project'] || null,
      });
    } catch (err) {
      if (err.status !== 404) throw err; // removed since it was listed, or not this image
    }
  }
  return out.sort((a, b) => Number(b.running) - Number(a.running) || a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// What a copy takes over

const TYPES = catalog.getField('env', 'TYPE').options;
const typeLabel = (type) => TYPES.find((o) => o.value === type)?.label || type;

function typeOf(env) {
  const platform = String(env.MODPACK_PLATFORM || env.MOD_PLATFORM || '').toUpperCase();
  const plain = String(env.TYPE || 'VANILLA').toUpperCase();
  const type = platform && plain === 'VANILLA' ? platform : plain;
  return { type: type === 'FTB' ? 'CURSEFORGE' : type };
}

/** Which host port leads to which port inside: the game's, Bedrock's, and the others. */
function publishedPorts(info, env) {
  const inside = Number(env.SERVER_PORT) || GAME;
  const rcon = Number(env.RCON_PORT) || RCON;
  const lost = [];
  const out = { game: null, bedrock: null, extras: [], rcon: null, local: [], lost };
  if (info.HostConfig.NetworkMode === 'host') return { ...out, game: inside };
  // While it runs, Docker also knows the ports it picked itself.
  const actual = info.State.Running ? info.NetworkSettings?.Ports : null;
  for (const [key, asked] of Object.entries(info.HostConfig.PortBindings || {})) {
    const [number, protocol] = key.split('/');
    const container = Number(number);
    const bindings = (actual?.[key] || asked || []).filter((b) => Number(b.HostPort));
    const hosts = [...new Set(bindings.map((b) => Number(b.HostPort)))];
    if (!hosts.length) continue;
    const [host] = hosts;
    if (container !== rcon && bindings.some((b) => ['127.0.0.1', '::1'].includes(b.HostIp))) out.local.push(host);
    if (container === rcon && protocol === 'tcp') out.rcon = host;
    else if (container === inside) out.game = protocol === 'tcp' || !out.game ? host : out.game;
    else if (container === BEDROCK && usableForBedrock(host))
      out.bedrock = protocol === 'udp' || !out.bedrock ? host : out.bedrock;
    else if (!['tcp', 'udp'].includes(protocol) || host < 1024 || [GAME, RCON].includes(container)) {
      lost.push(`Port ${host} (${protocol.toUpperCase()}). The panel can't publish it.`);
    } else out.extras.push({ hostPort: host, containerPort: container, protocol });
    for (const more of hosts.slice(1)) lost.push(`Port ${more}. It leads to the same place as port ${host}.`);
  }
  return out;
}

/**
 * The ports of the copy, twice: the original's own, for when it stays stopped,
 * and free ones, for when both run.
 */
async function portChoices(info, published) {
  const except = { exceptContainerId: info.Id };
  const claimed = ports.dbPortsInUse();
  // The original's ports are its own while it runs; they are free once it is stopped.
  const canKeep = async (port, protocols) =>
    !claimed.has(port) && (info.State.Running || (await ports.isPortFree(port, { protocols, ...except })));
  const gameFits = async (port) =>
    port &&
    port >= 1024 &&
    port + config.ports.rconOffset <= 65535 &&
    (await canKeep(port, ports.BOTH)) &&
    (port + config.ports.rconOffset === published.rcon ||
      (await ports.isPortFree(port + config.ports.rconOffset, except)));

  const taken = new Set();
  const claim = (port) => (taken.add(port), port);
  const next = async (from, protocols, fits = () => true) => {
    for (let port = from; port <= 65535; port += 1) {
      if (!taken.has(port) && fits(port) && (await ports.isPortFree(port, { protocols }))) return claim(port);
    }
    throw httpError(409, 'No free ports are available on this machine.');
  };
  const choose = async (keep) => {
    taken.clear();
    const keepsGame = keep && (await gameFits(published.game));
    const game = keepsGame
      ? published.game
      : (await ports.suggestPorts({ avoid: new Set(published.extras.map((p) => p.hostPort)) })).game;
    claim(game);
    claim(game + config.ports.rconOffset);
    let bedrock = null;
    if (published.bedrock) {
      bedrock =
        keep && (await canKeep(published.bedrock, ports.BOTH))
          ? claim(published.bedrock)
          : await next(config.ports.bedrockStart, ports.BOTH, usableForBedrock);
    }
    // A number published on TCP and on UDP is one port to whoever uses it, so both get the same new number.
    const moved = new Map();
    for (const was of new Set(published.extras.map((p) => p.hostPort))) {
      const protocols = published.extras.filter((p) => p.hostPort === was).map((p) => p.protocol);
      const same = keep && !taken.has(was) && (await canKeep(was, protocols));
      moved.set(was, same ? claim(was) : await next(was + 1, protocols));
    }
    const extras = published.extras.map((p) => ({ ...p, hostPort: moved.get(p.hostPort), was: p.hostPort }));
    return { game, bedrock, extras };
  };
  return { keep: await choose(true), other: await choose(false) };
}

/** Handled by the panel itself or taken over in another form, so never listed as lost. */
const PANEL_ENV = new Set(
  'TYPE VERSION EULA MEMORY MAX_MEMORY UID GID ENABLE_RCON RCON_PASSWORD RCON_PASSWORD_FILE RCON_PORT SERVER_PORT QUERY_PORT CF_API_KEY CF_API_KEY_FILE MODPACK_PLATFORM MOD_PLATFORM OVERRIDE_SERVER_PROPERTIES SKIP_SERVER_PROPERTIES'.split(
    ' '
  )
);
/** The panel leaves these out of every server (servers.js assembleEnv), so a copy can't have them either. */
const REFUSED_ENV = {
  LOAD_ENV_FROM_FILE: 'It would overrule the settings in the panel.',
  LOAD_ENV_FROM_GENERIC_PACK: 'It would overrule the settings in the panel.',
  LOAD_ENV_FROM_ARCHIVE: 'It would overrule the settings in the panel.',
  REMOVE_OLD_MODS: 'It empties the mods folder on every start.',
  REMOVE_OLD_CONFIGS: 'It empties the config folder on every start.',
  SERVER_RUNNER: 'The panel needs the standard one to stop the server cleanly.',
};
const NUMBERED = {
  DIFFICULTY: ['peaceful', 'easy', 'normal', 'hard'],
  MODE: ['survival', 'creative', 'adventure', 'spectator'],
};
const isOff = (v) => /^(false|no|off|0)$/i.test(String(v ?? ''));
const isOn = (v) => /^(true|yes|on|1)$/i.test(String(v ?? ''));

/** Whether a value names a folder of the container or something in it (and not, say, an address with that path). */
const pointsInto = (value, folder) =>
  value.split(/[\s,;=]+/).some((word) => word === folder || word.startsWith(`${folder.replace(/\/$/, '')}/`));

/** The image takes more spellings than the panel's own controls show. */
function normalize(field, value) {
  if (field?.type === 'size-mb') return String(parseMemMb(value) || value);
  if (field?.type === 'boolean') return isOn(value) ? 'true' : isOff(value) ? 'false' : value;
  if (field?.options) {
    const known = field.options.find((o) => String(o.value).toLowerCase() === value.trim().toLowerCase());
    return known ? String(known.value) : NUMBERED[field.key]?.[value.trim()] || value;
  }
  return value;
}

function memoryOf(info, env) {
  const limitMb = Math.round((info.HostConfig.Memory || 0) / 1024 ** 2);
  const raw = env.MAX_MEMORY || (env.MEMORY ?? '1G');
  const percent = /^(\d+(?:\.\d+)?)%$/.exec(raw.trim());
  // The image's own default is 1 GB; an empty or relative value goes by the container's limit.
  let heapMb = parseMemMb(raw);
  if (!heapMb) heapMb = limitMb ? Math.round((limitMb * (percent ? Number(percent[1]) : 75)) / 100) : null;
  const guessed = !heapMb;
  heapMb = Math.min(262144, Math.max(512, heapMb || settings.getDefaults().heapMb));
  const containerMemoryMb = limitMb > heapMb ? limitMb : containerLimitFor(heapMb);
  const { NanoCpus, CpuQuota, CpuPeriod } = info.HostConfig;
  const cpus = NanoCpus ? NanoCpus / 1e9 : CpuQuota > 0 ? CpuQuota / (CpuPeriod || 100000) : 0;
  return { heapMb, containerMemoryMb, cpus: Math.min(128, Math.round(cpus * 100) / 100), limitMb, guessed };
}

const JAVA_TAGS = catalog.getField('panel', 'javaTag').options.map((o) => o.value);

/** The Java the copy runs on: a Java the original names, or for a modpack the one it has. '' = the panel picks. */
function javaOf(info, imageEnv, isPack) {
  const { tag } = parseImage(imageName(info));
  const named = /(?:^|-)(java\d+)(?:-|$)/.exec(tag)?.[1];
  const has = `java${/(\d+)/.exec(String(imageEnv.JAVA_VERSION || '').replace(/^(jdk-?|1\.)/, ''))?.[1]}`;
  const javaTag = [named, isPack ? has : null].find((t) => t && JAVA_TAGS.includes(t)) || '';
  return { javaTag, plain: !tag || tag === 'latest' || tag === javaTag, tag };
}

/** The version pin of a modpack that has none, from the list the image keeps of what it installed. */
async function installedPack(id, type, env) {
  const issues = unpinnedPackSelectors(type, env);
  const pins = {};
  let mcVersion = null;
  for (const [file, platform, key] of [
    ['.curseforge-manifest.json', 'curseforge', 'fileId'],
    ['.modrinth-modpack-manifest.json', 'modrinth', 'versionId'],
  ]) {
    const usesIt = platform === 'curseforge' ? env.CF_SLUG || env.CF_PAGE_URL : env.MODRINTH_MODPACK;
    if (!usesIt) continue;
    let manifest = null;
    try {
      manifest = JSON.parse((await docker.readFile(id, `/data/${file}`)) || 'null');
    } catch (err) {
      logger.debug('Could not read which modpack version a container has.', { platform, err: err.message });
    }
    mcVersion = manifest?.minecraftVersion || mcVersion;
    const issue = issues.find((i) => i.platform === platform);
    if (issue && manifest?.[key]) pins[issue.pinKey] = String(manifest[key]);
  }
  return { pins, mcVersion, open: issues.filter((i) => !pins[i.pinKey]) };
}

const dataMount = (info) => (info.Mounts || []).find((m) => m.Destination === '/data');
/** Docker names a volume nobody named with 64 hex digits, and deletes it together with its container. */
const isAnonymous = (mount) => mount?.Type === 'volume' && /^[0-9a-f]{64}$/.test(mount.Name || '');

/** Why stopping this container would do more than stop it. Asked for the preview, and again right before the stop. */
function stopBlockers(info) {
  const labels = info.Config.Labels || {};
  const out = [];
  if (info.State.Paused) out.push('The container is paused. Unpause it first.');
  // Minecraft doesn't listen while it loads: it would be killed after a while instead of stopping.
  if (info.State.Running && info.State.Health?.Status === 'starting') {
    out.push(
      "It is still starting, and a server that is starting can't be stopped cleanly. Wait until players can join."
    );
  }
  if (labels['com.docker.swarm.service.id'] || labels['io.kubernetes.pod.uid']) {
    out.push(
      'A cluster (Docker Swarm or Kubernetes) runs this container and would replace it as soon as it is stopped.'
    );
  }
  if (info.HostConfig.AutoRemove) {
    const data = dataMount(info);
    out.push(
      !data || isAnonymous(data)
        ? 'Docker deletes this container and its world as soon as it stops, because it was started with the option --rm. Don\'t stop it. Enter "save-off" and "save-all" in its console, copy the folder /data out of the running container, and start a new one on that copy without --rm.'
        : `Docker deletes this container as soon as it stops, because it was started with the option --rm. Its files stay in ${data.Type === 'volume' ? `the volume ${data.Name}` : data.Source}. Start a new container on them without --rm, then copy that one.`
    );
  }
  if (/^(SIG)?KILL$|^9$/i.test(info.Config.StopSignal || '')) {
    out.push('It is set up to be killed instead of stopped, so its world would not be saved.');
  }
  return out;
}

/** A program next to it that replaces containers by itself, or null. */
async function autoUpdater() {
  const all = await docker.list().catch(() => []);
  const found = all.find((c) => c.State === 'running' && /watchtower|ouroboros/i.test(c.Image || ''));
  return found ? String(found.Names?.[0] || found.Image).replace(/^\//, '') : null;
}

/** What to know about the original before it is stopped or deleted. */
async function warningsFor(info, ownStart) {
  const out = [];
  if (isAnonymous(dataMount(info))) {
    out.push(
      'Its world is in a volume without a name. Deleting this container can delete that volume and the world in it, so keep it until the copy runs well.'
    );
  }
  if (!info.State.Running && !docker.endedCleanly(info.State)) {
    out.push(
      `It did not stop cleanly the last time (exit code ${info.State.ExitCode}), so its world can be damaged or miss the last changes. Start it and stop it once more before you copy it.`
    );
  }
  if (info.State.Running && ownStart) {
    out.push(
      "It has its own start command. The panel can't see what that does when the container stops, so make sure it deletes nothing."
    );
  }
  const updater = await autoUpdater();
  if (updater) {
    out.push(
      `"${updater}" updates containers on this machine by itself and could replace this one while it is copied. Pause it until the copy is ready.`
    );
  }
  return out;
}

/**
 * Everything a copy of this container would be: the input for createServer,
 * and in words what comes along, what changes, what stays behind, and what
 * makes a copy impossible.
 */
async function plan(id) {
  const info = await inspectCandidate(id);
  const imageInfo = await dockerCall(() => docker.inspectImage(info.Image)).catch((err) => {
    if (err.status !== 404) throw err;
    return { Config: {} };
  });
  const imageEnv = envOf(imageInfo.Config.Env);
  const all = envOf(info.Config.Env);
  // Only what somebody set: the image's own variables come with the image.
  const own = Object.fromEntries(Object.entries(all).filter(([k, v]) => imageEnv[k] !== v));
  const labels = info.Config.Labels || {};
  const published = publishedPorts(info, all);
  const { type } = typeOf(all);
  const blockers = stopBlockers(info);
  const changes = config.ports.gameBindHost
    ? []
    : [
        ...published.local.map(
          (p) => `Port ${p} was only open to this machine. The copy's ports are open to your network.`
        ),
      ];
  const lost = [...published.lost];

  if (!TYPES.some((o) => o.value === type)) blockers.push(`The panel can't run servers of the type "${type}".`);

  // --- files
  const mounts = info.Mounts || [];
  const data = dataMount(info);
  if (!data) blockers.push('Its files are not in a volume or a folder of their own, so the panel cannot measure them.');
  const outside = mounts.filter((m) => m.Destination !== '/data' && !m.Destination.startsWith('/data/'));
  for (const m of outside) {
    lost.push(
      m.Type === 'bind'
        ? `The folder ${m.Destination} (from ${m.Source}). You can add it later under Advanced Docker Settings.`
        : `The folder ${m.Destination}${m.Name ? ` (from the volume ${m.Name})` : ''}.`
    );
  }

  // --- variables
  const env = {};
  const shown = [];
  let secretsShown = false;
  const keepsFile = isOff(own.OVERRIDE_SERVER_PROPERTIES) || isOn(own.SKIP_SERVER_PROPERTIES);
  if (keepsFile)
    changes.push(
      'Its server.properties file stays as it is, so settings that only stood in its variables are left out.'
    );
  for (const [key, raw] of Object.entries(own)) {
    if (PANEL_ENV.has(key)) continue;
    if (REFUSED_ENV[key]) {
      lost.push(`The variable ${key}. ${REFUSED_ENV[key]}`);
      continue;
    }
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key) || !raw.trim()) continue;
    const folder = outside.find((m) => pointsInto(raw, m.Destination));
    if (folder || /^\/run\/secrets\//.test(raw)) {
      lost.push(`The variable ${key}. It points to a file that is not copied.`);
      continue;
    }
    const field = catalog.getField('env', key);
    if (keepsFile && field?.prop) continue;
    env[key] = normalize(field, raw);
    const secret = holdsSecret(key, raw);
    secretsShown ||= secret;
    const option = field?.options?.find((o) => String(o.value) === env[key]);
    const value =
      field?.type === 'boolean' && /^(true|false)$/.test(env[key])
        ? isOn(env[key])
          ? 'On'
          : 'Off'
        : option?.label || env[key];
    shown.push({ key, label: field?.label || null, value: secret ? null : String(value).slice(0, 200) });
  }
  if (secretsShown)
    changes.push(
      'Passwords, keys, and private links in its variables are copied too. The panel does not encrypt them: everybody who can open the settings of the new server can read them there.'
    );

  // --- modpack, version, Java
  const pack = await installedPack(info.Id, type, env);
  Object.assign(env, pack.pins);
  if (Object.keys(pack.pins).length) {
    changes.push(
      'The modpack is locked to the version that is installed now. The original installs the newest one on every start.'
    );
  }
  for (const issue of pack.open) {
    blockers.push(
      `The modpack has no fixed version, and the panel can't tell which one is installed. Set ${issue.pinKey} on the original first.`
    );
  }
  const usesCurseforge =
    type === 'AUTO_CURSEFORGE' || ['CF_SLUG', 'CF_FILE_ID', 'CF_PAGE_URL', 'CURSEFORGE_FILES'].some((k) => env[k]);
  if (usesCurseforge) {
    if (!require('./apiKeys').getKey('curseforge'))
      blockers.push('CurseForge needs an API key. Add yours on the Settings page first.');
    else changes.push("Downloads from CurseForge use the panel's own API key.");
  }
  const isPack = Boolean(
    env.CF_SLUG || env.CF_PAGE_URL || env.MODRINTH_MODPACK || env.FTB_MODPACK_ID || type === 'GTNH'
  );
  const mcVersion = (isPack && pack.mcVersion) || (/^latest$/i.test(all.VERSION || 'LATEST') ? 'LATEST' : all.VERSION);
  if (!isPack && mcVersion === 'LATEST') {
    changes.push(
      'It follows the newest Minecraft version, like the original does, so its first start here can update the world.'
    );
  }
  const java = javaOf(info, imageEnv, isPack);
  if (!java.plain) {
    changes.push(
      `The image version "${java.tag}" becomes ${java.javaTag ? java.javaTag.replace('java', 'the current one for Java ') : 'the one the panel picks for the Minecraft version'}.`
    );
  }

  // --- everything around it
  const memory = memoryOf(info, all);
  if (parseMemMb(env.INIT_MEMORY) > memory.heapMb) delete env.INIT_MEMORY;
  if (memory.guessed) changes.push(`It names no fixed amount of memory, so the copy starts with ${memory.heapMb} MB.`);
  if (published.rcon) changes.push(`The panel uses its own RCON port and password, not port ${published.rcon}.`);
  if (labels['com.docker.compose.project']) {
    changes.push(
      `Docker Compose (project "${labels['com.docker.compose.project']}") keeps managing the original and doesn't know the copy.`
    );
  }
  const mode = info.HostConfig.NetworkMode;
  let networkName = null;
  const attached = Object.keys(info.NetworkSettings?.Networks || {}).filter(
    (n) => !['bridge', 'host', 'none', 'podman'].includes(n)
  );
  if (mode === 'host')
    changes.push(
      "The original uses this machine's network directly. The copy gets published ports instead, so tell the panel about every other port it needs."
    );
  const composeDefault = `${labels['com.docker.compose.project']}_default`;
  for (const name of attached) {
    if (!networkName && name !== composeDefault && !networks.RESERVED_NETWORKS.has(name)) networkName = name;
    else
      lost.push(`The Docker network ${name}. Containers in it can't reach the copy, and it can't reach them by name.`);
  }
  const imageLabels = imageInfo.Config.Labels || {};
  const extraLabels = Object.keys(labels).filter(
    (k) => imageLabels[k] !== labels[k] && !k.startsWith('com.docker.') && !k.startsWith('desktop.docker.')
  );
  if (extraLabels.length)
    lost.push(
      `Its labels (${extraLabels.slice(0, 3).join(', ')}${extraLabels.length > 3 ? ', …' : ''}). Tools like Traefik or a backup container go by them.`
    );
  const same = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);
  const ownStart =
    !same(info.Config.Entrypoint, imageInfo.Config.Entrypoint) || !same(info.Config.Cmd, imageInfo.Config.Cmd);
  if (ownStart) {
    lost.push('Its own start command. The copy starts the way the image does.');
  }
  const { Privileged, CapAdd, Devices, ExtraHosts, Dns } = info.HostConfig;
  if (Privileged || CapAdd?.length || Devices?.length)
    lost.push('Extra rights and devices it was given on this machine.');
  if (ExtraHosts?.length || Dns?.length) lost.push('Its own host names and DNS servers.');

  const restart = info.HostConfig.RestartPolicy?.Name || 'no';
  return {
    id: info.Id,
    name: displayName(info),
    running: Boolean(info.State.Running),
    // Docker itself starts such a container again after a reboot, on the ports the copy took over.
    startsByItself: restart === 'always',
    image: imageName(info),
    imageId: info.Image,
    typeLabel: typeLabel(type),
    source: data ? (data.Type === 'volume' ? `the volume ${data.Name}` : data.Source) : null,
    originalPort: published.game,
    settings: shown,
    changes,
    lost,
    blockers,
    warnings: await warningsFor(info, ownStart),
    memory,
    ports: blockers.length ? null : await portChoices(info, published),
    input: {
      type,
      mcVersion,
      javaTag: java.javaTag,
      env,
      heapMb: memory.heapMb,
      containerMemoryMb: memory.containerMemoryMb,
      cpus: memory.cpus,
      autoStart: ['always', 'unless-stopped'].includes(restart),
      ...(networkName ? { networkName } : {}),
    },
  };
}

/** The plan as the page shows it: no variable leaves here unmasked. */
async function preview(id) {
  const { input, imageId: _imageId, ...rest } = await plan(id);
  return {
    ...rest,
    version: input.mcVersion,
    java: input.javaTag,
    network: input.networkName || null,
    diskQuotaGb: settings.getDefaults().diskQuotaGb,
  };
}

/** How large the files are, and whether they fit. Can take a while on a big server. */
async function measure(id, { signal } = {}) {
  const info = await inspectCandidate(id);
  let bytes;
  try {
    bytes = await docker.dataSize(info.Id, info.Image, { signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    logger.warn('Could not measure the files of a container.', { err: serializeError(err, { includeStack: false }) });
    throw httpError(
      409,
      "The panel couldn't measure the server's files. Check that Docker is running, then try again."
    );
  }
  const { free } = await indexer.diskFree('servers');
  let problem = null;
  if (bytes > MAX_EXTRACT_BYTES) {
    problem = `The files take ${sizeText(bytes)}. The panel can copy up to ${Math.round(MAX_EXTRACT_BYTES / GB)} GB.`;
  } else if (bytes + SPARE_BYTES > free) {
    problem = `Not enough disk space. The copy needs ${sizeText(bytes + SPARE_BYTES)}, and ${sizeText(free)} is free.`;
  }
  return { bytes, free, problem };
}

// ---------------------------------------------------------------------------
// The copy

/** The one import that may run: { taskId, name, abort, cancellable } */
let current = null;

const running = () => current && { taskId: current.taskId, name: current.name };

/** Ask the running import to stop. It undoes what it did before its task ends. */
function cancel(taskId) {
  if (!current || current.taskId !== taskId) throw httpError(404, 'That copy is not running any more.');
  if (!current.cancellable) {
    throw httpError(
      409,
      'The files are copied already and the server is being made. Delete it afterwards if you do not want it.'
    );
  }
  current.abort.abort(new Error('cancelled'));
}

/**
 * Start copying a container into a new server; the caller follows the task.
 * @param {string} id
 * @param {{ name: string, startAgain: boolean, stopOriginal: boolean, portGame?: number, diskQuotaGb: number }} choice
 */
async function start(id, choice, { actor }) {
  if (current) throw httpError(409, `The panel is already copying "${current.name}". Wait until that is done.`);
  const left = settings.get(STATE_KEY);
  if (left) {
    throw httpError(
      409,
      left.restart
        ? `"${nameOf(left)}" from the last copy still waits to be started again. Start it, or choose to leave it stopped, before you copy another server.`
        : 'The panel is still deleting what an unfinished copy left behind. Try again in a minute.'
    );
  }
  // Taken before the first await, so two clicks can't both get through.
  const job = { taskId: null, name: choice.name, abort: new AbortController(), cancellable: true };
  current = job;
  try {
    const p = await plan(id);
    if (p.blockers.length) throw httpError(409, p.blockers.join(' '));
    if (p.running && !choice.stopOriginal) {
      throw httpError(409, `"${p.name}" is running. It has to be stopped while its files are copied.`);
    }
    const startAgain = p.running && choice.startAgain;
    const picked = startAgain ? p.ports.other : p.ports.keep;
    const portGame = choice.portGame || picked.game;
    if (startAgain && portGame === p.originalPort) {
      throw httpError(
        400,
        `Port ${portGame} belongs to the original, which starts again. Pick another port for the new server.`
      );
    }
    if (portGame !== picked.game) {
      const rcon = portGame + config.ports.rconOffset;
      const others = [picked.bedrock, ...picked.extras.map((e) => e.hostPort)];
      const free =
        !others.includes(portGame) &&
        !others.includes(rcon) &&
        (await ports.isPortFree(portGame, { protocols: ports.BOTH })) &&
        (await ports.isPortFree(rcon));
      if (!free) throw httpError(400, `Port ${portGame} or its RCON port ${rcon} is already in use. Pick another one.`);
    }
    job.taskId = tasks.run(`Copying ${p.name} into the panel…`, { actor, adminOnly: true }, async (t) => {
      try {
        return await run(t, p, { ...choice, startAgain, portGame, picked, signal: job.abort.signal, job, actor });
      } finally {
        current = null;
      }
    });
    return job.taskId;
  } catch (err) {
    current = null;
    throw err;
  }
}

/** Inspect the original in the middle of a copy: another program may have replaced it. */
async function lookAt(p) {
  try {
    return await docker.inspect(p.id);
  } catch (err) {
    if (err.statusCode !== 404) throw err;
    throw httpError(409, `Another program deleted or replaced "${p.name}" during the copy.`);
  }
}

const SKIP_WORDS = {
  [SKIP.LINK]: 'Links, because they could lead anywhere on this machine',
  [SKIP.SPECIAL]: 'Special files, such as pipes and devices',
  [SKIP.OUTSIDE]: 'Names that lead out of the server folder',
  [SKIP.NAME]: 'Names with a character the panel can\'t use in a file name, such as ":"',
  [SKIP.CASE]: 'Names that differ from another one only in capital letters, which are the same name on this disk',
};

/** What was left out, by reason: [{ why, count, names }] */
function skippedByReason(skipped) {
  return Object.entries(SKIP_WORDS)
    .map(([reason, why]) => {
      const names = skipped.filter((s) => s.reason === reason).map((s) => s.name);
      return { why, count: names.length, names: names.slice(0, 50) };
    })
    .filter((group) => group.count);
}

async function run(t, p, { name, startAgain, portGame, diskQuotaGb, picked, signal, job, actor }) {
  const stage = dataPath('servers', `.import-${nanoid(8)}`);
  let release = () => {};
  const state = {
    containerId: p.id,
    name: p.name,
    startAgain,
    restart: false,
    stage: path.basename(stage),
    serverId: null,
  };
  const remember = (changes) => settings.set(STATE_KEY, Object.assign(state, changes));
  try {
    t.step('Measuring the files…');
    const { bytes, problem } = await measure(p.id, { signal });
    if (problem) throw httpError(507, problem);
    if (diskQuotaGb && bytes > diskQuotaGb * GB) {
      throw httpError(
        409,
        `The files take ${sizeText(bytes)}, which is more than the disk quota of ${diskQuotaGb} GB. Raise the quota.`
      );
    }
    release = indexer.reserveDiskSpace(bytes);
    signal.throwIfAborted();

    // Measuring can take minutes. Somebody may have started it since the page
    // was opened, and files that change while they are read make a broken world.
    const now = await lookAt(p);
    const inTheWay = stopBlockers(now);
    if (inTheWay.length) throw httpError(409, inTheWay.join(' '));
    if (now.State.Running && !p.running) {
      throw httpError(409, `"${p.name}" was started in the meantime. Try again.`);
    }
    remember({ restart: Boolean(now.State.Running || startAgain) });
    if (now.State.Running) {
      t.step('Stopping the original and saving its world…');
      await docker.stop(p.id, { graceSeconds: docker.stopGrace(now) });
    }
    const { State: atRest } = await lookAt(p);
    if (atRest.Running) {
      throw httpError(409, `"${p.name}" is running again. Something on this machine starts it as soon as it stops.`);
    }
    signal.throwIfAborted();
    if (p.running && !docker.endedCleanly(atRest)) {
      throw httpError(
        409,
        `"${p.name}" did not stop cleanly (exit code ${atRest.ExitCode}), so its world may not be saved completely. Nothing was copied. Stop it yourself, check its log, and copy it while it is stopped.`
      );
    }

    t.step('Copying the files…');
    await fsp.mkdir(stage, { recursive: true });
    const { skipped, files } = await extractTarStream(await docker.archive(p.id, '/data'), stage, {
      maxBytes: MAX_EXTRACT_BYTES,
      signal,
      onProgress: (done) => t.progress(Math.min(done, bytes), bytes),
    });
    const { State: after } = await lookAt(p);
    if (after.Running || after.StartedAt !== atRest.StartedAt) {
      throw httpError(
        409,
        `"${p.name}" was started while its files were copied, so the copy could be broken. Try again.`
      );
    }
    await usePanelPorts(stage);
    signal.throwIfAborted();
    job.cancellable = false;

    let original = null;
    if (startAgain) {
      t.step('Starting the original again…');
      original = await startOriginal(p.id);
      if (original === 'runs') remember({ restart: false });
    }
    ports.clearPortCache();

    const server = await servers.createServer(
      {
        ...p.input,
        name,
        diskQuotaGb,
        portGame,
        ...(picked.bedrock ? { portBedrock: picked.bedrock } : {}),
        extraPorts: picked.extras.map(({ hostPort, containerPort, protocol }) => ({
          hostPort,
          containerPort,
          protocol,
        })),
      },
      {
        actor,
        filesFrom: stage,
        onServerId: (serverId) => remember({ serverId }),
        exceptContainerId: startAgain ? undefined : p.id,
        onProgress: (label) => t.step(label),
      }
    );
    // The copy is complete. All that can be left is an original that should run and doesn't.
    if (original === 'waits' || original === 'ended') {
      remember({ restart: true, stage: null, serverId: null });
      retryLater();
    } else settings.remove(STATE_KEY);
    const leftOut = skippedByReason(skipped);
    recordEvent({
      serverId: server.id,
      actor,
      type: 'created',
      summary: `Copied from the Docker container "${p.name}": ${files.toLocaleString('en-US')} files, ${sizeText(bytes)}${skipped.length ? `, ${skipped.length.toLocaleString('en-US')} left out` : ''}.`,
      details: { container: p.name, files, skipped: leftOut },
    });
    indexer.scheduleScan({ delayMs: 1000 });
    return { serverId: server.id, name, original, originalNote: originalText(original), skipped: leftOut };
  } catch (err) {
    const cancelled = signal.aborted && job.cancellable;
    t.step(cancelled ? 'Cancelling…' : 'Undoing the copy…');
    const { original, folderLeft } = await settle();
    const after = [
      folderLeft ? 'The panel is still deleting the half-made copy.' : 'Nothing was kept.',
      originalText(original),
    ]
      .filter(Boolean)
      .join(' ');
    if (cancelled) return { cancelled: true, message: `Cancelled. ${after}` };
    logger.warn('Copying a container into the panel failed.', { err: serializeError(err) });
    const why = err.status ? err.message : 'The copy did not finish because Docker or the disk had a problem.';
    throw httpError(err.status || 500, `${why} ${after}`);
  } finally {
    release();
  }
}

/**
 * The panel publishes the standard ports, and the image doesn't touch this file
 * when a variable for a port is missing, so another port in it would stay and
 * nobody could join.
 */
async function usePanelPorts(stage) {
  const file = path.join(stage, 'server.properties');
  const bytes = await fsp.readFile(file).catch((err) => orNone(err, 'server.properties'));
  if (bytes === null) return;
  const { text, encoding } = decode(bytes);
  let fixed = text;
  for (const [key, port] of [
    ['server-port', GAME],
    ['query.port', GAME],
    ['rcon.port', RCON],
  ])
    fixed = withValue(fixed, String(key), String(port), { add: false });
  if (fixed !== text) await fsp.writeFile(file, fixed, encoding);
}

// ---------------------------------------------------------------------------
// Undoing a copy that did not end well

const nameOf = (state) => state.name || state.containerId.slice(0, 12);

/**
 * Start the original and look whether it really runs.
 * @returns {Promise<'runs' | 'ended' | 'gone' | 'waits'>} ended: it started and stopped again at once;
 *   waits: it could not be started, or Docker doesn't answer
 */
async function startOriginal(id, { onlyLook = false } = {}) {
  try {
    if (!onlyLook) await docker.start(id);
    for (const wait of [0, timing.lookAgainMs]) {
      await new Promise((r) => setTimeout(r, wait));
      const { State } = await docker.inspect(id);
      if (!State.Running || State.Restarting) return 'ended';
    }
    return 'runs';
  } catch (err) {
    if (err.statusCode === 404) return 'gone';
    logger.warn('Could not start a container again after copying it.', {
      err: serializeError(err, { includeStack: false }),
    });
    return 'waits';
  }
}

const originalText = (original) =>
  ({
    runs: 'The original is running again.',
    ended: 'The original was started again but stopped right away. Look at its log.',
    gone: 'The original container is gone, because something else deleted or replaced it.',
    waits: "The original couldn't be started again yet. The panel keeps trying.",
  })[original] || '';

let settling = null;
let retryTimer = null;

/**
 * Undo what an unfinished copy left. Every part stands alone, so a folder that
 * can't be deleted never keeps the original from starting, and whatever is
 * still open afterwards is remembered and tried again. Never rejects.
 * @returns {Promise<{ original: string | null, folderLeft: boolean }>}
 */
function settle(options) {
  settling ??= settleOnce(options).finally(() => (settling = null));
  return settling;
}

async function settleOnce({ insist = false } = {}) {
  const left = settings.get(STATE_KEY);
  if (!left) return { original: null, folderLeft: false };
  const attempt = async (what, fn) => {
    try {
      await fn();
    } catch (err) {
      logger.warn('Could not undo a part of a copy that did not finish.', {
        what,
        err: serializeError(err, { includeStack: false }),
      });
    }
    settings.set(STATE_KEY, left);
  };

  // The new server first: it has the ports of the original.
  if (left.serverId) {
    await attempt('server', async () => {
      const row = db.get('SELECT container_id FROM servers WHERE id = ? AND deleted_at IS NULL', left.serverId);
      if (row?.container_id) {
        left.restart = Boolean(left.restart && left.startAgain); // it was complete, so it stays
      } else if (row) {
        await servers.deleteServer(left.serverId, { keepWorld: false, keepBackups: false });
      } else if (/^srv_[\w-]+$/.test(left.serverId)) {
        await deleteFolder(left.serverId);
      }
      left.serverId = null;
    });
  }
  let original = null;
  if (left.restart) {
    await attempt('original', async () => {
      const onlyLook = !insist && (left.tries || 0) >= MAX_TRIES;
      original = await startOriginal(left.containerId, { onlyLook });
      if (original === 'ended' && !onlyLook) left.tries = (left.tries || 0) + 1;
      if (original === 'runs' || original === 'gone') left.restart = false;
    });
  }
  if (left.stage) {
    await attempt('folder', async () => {
      if (/^\.import-[\w-]+$/.test(left.stage)) await deleteFolder(left.stage);
      left.stage = null;
    });
  }

  if (left.serverId || left.restart || left.stage) retryLater();
  else {
    settings.remove(STATE_KEY);
    logger.info('Undid a copy of a container that did not finish.', { original });
  }
  return { original, folderLeft: Boolean(left.stage || left.serverId) };
}

const deleteFolder = (name) =>
  fsp.rm(dataPath('servers', name), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

function retryLater() {
  clearTimeout(retryTimer);
  // While a copy runs, the state is that copy's: undoing it would start the original in the middle.
  retryTimer = setTimeout(() => current || settle(), timing.retryMs);
  retryTimer.unref();
}

/** After a crash in the middle of a copy, or a restart while something was still open. */
const recoverInterrupted = async () => void (await settle());

/** The original that still has to be started, for the notice admins see: { name, text } or null. */
function waiting() {
  const left = settings.get(STATE_KEY);
  if (!left?.restart || current) return null;
  const text =
    (left.tries || 0) >= MAX_TRIES
      ? 'The panel stopped it to copy it, and now it stops right after every start. Look at its log in Docker.'
      : "The panel stopped it to copy it and couldn't start it again yet. It keeps trying.";
  return { name: nameOf(left), text };
}

/** Try right now to start the original that waits. */
async function startWaiting() {
  await settling;
  if (!waiting()) throw httpError(404, 'No server is waiting to be started any more.');
  const { original } = await settle({ insist: true });
  return { original, note: originalText(original) };
}

/** The person takes care of the original themselves: stop trying to start it. */
async function leaveStopped() {
  await settling;
  const left = settings.get(STATE_KEY);
  if (!waiting()) throw httpError(404, 'No server is waiting to be started any more.');
  settings.set(STATE_KEY, { ...left, restart: false });
  await settle();
}

/** Whether this server is the unfinished half of a copy, which must not be started on boot. */
const isHalfMade = (serverId) => settings.get(STATE_KEY)?.serverId === serverId;

module.exports = {
  list,
  preview,
  measure,
  start,
  cancel,
  running,
  recoverInterrupted,
  waiting,
  startWaiting,
  leaveStopped,
  isHalfMade,
  timing,
  parseImage,
  isServerImage,
  plan,
};
