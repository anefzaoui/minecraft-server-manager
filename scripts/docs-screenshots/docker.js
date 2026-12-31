'use strict';

// A stand-in for the Docker daemon, for the documentation pictures. It answers
// what the panel asks about the sample servers (sample.js) over the same HTTP
// API, so the real panel code runs against it, and it starts nothing.

const http = require('node:http');
const { RULES, NUMBER_RULES, nameOf, encode } = require('../../src/services/gameRules');
const { SERVERS, OTHER_CONTAINER, GB, HOUR, containerId, consoleLines, makeRandom } = require('./sample');

const IMAGE_ID = `sha256:${'a1'.repeat(32)}`;
const HELPER_ID = 'f0'.repeat(32);
const NOT_A_COMMAND = 'Unknown or incomplete command, see below for error\n<--[HERE]';

/** Rules that aren't simply on, so the World Controls show a world somebody set up. */
const RULE_VALUES = {
  keepInventory: true,
  mobGriefing: false,
  doInsomnia: false,
  doImmediateRespawn: false,
  doLimitedCrafting: false,
  universalAnger: false,
  reducedDebugInfo: false,
  allowFireTicksAwayFromPlayer: false,
  tntExplosionDropDecay: false,
  lavaSourceConversion: false,
  playersSleepingPercentage: 30,
  randomTickSpeed: 3,
  spawnRadius: 10,
  maxEntityCramming: 24,
};

/** One piece of output the way Docker frames it: which stream, how long, the bytes. */
function frame(text) {
  const body = Buffer.from(text, 'utf8');
  const head = Buffer.alloc(8);
  head[0] = 1;
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

/** What the game answers to a console command. */
function answer(server, words) {
  const paper = server.type === 'PAPER';
  const line = words.join(' ');
  if (line === 'list') {
    return `There are ${server.online.length} of a max of ${server.max} players online: ${server.online.join(', ')}`;
  }
  if (line === 'tps' && paper) return 'TPS from last 1m, 5m, 15m: 20.0, 19.98, 19.99';
  if (line === 'mspt' && paper) {
    return `Server tick times (avg/min/max) from last 5s, 10s, 1m:\n${server.mspt}/12.1/38.0, ${server.mspt}/11.8/40.2, ${server.mspt}/11.5/44.7`;
  }
  if (line === 'spark tps' && !paper) {
    return `TPS from last 5s, 10s, 1m, 5m, 15m:\n 20.0, 20.0, 20.0, 19.97, 19.98`;
  }
  if (words[0] === 'time' && words[1] === 'query') {
    if (words[2] === 'gametime') return 'The time is 9984000';
    if (server.era === 'new' && words[2] === 'day') return 'Timeline minecraft:day is at 4300 tick(s)';
    if (server.era === 'old' && words[2] === 'daytime') return 'The time is 4300';
    return NOT_A_COMMAND;
  }
  if (line === 'difficulty') return 'The difficulty is Normal';
  if (words[0] === 'gamerule' && words.length === 2) {
    const rule = Object.keys(RULES).find((key) => nameOf(key, server.era) === words[1]);
    if (!rule) return NOT_A_COMMAND;
    const value = RULE_VALUES[rule] ?? (NUMBER_RULES.includes(rule) ? 0 : true);
    return `Gamerule ${words[1]} is currently set to: ${encode(rule, server.era, value)}`;
  }
  return NOT_A_COMMAND;
}

/** One sample of `docker stats`. The numbers move a little, like a real server's. */
function statsOf(server, seconds, random) {
  const cores = server.cpus || 4;
  const wobble = (by) => 1 + (random.next() - 0.5) * by;
  const system = 4e9 * 60 * (1000 + seconds);
  const used = (server.cpu / 100) * 4e9 * wobble(0.5);
  const usage = 1e12 + seconds * 1e9;
  return {
    read: new Date().toISOString(),
    cpu_stats: { cpu_usage: { total_usage: usage + used }, system_cpu_usage: system + 4e9 * cores, online_cpus: cores },
    precpu_stats: { cpu_usage: { total_usage: usage }, system_cpu_usage: system, online_cpus: cores },
    memory_stats: {
      usage: Math.round(server.memMb * 1024 * 1024 * wobble(0.02)),
      limit: server.limitMb * 1024 * 1024,
      stats: { inactive_file: 0 },
    },
    networks: { eth0: { rx_bytes: 8.1e8 + seconds * 21_000, tx_bytes: 5.4e9 + seconds * 190_000 } },
  };
}

function inspectSample(server, now) {
  const up = server.status === 'running';
  const ended = now - (server.downMs || 0);
  const ports = { '25565/tcp': [{ HostIp: '', HostPort: String(server.port) }] };
  if (server.bedrock) ports['19132/udp'] = [{ HostIp: '', HostPort: String(server.bedrock) }];
  return {
    Id: containerId(server.id),
    Name: `/msm-${server.id}`,
    Image: IMAGE_ID,
    Created: new Date(now - server.createdDaysAgo * 24 * HOUR).toISOString(),
    State: {
      Status: up ? 'running' : 'exited',
      Running: up,
      ExitCode: server.status === 'crashed' ? 1 : 0,
      OOMKilled: false,
      StartedAt: new Date(up ? now - server.upMs : ended - 6 * HOUR).toISOString(),
      FinishedAt: up ? '0001-01-01T00:00:00Z' : new Date(ended).toISOString(),
      ...(up ? { Health: { Status: 'healthy' } } : {}),
    },
    Config: { Image: 'itzg/minecraft-server:java25', Env: [], Labels: { 'msm.id': server.id, 'msm.managed': 'true' } },
    HostConfig: { PortBindings: ports },
    NetworkSettings: { Ports: ports, Networks: {} },
    Mounts: [],
  };
}

function inspectOther(now) {
  const ports = { '25565/tcp': [{ HostIp: '', HostPort: String(OTHER_CONTAINER.port) }] };
  return {
    Id: OTHER_CONTAINER.id,
    Name: `/${OTHER_CONTAINER.name}`,
    Image: IMAGE_ID,
    Created: new Date(now - 400 * 24 * HOUR).toISOString(),
    State: {
      Status: 'running',
      Running: true,
      ExitCode: 0,
      StartedAt: new Date(now - 90 * HOUR).toISOString(),
      FinishedAt: '0001-01-01T00:00:00Z',
      Health: { Status: 'healthy' },
    },
    Config: { Image: 'itzg/minecraft-server:java21', Env: OTHER_CONTAINER.env, Labels: {} },
    HostConfig: { PortBindings: ports, RestartPolicy: { Name: 'unless-stopped' }, Memory: 6 * GB, NanoCpus: 0 },
    NetworkSettings: { Ports: ports, Networks: { bridge: {} } },
    Mounts: [{ Type: 'volume', Name: 'family-survival', Destination: '/data', RW: true }],
  };
}

/**
 * Start the stand-in on a free port of this machine.
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 */
async function startDocker() {
  const began = Date.now();
  const random = makeRandom(7);
  const samples = Object.values(SERVERS);
  const byRef = new Map(
    samples.flatMap((s) => [
      [containerId(s.id), s],
      [`msm-${s.id}`, s],
    ])
  );
  /** Commands under way: id -> what it prints and how it ended. */
  const execs = new Map();
  let execCount = 0;

  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(String(req.url), 'http://docker');
    const path = url.pathname.replace(/^\/v[\d.]+/, '');
    const json = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(value === undefined ? '' : JSON.stringify(value));
    };
    const missing = () => json(404, { message: 'Not in the stand-in.' });
    const now = Date.now();

    if (path === '/_ping') return res.end('OK');
    if (path === '/version') return json(200, { Version: '29.1.3', ApiVersion: '1.52', Os: 'linux', Components: [] });
    if (path === '/info') {
      return json(200, { OperatingSystem: 'Ubuntu 24.04 LTS', OSType: 'linux', NCPU: 8, MemTotal: 32 * GB });
    }
    if (path === '/events') return void res.writeHead(200).flushHeaders(); // stays open, and nothing ever happens
    if (path === '/networks')
      return json(200, [{ Id: 'b'.repeat(64), Name: 'bridge', Driver: 'bridge', Scope: 'local' }]);
    if (/^\/images\/.+\/json$/.test(path)) {
      return json(200, { Id: IMAGE_ID, Config: { Env: [], Labels: {} }, RepoTags: [], RepoDigests: [] });
    }
    if (path === '/containers/json') {
      const labels = JSON.parse(url.searchParams.get('filters') || '{}').label || [];
      const all = [...samples.map((s) => inspectSample(s, now)), inspectOther(now)];
      return json(
        200,
        all
          .filter((c) => url.searchParams.get('all') || c.State.Running)
          .filter((c) => labels.every((l) => `${l.split('=')[0]}=${c.Config.Labels[l.split('=')[0]]}` === l))
          .map((c) => ({
            Id: c.Id,
            Names: [c.Name],
            Image: c.Config.Image,
            ImageID: c.Image,
            Labels: c.Config.Labels,
            State: c.State.Status,
            Ports: [],
          }))
      );
    }
    if (path === '/containers/create') return json(201, { Id: HELPER_ID, Warnings: [] }); // measures a data folder

    const exec = /^\/exec\/(\w+)\/(start|json)$/.exec(path);
    if (exec) {
      const run = execs.get(exec[1]);
      if (!run) return missing();
      if (exec[2] === 'json') return json(200, { Running: false, ExitCode: 0 });
      res.writeHead(200, { 'Content-Type': 'application/vnd.docker.raw-stream' });
      return res.end(frame(`${run}\n`));
    }

    const [, ref, what] = /^\/containers\/([^/]+)(?:\/(\w+))?$/.exec(path) || [];
    if (!ref) return missing();
    if (ref === HELPER_ID) {
      if (what === 'logs') return res.end(`${Math.round(OTHER_CONTAINER.bytes / 1024)}\t/data\r\n`);
      return json(what === 'wait' ? 200 : 204, what === 'wait' ? { StatusCode: 0 } : undefined);
    }
    if (ref === OTHER_CONTAINER.id) return what === 'json' ? json(200, inspectOther(now)) : missing();
    const sample = byRef.get(ref);
    if (!sample) return json(404, { message: 'No such container.' });
    const up = sample.status === 'running';

    if (what === 'json') return json(200, inspectSample(sample, now));
    if (what === 'exec') {
      if (!up) return json(409, { message: 'The container is not running.' });
      const words = JSON.parse(body).Cmd.filter((w) => w !== 'rcon-cli' && w !== '--');
      const id = `exec${++execCount}`;
      execs.set(id, answer(sample, words));
      return json(201, { Id: id });
    }
    if (what === 'stats') {
      if (!up) return json(409, { message: 'The container is not running.' });
      const next = () => statsOf(sample, Math.round((Date.now() - began) / 1000), random);
      if (url.searchParams.get('stream') === 'false') return json(200, next());
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const send = () => res.write(`${JSON.stringify(next())}\n`);
      send();
      const timer = setInterval(send, 1000);
      return void res.on('close', () => clearInterval(timer));
    }
    if (what === 'logs') {
      const since = Number(url.searchParams.get('since') || 0) * 1000;
      const tail = Number(url.searchParams.get('tail'));
      const stamps = /^(1|true)$/.test(url.searchParams.get('timestamps') || '');
      const lines = consoleLines(sample, began).filter(([at]) => at >= since);
      res.writeHead(200, { 'Content-Type': 'application/vnd.docker.raw-stream' });
      for (const [at, text] of tail >= 0 ? lines.slice(lines.length - Math.min(tail, lines.length)) : lines) {
        res.write(frame(`${stamps ? `${new Date(at).toISOString()} ` : ''}${text}\n`));
      }
      if (up && /^(1|true)$/.test(url.searchParams.get('follow') || '')) return; // more could come
      return res.end();
    }
    return json(409, { message: 'The stand-in for Docker does not start or stop anything.' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    url: `tcp://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
}

module.exports = { startDocker };
