'use strict';

// Bring in a server that already runs in Docker (#159), without a daemon: what
// is offered, what the preview says, and that every way out of a copy (done,
// cancelled, failed, a crash) leaves the original as it was and nothing half-made.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { PassThrough, Readable } = require('node:stream');
const tar = require('tar');
const app = require('./helpers/app');
const db = require('../src/db');
const docker = require('../src/docker/otherContainers');
const containers = require('../src/docker/containers');
const images = require('../src/docker/images');
const ports = require('../src/services/ports');
const servers = require('../src/services/servers');
const settings = require('../src/services/settings');
const indexer = require('../src/storage/indexer');
const dockerImport = require('../src/services/dockerImport');
const { dataPath } = require('../src/storage/pathGuard');
const { extractTarStream } = require('../src/utils/tarStream');

const STATE = 'docker_import_state';

const IMAGE_ENV = [
  'PATH=/usr/bin',
  'JAVA_VERSION=jdk-21.0.13+2',
  'TYPE=VANILLA',
  'VERSION=LATEST',
  'EULA=',
  'UID=1000',
  'GID=1000',
];
const hex = (n) => String(n).padStart(64, 'a');

/** A container as Docker's inspect answers it. */
function container(
  n,
  {
    name = `mc-${n}`,
    env = [],
    labels = {},
    image = 'itzg/minecraft-server:latest',
    running = false,
    host = {},
    mounts,
    networks = { bridge: {} },
  } = {}
) {
  return {
    Id: hex(n),
    Name: `/${name}`,
    Image: 'sha256:img',
    State: { Running: running, Paused: false, ExitCode: 0 },
    Config: {
      Image: image,
      Labels: labels,
      Env: [...IMAGE_ENV.filter((l) => !env.some((e) => e.split('=')[0] === l.split('=')[0])), 'EULA=TRUE', ...env],
      Entrypoint: ['/start'],
      Cmd: null,
    },
    HostConfig: {
      NetworkMode: 'bridge',
      PortBindings: { '25565/tcp': [{ HostIp: '', HostPort: '25570' }] },
      Memory: 0,
      RestartPolicy: { Name: 'no' },
      ...host,
    },
    NetworkSettings: { Networks: networks, Ports: {} },
    Mounts: mounts || [{ Type: 'volume', Name: 'mc-data', Destination: '/data' }],
  };
}

/** A tar stream like Docker's archive endpoint gives for /data. Entries: [name, content | null, header fields] */
function archiveOf(entries, { cutAt } = {}) {
  const blocks = [];
  for (const [name, content, more = {}] of [['data/', null], ...entries]) {
    const body = Buffer.isBuffer(content) ? content : Buffer.from(content ?? '');
    const header = new tar.Header({
      path: name,
      mode: 0o644,
      uid: 1000,
      gid: 1000,
      size: body.length,
      mtime: new Date(0),
      type: content === null ? 'Directory' : 'File',
      ...more,
    });
    header.encode();
    blocks.push(header.block, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  const all = Buffer.concat(blocks);
  return Readable.from([cutAt ? all.subarray(0, cutAt) : all], { objectMode: false });
}
const FILES = [
  ['data/server.properties', 'server-port=25600\nquery.port=25601\nrcon.port=25999\nmotd=Hello\n'],
  ['data/world/', null],
  ['data/world/level.dat', 'level'],
];

let world; // id -> inspect answer
let calls;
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
const get = (path, as = cookie) => app.req('GET', `/api/docker-import${path}`, { cookie: as });
const post = (path, body, as = cookie) => app.req('POST', `/api/docker-import${path}`, { cookie: as, body });
async function finished(taskId) {
  for (let i = 0; i < 3000; i += 1) {
    const { task } = (await app.req('GET', `/api/tasks/${taskId}`, { cookie })).json;
    if (task.state !== 'running') return task;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('The copy did not end.');
}
const copy = (n, body = {}) =>
  post(`/${hex(n)}`, { name: 'Copied', stopOriginal: true, startAgain: false, diskQuotaGb: 10, ...body });
const serverFolders = () => fs.readdirSync(dataPath('servers'));
const serverCount = () => db.get('SELECT COUNT(*) AS n FROM servers WHERE deleted_at IS NULL').n;

test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
  operatorCookie = await login('dioperator', 'operator');
  viewerCookie = await login('diviewer', 'viewer');
  images.ensureImage = images.ensureRecentImage = async () => {};
  ports.probe = async () => true;
  fs.mkdirSync(dataPath('servers'), { recursive: true }); // made on boot in the real panel
  containers.removeContainer = async () => {};
});

test.beforeEach(() => {
  settings.remove(STATE);
  Object.assign(dockerImport.timing, { lookAgainMs: 5, retryMs: 3_600_000 });
  world = new Map();
  calls = [];
  const known = (id) => {
    if (!world.has(id)) throw Object.assign(new Error('no such container'), { statusCode: 404 });
    return world.get(id);
  };
  docker.list = async () =>
    [...world.values()]
      .filter((c) => !docker.isOurs(c.Config.Labels))
      .map((c) => ({
        Id: c.Id,
        Names: [c.Name],
        State: c.State.Running ? 'running' : 'exited',
        Image: c.listedAs || c.Config.Image,
        Labels: c.Config.Labels,
      }));
  docker.inspect = async (id) => structuredClone(known(id));
  docker.inspectImage = async () => ({
    Config: { Env: IMAGE_ENV, Labels: { 'org.opencontainers.image.title': 'x' }, Entrypoint: ['/start'], Cmd: null },
  });
  docker.stop = async (id) => (calls.push('stop'), (known(id).State.Running = false));
  docker.start = async (id) => (calls.push('start'), (known(id).State.Running = true));
  docker.dataSize = async () => 5000;
  docker.archive = async () => archiveOf(FILES);
  docker.readFile = async () => null;
  // What other containers publish, as the daemon would answer.
  containers.publishedHostPorts = async ({ exceptContainerId } = {}) =>
    new Set(
      [...world.values()]
        .filter((c) => c.Id !== exceptContainerId)
        .flatMap((c) =>
          Object.values(c.HostConfig.PortBindings)
            .flat()
            .map((b) => Number(b.HostPort))
        )
    );
  containers.createContainer = async (spec) => (calls.push(['create', spec]), `made-${spec.serverId}`);
  ports.clearPortCache();
});

test.after(async () => {
  const scheduler = require('../src/services/scheduler');
  for (const s of scheduler.listSchedules()) scheduler.deleteSchedule(s.id, { actor: 'test' });
  await app.stop();
});

const add = (n, options) => world.set(hex(n), container(n, options)).get(hex(n));

test('only admins see the page, the list, and the containers, and only they can copy or cancel', async () => {
  add(1);
  for (const c of [operatorCookie, viewerCookie]) {
    assert.equal((await app.req('GET', '/servers/import', { cookie: c })).status, 403);
    for (const path of ['', `/${hex(1)}`, `/${hex(1)}/size`]) assert.equal((await get(path, c)).status, 403, path);
    assert.equal((await post(`/${hex(1)}`, { name: 'x', diskQuotaGb: 1 }, c)).status, 403);
    assert.equal((await post('/cancel', { taskId: 'x' }, c)).status, 403);
    assert.doesNotMatch((await app.req('GET', '/servers/new', { cookie: c })).text, /\/servers\/import/);
  }
  assert.equal((await app.req('GET', '/servers/import', { cookie })).status, 200);
  assert.match((await app.req('GET', '/servers/new', { cookie })).text, /href="\/servers\/import"/);
  assert.deepEqual(calls, []);
});

test("lists containers of this image only, and never the panel's own", async () => {
  add(1, { name: 'plain' });
  add(2, { name: 'tagged', image: 'docker.io/itzg/minecraft-server:java21', running: true });
  add(3, { name: 'moved-tag' }).listedAs = 'sha256:0123456789abcdef0123';
  add(4, { image: 'itzg/minecraft-server-proxy' });
  add(5, { image: 'someone/itzg/minecraft-server' });
  add(6, { image: 'postgres:17' });
  add(7, { labels: { 'msm.id': 'srv_other' } });
  add(8, { labels: { 'msm.managed': 'true' } });
  add(9, { name: 'panel-row' });
  db.run('UPDATE servers SET container_id = ? WHERE id = ?', hex(9), app.seedServer('srv_di_own'));
  const r = await get('');
  assert.deepEqual(
    r.json.containers.map((c) => c.name),
    ['tagged', 'moved-tag', 'plain']
  );
  // Knowing the id of another container doesn't help either.
  for (const n of [4, 5, 6, 7, 8, 9]) {
    assert.equal((await get(`/${hex(n)}`)).status, 404, String(n));
    assert.equal((await get(`/${hex(n)}/size`)).status, 404, String(n));
    assert.equal((await copy(n)).status, 404, String(n));
  }
  assert.equal((await get('/not-an-id')).status, 400);
  assert.deepEqual(calls, []);
  db.run('UPDATE servers SET container_id = NULL WHERE id = ?', 'srv_di_own');
});

test('says so when Docker does not answer', async () => {
  docker.list = async () => {
    throw Object.assign(new Error('connect ENOENT //./pipe/docker_engine'), { code: 'ENOENT' });
  };
  const r = await get('');
  assert.equal(r.status, 503);
  assert.match(r.json.error, /Docker is not reachable/);
  assert.doesNotMatch(r.json.error, /pipe/);
});

test('a container without a memory limit gets 1 GB beside a small heap, and its own limit stays', async () => {
  add(1, { env: ['MEMORY=1G'] });
  assert.equal((await get(`/${hex(1)}`)).json.container.memory.containerMemoryMb, 2048);
  add(1, { env: ['MEMORY=1G'], host: { Memory: 1536 * 1024 ** 2 } });
  assert.equal((await get(`/${hex(1)}`)).json.container.memory.containerMemoryMb, 1536);
});

test('the preview takes over type, version, memory, and settings, and hides secrets', async () => {
  add(1, {
    name: 'smp',
    image: 'itzg/minecraft-server:2025.1.0-java17',
    env: [
      'TYPE=paper',
      'VERSION=1.20.4',
      'MEMORY=3G',
      'DIFFICULTY=3',
      'PVP=FALSE',
      'INIT_MEMORY=1G',
      'CFG_X=a=b',
      'BOT_TOKEN=hush-1',
      'JVM_DD_OPTS=db.password=hush-2',
      'RCON_PASSWORD=hush-3',
      'NOTIFY_WEBHOOK=https://example.com/hush-4',
      'ALERTS=https://discord.com/api/webhooks/1/hush-5',
      'MODPACK=https://bucket.example.com/pack.zip?X-Amz-Signature=hush-6',
    ],
    host: { NanoCpus: 1.5e9, Memory: 4 * 1024 ** 3 },
  });
  const r = await get(`/${hex(1)}`);
  const c = r.json.container;
  assert.doesNotMatch(r.text, /hush/);
  assert.equal(c.typeLabel, 'Paper');
  assert.equal(c.version, '1.20.4');
  assert.equal(c.java, 'java17');
  assert.deepEqual([c.memory.heapMb, c.memory.containerMemoryMb, c.memory.cpus], [3072, 4096, 1.5]);
  const shown = Object.fromEntries(c.settings.map((s) => [s.key, s.value]));
  assert.deepEqual(shown, {
    DIFFICULTY: 'Hard',
    PVP: 'Off',
    INIT_MEMORY: '1024',
    CFG_X: 'a=b',
    BOT_TOKEN: null,
    JVM_DD_OPTS: null,
    NOTIFY_WEBHOOK: null,
    ALERTS: null,
    MODPACK: null,
  });
  assert.match(c.changes.join(' '), /are copied too\. The panel does not encrypt them: everybody who can open/);
  const { input } = await dockerImport.plan(hex(1));
  assert.deepEqual(input.env, {
    DIFFICULTY: 'hard',
    PVP: 'false',
    INIT_MEMORY: '1024',
    CFG_X: 'a=b',
    BOT_TOKEN: 'hush-1',
    JVM_DD_OPTS: 'db.password=hush-2',
    NOTIFY_WEBHOOK: 'https://example.com/hush-4',
    ALERTS: 'https://discord.com/api/webhooks/1/hush-5',
    MODPACK: 'https://bucket.example.com/pack.zip?X-Amz-Signature=hush-6',
  });
});

test('what cannot come along is listed before anything starts', async () => {
  add(1, {
    env: [
      'REMOVE_OLD_MODS=true',
      'OPS_FILE=/extras/ops.json',
      'ICON=https://example.com/extras/icon.png',
      'CF_API_KEY_FILE=/run/secrets/cf',
      'WHITELIST_FILE=/run/secrets/wl',
    ],
    labels: { 'com.docker.compose.project': 'home', 'traefik.enable': 'true' },
    mounts: [
      { Type: 'volume', Name: 'mc-data', Destination: '/data' },
      { Type: 'bind', Source: '/srv/bluemap', Destination: '/data/bluemap' },
      { Type: 'bind', Source: '/srv/extras', Destination: '/extras' },
    ],
    networks: { home_default: {}, proxy: {}, backend: {} },
    host: {
      NetworkMode: 'proxy',
      CapAdd: ['NET_RAW'],
      PortBindings: {
        '25565/tcp': [{ HostIp: '127.0.0.1', HostPort: '25570' }],
        '25575/tcp': [{ HostPort: '25575' }],
        '8080/tcp': [{ HostPort: '80' }],
        '24454/udp': [{ HostPort: '24454' }],
      },
    },
  });
  const { container: c } = (await get(`/${hex(1)}`)).json;
  const lost = c.lost.join('\n');
  for (const word of [
    '/extras (from /srv/extras)',
    'REMOVE_OLD_MODS',
    'OPS_FILE',
    'WHITELIST_FILE',
    'traefik.enable',
    'home_default',
    'backend',
    'Port 80 ',
    'Extra rights',
  ]) {
    assert.ok(lost.includes(word), word);
  }
  assert.doesNotMatch(lost, /bluemap|ICON|24454|compose/);
  assert.equal(c.network, 'proxy');
  assert.match(c.changes.join('\n'), /Port 25570 was only open to this machine/);
  assert.match(c.changes.join('\n'), /Docker Compose \(project "home"\)/);
  assert.match(c.changes.join('\n'), /own RCON port/);
});

test('a container that could not work here is refused with the reason', async () => {
  add(1, { env: ['TYPE=NEWTHING'] });
  add(2, { labels: { 'com.docker.swarm.service.id': 'x' } });
  add(3, { mounts: [] });
  add(4).State.Paused = true;
  add(5, { env: ['TYPE=AUTO_CURSEFORGE', 'CF_SLUG=all-the-mods-10', 'CF_FILE_ID=1'] });
  add(6, { env: ['TYPE=MODRINTH', 'MODRINTH_MODPACK=fabulously'] });
  const reasons = [
    /can't run servers of the type "NEWTHING"/,
    /cluster/,
    /not in a volume/,
    /paused/,
    /CurseForge needs an API key/,
    /Set MODRINTH_VERSION/,
  ];
  for (const [i, reason] of reasons.entries()) {
    assert.match((await get(`/${hex(i + 1)}`)).json.container.blockers.join(' '), reason);
    const r = await copy(i + 1);
    assert.equal(r.status, 409);
    assert.match(r.json.error, reason);
  }
  assert.deepEqual(calls, []);
});

test('a modpack that follows the newest version is locked to the installed one', async () => {
  add(1, { env: ['MODPACK_PLATFORM=modrinth', 'MODRINTH_MODPACK=fabulously'] });
  docker.readFile = async (_id, path) =>
    path.includes('modrinth') ? JSON.stringify({ versionId: 'AbC123', minecraftVersion: '1.20.1' }) : null;
  const { input, blockers, changes } = await dockerImport.plan(hex(1));
  assert.deepEqual(blockers, []);
  assert.equal(input.type, 'MODRINTH');
  assert.equal(input.env.MODRINTH_VERSION, 'AbC123');
  assert.equal(input.mcVersion, '1.20.1');
  assert.equal(input.javaTag, 'java21', 'the Java the original has');
  assert.match(changes.join(' '), /locked to the version that is installed now/);
});

test('a server.properties the original keeps to itself wins over its variables', async () => {
  add(1, { env: ['OVERRIDE_SERVER_PROPERTIES=false', 'DIFFICULTY=hard', 'CFG_A=1'] });
  assert.deepEqual((await dockerImport.plan(hex(1))).input.env, { CFG_A: '1' });
});

test('left stopped, the copy takes over the ports; started again, it gets others', async () => {
  const c = add(1, {
    running: true,
    host: {
      PortBindings: {
        '25565/tcp': [{ HostPort: '25570' }],
        '24454/udp': [{ HostPort: '24454' }],
        '19132/udp': [{ HostPort: '19140' }],
      },
    },
  });
  c.NetworkSettings.Ports = c.HostConfig.PortBindings;
  const p = (await get(`/${hex(1)}`)).json.container.ports;
  assert.equal(p.keep.game, 25570);
  assert.equal(p.keep.bedrock, 19140);
  assert.equal(p.keep.extras[0].hostPort, 24454);
  assert.notEqual(p.other.game, 25570);
  assert.notEqual(p.other.bedrock, 19140);
  assert.notEqual(p.other.extras[0].hostPort, 24454);

  const clash = await copy(1, { startAgain: true, portGame: 25570 });
  assert.equal(clash.status, 400);
  assert.match(clash.json.error, /belongs to the original/);
  assert.equal((await copy(1, { portGame: 24454 })).status, 400);
  assert.deepEqual(calls, [], 'nothing was stopped for a request that is refused');
});

test('copies the files, leaves the original stopped, and makes the server in one step', async () => {
  add(1, { name: 'smp', running: true, env: ['VERSION=1.21.4', 'DIFFICULTY=hard'] });
  const task = await finished((await copy(1, { name: 'My Copy' })).json.taskId);
  assert.equal(task.state, 'done', task.error);
  const { serverId } = task.result;
  assert.equal(calls[0], 'stop');
  assert.ok(!calls.includes('start'));
  const [, spec] = calls.find((c) => c[0] === 'create');
  assert.equal(spec.ports.game, 25570, 'the address players know');
  assert.equal(spec.env.VERSION, '1.21.4');
  assert.equal(spec.env.DIFFICULTY, 'hard');
  const row = servers.getServer(serverId);
  assert.equal(row.display_name, 'My Copy');
  assert.equal(row.disk_quota_bytes, 10 * 1024 ** 3);
  assert.equal(fs.readFileSync(dataPath('servers', serverId, 'world', 'level.dat'), 'utf8'), 'level');
  // The panel publishes the standard ports, whatever the original listened on.
  assert.equal(
    fs.readFileSync(dataPath('servers', serverId, 'server.properties'), 'utf8'),
    'server-port=25565\nquery.port=25565\nrcon.port=25575\nmotd=Hello\n'
  );
  assert.ok(!serverFolders().some((f) => f.startsWith('.import-')));
  assert.equal(settings.get('docker_import_state'), null);
  assert.equal(dockerImport.running(), null);
  assert.match(
    db.get('SELECT summary FROM events WHERE server_id = ? ORDER BY id DESC LIMIT 1', serverId).summary,
    /^Copied from the Docker container "smp": 2 files, 1 MB\.$/
  );
});

test('starts the original again when asked, and a stopped one stays stopped', async () => {
  add(1, { running: true });
  const task = await finished((await copy(1, { startAgain: true })).json.taskId);
  assert.equal(task.state, 'done', task.error);
  assert.equal(task.result.original, 'runs');
  assert.deepEqual(
    calls.filter((c) => typeof c === 'string'),
    ['stop', 'start']
  );
  assert.notEqual(calls.find((c) => c[0] === 'create')[1].ports.game, 25570);

  calls = [];
  add(2, { host: { PortBindings: { '25565/tcp': [{ HostPort: '25580' }] } } });
  assert.equal((await finished((await copy(2, { startAgain: true, stopOriginal: false })).json.taskId)).state, 'done');
  assert.deepEqual(
    calls.filter((c) => typeof c === 'string'),
    []
  );
});

test('a running original is never stopped without a yes', async () => {
  add(1, { running: true });
  const r = await copy(1, { stopOriginal: false });
  assert.equal(r.status, 409);
  assert.match(r.json.error, /has to be stopped/);
  assert.deepEqual(calls, []);
});

test('space and quota are checked before the original is stopped', async () => {
  add(1, { running: true });
  docker.dataSize = async () => 11 * 1024 ** 3;
  const quota = await finished((await copy(1)).json.taskId);
  assert.match(quota.error, /more than the disk quota of 10 GB/);
  const free = indexer.diskFree;
  try {
    indexer.diskFree = async () => ({ free: 1024 ** 3, total: 1 });
    assert.match((await get(`/${hex(1)}/size`)).json.problem, /Not enough disk space/);
    assert.match((await finished((await copy(1, { diskQuotaGb: 0 })).json.taskId)).error, /Not enough disk space/);
  } finally {
    indexer.diskFree = free;
  }
  docker.dataSize = async () => 60 * 1024 ** 3;
  assert.match((await get(`/${hex(1)}/size`)).json.problem, /up to 50 GB|Not enough/);
  assert.deepEqual(calls, []);
});

for (const [what, breakIt] of [
  ['the stream ends too early', () => (docker.archive = async () => archiveOf(FILES, { cutAt: 1100 }))],
  // Three headers and one file: node-tar itself takes this for a complete archive.
  ['the stream ends between two files', () => (docker.archive = async () => archiveOf(FILES, { cutAt: 4 * 512 }))],
  [
    'Docker drops the connection',
    () =>
      (docker.archive = async () => {
        const s = new PassThrough();
        setTimeout(() => s.destroy(new Error('socket hang up')), 10);
        return s;
      }),
  ],
  [
    'the server cannot be made',
    () =>
      (containers.createContainer = async () => {
        throw new Error('no such image');
      }),
  ],
]) {
  test(`when ${what}, nothing stays behind and the original runs again`, async () => {
    add(1, { running: true });
    const before = [serverCount(), serverFolders()];
    breakIt();
    const task = await finished((await copy(1)).json.taskId);
    assert.equal(task.state, 'failed');
    assert.match(task.error, /Nothing was kept\. The original is running again\.$/);
    assert.deepEqual([serverCount(), serverFolders()], before);
    assert.deepEqual(
      calls.filter((c) => typeof c === 'string'),
      ['stop', 'start']
    );
    assert.equal(settings.get('docker_import_state'), null);
  });
}

test('cancelling stops the copy, deletes it, and starts the original again', async () => {
  add(1, { name: 'smp', running: true });
  const before = [serverCount(), serverFolders()];
  const stream = new PassThrough();
  docker.archive = async () => stream; // never ends by itself
  const { taskId } = (await copy(1)).json;
  while (!calls.includes('stop')) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual((await get('')).json.running, { taskId, name: 'Copied' });
  // Its title names a container, which is nobody else's business.
  for (const c of [operatorCookie, viewerCookie]) {
    assert.deepEqual((await app.req('GET', '/api/tasks', { cookie: c })).json.tasks, []);
    assert.equal((await app.req('GET', `/api/tasks/${taskId}`, { cookie: c })).status, 404);
  }
  assert.equal((await app.req('GET', '/api/tasks', { cookie })).json.tasks[0].id, taskId);
  const second = await copy(1);
  assert.equal(second.status, 409);
  assert.match(second.json.error, /already copying/);
  assert.equal((await post('/cancel', { taskId: 'task_other' })).status, 404);
  assert.equal((await post('/cancel', { taskId })).status, 200);
  const task = await finished(taskId);
  assert.equal(task.state, 'done');
  assert.equal(task.result.cancelled, true);
  assert.equal(task.result.message, 'Cancelled. Nothing was kept. The original is running again.');
  assert.ok(stream.destroyed);
  assert.deepEqual(calls, ['stop', 'start']);
  assert.deepEqual([serverCount(), serverFolders()], before);
  assert.equal((await post('/cancel', { taskId })).status, 404);
});

test('an original that does not start again is named, not hidden', async () => {
  add(1, { name: 'smp', running: true });
  docker.archive = async () => archiveOf(FILES, { cutAt: 1100 });
  docker.start = async () => {
    throw Object.assign(new Error('port is already allocated'), { statusCode: 500 });
  };
  assert.match((await finished((await copy(1)).json.taskId)).error, /couldn't be started again yet\. The panel keeps/);
  assert.equal(settings.get(STATE).restart, true);
});

test('after a crash in the middle, the next start deletes the rest and starts the original', async () => {
  add(1);
  fs.mkdirSync(dataPath('servers', '.import-abc'), { recursive: true });
  settings.set('docker_import_state', { containerId: hex(1), restart: true, stage: '.import-abc' });
  await dockerImport.recoverInterrupted();
  assert.deepEqual(calls, ['start']);
  assert.ok(!fs.existsSync(dataPath('servers', '.import-abc')));
  assert.equal(settings.get('docker_import_state'), null);
  await dockerImport.recoverInterrupted();
  assert.deepEqual(calls, ['start']);
});

test('unpacking keeps to its folder: no links, devices, or names that lead out', async () => {
  const dest = dataPath('tmp', 'tar-guard');
  fs.mkdirSync(dest, { recursive: true });
  const r = await extractTarStream(
    archiveOf([
      ['data/ok.txt', 'ok', { mode: 0o000 }],
      ['data/../../outside.txt', 'x'],
      ['data/link', '', { type: 'SymbolicLink', linkpath: '/etc/passwd' }],
      ['data/pipe', '', { type: 'FIFO' }],
      ['data/same.txt', '', { type: 'Link', linkpath: 'data/ok.txt' }],
      ['data/stolen.txt', '', { type: 'Link', linkpath: 'data/../../../panel.db' }],
    ]),
    dest
  );
  assert.deepEqual(fs.readdirSync(dest).sort(), ['ok.txt', 'same.txt']);
  assert.equal(fs.readFileSync(`${dest}/same.txt`, 'utf8'), 'ok');
  assert.equal(r.files, 2);
  assert.deepEqual(Object.fromEntries(r.skipped.map((s) => [s.name, s.reason])), {
    '../../outside.txt': 'outside',
    link: 'link',
    pipe: 'special',
    'stolen.txt': 'link',
  });
  assert.ok(!fs.existsSync(dataPath('outside.txt')));
});

test('unpacking stops at the limits', async () => {
  const dest = dataPath('tmp', 'tar-limits');
  fs.mkdirSync(dest, { recursive: true });
  const many = Array.from({ length: 12 }, (_, i) => [`data/f${i}`, 'x'.repeat(100)]);
  await assert.rejects(extractTarStream(archiveOf(many), dest, { maxEntries: 5 }), { status: 413 });
  await assert.rejects(extractTarStream(archiveOf(many), dest, { maxBytes: 500 }), { status: 413 });
});

test('names the disk or the panel cannot hold are left out with the reason, each once', async () => {
  const unpack = async (folder, entries, options) => {
    const dest = dataPath('tmp', folder);
    fs.mkdirSync(dest, { recursive: true });
    const { skipped } = await extractTarStream(archiveOf(entries), dest, options);
    return [skipped.map((s) => `${s.reason} ${s.name}`), fs.readdirSync(dest).sort()];
  };
  assert.deepEqual(
    await unpack('names-colon', [
      ['data/a:b.txt', 'x'],
      ['data/c:d/', null],
      ['data/c:d/1.txt', 'x'],
      ['data/c:d/2.txt', 'x'],
      ['data/ok.txt', 'x'],
    ]),
    [['name a:b.txt', 'name c:d'], ['ok.txt']]
  );
  const clash = [
    ['data/World/', null],
    ['data/World/level.dat', 'first'],
    ['data/world/', null],
    ['data/world/level.dat', 'second'],
    ['data/world/other.dat', 'second'],
    ['data/Link', '', { type: 'SymbolicLink', linkpath: 'x' }],
    ['data/link', 'a file'],
  ];
  assert.deepEqual(await unpack('names-case', clash, { caseInsensitive: true }), [
    ['case world', 'link Link'],
    ['World', 'link'],
  ]);
  assert.equal(fs.readFileSync(dataPath('tmp', 'names-case', 'World', 'level.dat'), 'utf8'), 'first');
  assert.deepEqual(fs.readdirSync(dataPath('tmp', 'names-case', 'World')), ['level.dat']);
  // What this disk really does decides, not the name of the system.
  const probe = dataPath('tmp', 'names-probe');
  fs.mkdirSync(probe, { recursive: true });
  const [skipped] = await unpack('names-real', clash);
  assert.equal(skipped.includes('case world'), fs.existsSync(dataPath('tmp', 'NAMES-PROBE')));
  if (process.platform === 'win32') {
    const odd = [
      ['data/a\\b.txt', 'x'],
      ['data/s*.txt', 'x'],
      ['data/ok.txt', 'x'],
    ];
    assert.deepEqual(await unpack('names-win', odd), [['name a\\b.txt', 'name s*.txt'], ['ok.txt']]);
  }
});

test('the finished copy says what was left out, by reason', async () => {
  add(1);
  docker.archive = async () =>
    archiveOf([...FILES, ['data/a:b.txt', 'x'], ['data/run.sh', '', { type: 'SymbolicLink', linkpath: '/x' }]]);
  const { result } = await finished((await copy(1)).json.taskId);
  assert.deepEqual(
    result.skipped.map((g) => [g.names, g.count]),
    [
      [['run.sh'], 1],
      [['a:b.txt'], 1],
    ]
  );
  assert.match(result.skipped[1].why, /character the panel can't use/);
  assert.match(
    db.get('SELECT summary FROM events WHERE server_id = ? ORDER BY id DESC LIMIT 1', result.serverId).summary,
    /, 2 left out\.$/
  );
});

test('server.properties keeps every byte the panel does not change', async () => {
  add(1);
  const text = Buffer.from('server-port = 25600\nmotd=\xa7aCaf\xe9\n', 'latin1');
  docker.archive = async () => archiveOf([['data/server.properties', text]]);
  const { result } = await finished((await copy(1)).json.taskId);
  assert.equal(
    fs.readFileSync(dataPath('servers', result.serverId, 'server.properties'), 'latin1'),
    'server-port = 25565\nmotd=\xa7aCaf\xe9\n'
  );
});

test('a container Docker deletes when it stops is never stopped', async () => {
  const anonymous = [{ Type: 'volume', Name: 'f00d'.repeat(16), Destination: '/data' }];
  add(1, { running: true, host: { AutoRemove: true }, mounts: anonymous });
  add(2, { running: true, host: { AutoRemove: true } });
  add(3, { running: true }).Config.StopSignal = 'SIGKILL';
  for (const [n, reason] of [
    [1, /deletes this container and its world as soon as it stops.*Don't stop it/],
    [2, /deletes this container as soon as it stops.*files stay in the volume mc-data/],
    [3, /killed instead of stopped/],
  ]) {
    assert.match((await get(`/${hex(n)}`)).json.container.blockers.join(' '), reason);
    assert.equal((await copy(n)).status, 409);
  }
  // Looked at again right before the stop: measuring can take minutes.
  const c = add(4, { running: true });
  docker.dataSize = async () => ((c.HostConfig.AutoRemove = true), 5000);
  const task = await finished((await copy(4)).json.taskId);
  assert.match(task.error, /--rm.*Nothing was kept\.$/);
  assert.deepEqual(calls, []);
  assert.equal(c.State.Running, true);
});

test('a server that is still starting is not stopped: it would be killed instead', async () => {
  const c = add(1, { running: true });
  const blockers = async () => (await get(`/${hex(1)}`)).json.container.blockers.join(' ');
  c.State.Health = { Status: 'starting' };
  assert.match(await blockers(), /still starting/);
  assert.equal((await copy(1)).status, 409);
  c.State.Health.Status = 'healthy';
  assert.equal(await blockers(), '');
  // Somebody restarts it while its files are measured.
  docker.dataSize = async () => ((c.State.Health.Status = 'starting'), 5000);
  const task = await finished((await copy(1)).json.taskId);
  assert.match(task.error, /still starting/);
  assert.deepEqual(calls, []);
  // A check that gave up, or an old answer of a stopped container, says nothing about that.
  c.State.Health.Status = 'unhealthy';
  assert.equal(await blockers(), '');
  Object.assign(c.State, { Running: false, Health: { Status: 'starting' } });
  assert.equal(await blockers(), '');
});

test('the preview warns about what can hurt the original', async () => {
  add(1, { running: true, mounts: [{ Type: 'volume', Name: 'f00d'.repeat(16), Destination: '/data' }] });
  world.get(hex(1)).Config.Cmd = ['my-script'];
  add(2).State.ExitCode = 137;
  add(3);
  const warnings = async (n) => (await get(`/${hex(n)}`)).json.container.warnings.join('\n');
  assert.match(await warnings(1), /volume without a name[^]*own start command/);
  assert.match(await warnings(2), /did not stop cleanly the last time \(exit code 137\)/);
  assert.equal(await warnings(3), '');
  add(4, { name: 'updater', image: 'containrrr/watchtower', running: true });
  assert.match(await warnings(3), /"updater" updates containers on this machine by itself/);
});

test('a start in the middle, or a container that is replaced, ends the copy', async () => {
  const c = add(1, { name: 'smp', running: true });
  docker.archive = async () => ((c.State.StartedAt = 'later'), archiveOf(FILES)); // started and stopped again
  const started = await finished((await copy(1)).json.taskId);
  assert.match(started.error, /was started while its files were copied/);

  add(2, { name: 'gone', running: true });
  docker.archive = async () => (world.delete(hex(2)), archiveOf(FILES));
  const gone = await finished((await copy(2)).json.taskId);
  assert.match(gone.error, /Another program deleted or replaced "gone".*The original container is gone/);
  assert.equal(settings.get(STATE), null, 'nothing is left to wait for');
});

test('a killed server is not a finished copy, and it gets the time to stop that it asks for', async () => {
  const c = add(1, { name: 'smp', running: true, env: ['STOP_DURATION=400'] });
  let grace;
  let code = 137;
  docker.stop = async (_id, options) => {
    calls.push('stop');
    grace = options.graceSeconds;
    Object.assign(c.State, { Running: false, ExitCode: code });
  };
  for (code of [137, 255, 1]) {
    calls = [];
    const before = [serverCount(), serverFolders()];
    const task = await finished((await copy(1)).json.taskId);
    assert.equal(task.state, 'failed');
    assert.match(task.error, new RegExp(`did not stop cleanly \\(exit code ${code}\\).*Nothing was copied`));
    assert.match(task.error, /The original is running again\.$/);
    assert.deepEqual(calls, ['stop', 'start']);
    assert.deepEqual([serverCount(), serverFolders()], before);
  }
  assert.equal(grace, 430);
  code = 143; // told to end by a signal, and it did
  assert.equal((await finished((await copy(1)).json.taskId)).state, 'done');

  const graceOf = (StopTimeout, env = []) => docker.stopGrace({ Config: { StopTimeout, Env: env } });
  assert.equal(graceOf(undefined), 180);
  assert.equal(graceOf(10), 180);
  assert.equal(graceOf(600), 600);
  assert.equal(graceOf(-1), 3600, 'an endless one still ends');
  assert.equal(graceOf(undefined, ['STOP_DURATION=300', 'STOP_SERVER_ANNOUNCE_DELAY=60']), 390);
});

test('whether the original runs again is looked up, not assumed', async () => {
  // It stopped by itself after the page was opened, and should run afterwards.
  const c = add(1, { running: true });
  docker.dataSize = async () => ((c.State.Running = false), 5000);
  const own = await finished((await copy(1, { startAgain: true })).json.taskId);
  assert.equal(own.result.original, 'runs');
  assert.equal(c.State.Running, true);
  assert.deepEqual(
    calls.filter((x) => typeof x === 'string'),
    ['start']
  );

  // Docker says yes to the start, and the server ends at once.
  docker.dataSize = async () => 5000;
  add(2, { name: 'smp', running: true, host: { PortBindings: { '25565/tcp': [{ HostPort: '25581' }] } } });
  docker.start = async () => calls.push('start');
  const ended = await finished((await copy(2, { startAgain: true })).json.taskId);
  assert.equal(ended.state, 'done');
  assert.equal(ended.result.original, 'ended');
  assert.match(ended.result.originalNote, /stopped right away/);
  assert.match((await get('')).json.waiting.text, /It keeps trying\.$/, 'the page shows it right away');
});

test('a port published for TCP and UDP keeps one number in the copy', async () => {
  add(1, {
    running: true,
    host: {
      PortBindings: {
        '25565/tcp': [{ HostPort: '25570' }],
        '24454/tcp': [{ HostPort: '24454' }],
        '24454/udp': [{ HostPort: '24454' }],
      },
    },
  });
  const { keep, other } = (await get(`/${hex(1)}`)).json.container.ports;
  const of = (choice) => choice.extras.map((e) => `${e.hostPort}/${e.protocol}`);
  assert.deepEqual(of(keep), ['24454/tcp', '24454/udp']);
  assert.equal(new Set(other.extras.map((e) => e.hostPort)).size, 1);
  assert.notEqual(other.extras[0].hostPort, 24454);
  const task = await finished((await copy(1)).json.taskId);
  assert.equal(task.state, 'done', task.error);
  assert.deepEqual(
    servers.getServer(task.result.serverId).extraPorts.map((e) => `${e.hostPort}/${e.protocol}`),
    ['24454/tcp', '24454/udp']
  );
});

test('a crash while the server is being made leaves no half server, and only then the original starts', async () => {
  add(1, { running: true });
  const before = [serverCount(), serverFolders()];
  let hang;
  containers.createContainer = () => new Promise((_, reject) => (calls.push('create'), (hang = reject)));
  const { taskId } = (await copy(1, { name: 'Ghost' })).json;
  while (!calls.includes('create')) await new Promise((r) => setTimeout(r, 5));
  // The panel dies here. This is what the next one finds:
  const { serverId } = settings.get(STATE);
  assert.equal(db.get("SELECT id FROM servers WHERE display_name = 'Ghost'").id, serverId);
  assert.equal(dockerImport.isHalfMade(serverId), true, 'so it is not started on boot');
  containers.removeContainer = async (id) => id === serverId && calls.push('delete');
  await dockerImport.recoverInterrupted();
  assert.deepEqual(calls, ['stop', 'create', 'delete', 'start']);
  assert.deepEqual([serverCount(), serverFolders()], before);
  assert.equal(settings.get(STATE), null);
  hang(new Error('x'));
  await finished(taskId);
  containers.removeContainer = async () => {};
});

test('a copy that was complete when the panel died stays, and the original is as it was chosen', async () => {
  add(1);
  const serverId = app.seedServer('srv_di_done');
  db.run('UPDATE servers SET container_id = ? WHERE id = ?', 'made', serverId);
  const state = { containerId: hex(1), name: 'smp', restart: true, stage: '.import-x', serverId };
  settings.set(STATE, { ...state, startAgain: false });
  await dockerImport.recoverInterrupted();
  assert.deepEqual(calls, [], 'the copy has its ports now');
  settings.set(STATE, { ...state, startAgain: true });
  await dockerImport.recoverInterrupted();
  assert.deepEqual(calls, ['start']);
  assert.ok(servers.getServer(serverId));
  db.run('UPDATE servers SET container_id = NULL WHERE id = ?', serverId);
});

test('a folder that cannot be deleted never keeps the original from starting', async (t) => {
  add(1);
  fs.mkdirSync(dataPath('servers', '.import-abc'), { recursive: true });
  settings.set(STATE, { containerId: hex(1), name: 'smp', restart: true, stage: '.import-abc' });
  const rm = t.mock.method(require('node:fs/promises'), 'rm', async () => {
    throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
  });
  await dockerImport.recoverInterrupted();
  assert.deepEqual(calls, ['start']);
  assert.equal(dockerImport.waiting(), null, 'nobody has to do anything');
  assert.equal(settings.get(STATE).stage, '.import-abc');
  add(2);
  assert.match((await copy(2)).json.error, /still deleting what an unfinished copy left/);
  rm.mock.restore();
  dockerImport.timing.retryMs = 10;
  await dockerImport.recoverInterrupted();
  assert.ok(!fs.existsSync(dataPath('servers', '.import-abc')));
  assert.equal(settings.get(STATE), null);
  assert.deepEqual(calls, ['start'], 'it is not started twice');
});

test('while Docker is away the original is remembered, admins see it, and it starts when Docker is back', async () => {
  const c = add(1);
  const { start } = docker;
  docker.start = async () => {
    calls.push('tried');
    throw Object.assign(new Error('connect ENOENT //./pipe/docker_engine'), { code: 'ENOENT' });
  };
  settings.set(STATE, { containerId: hex(1), name: 'smp <b>', restart: true, stage: null });
  dockerImport.timing.retryMs = 15;
  await dockerImport.recoverInterrupted();

  const home = async (as) => (await app.req('GET', '/', { cookie: as })).text;
  assert.match(await home(cookie), /"smp &lt;b&gt;" is not running\.[^]*It keeps trying\.[^]*href="\/servers\/import"/);
  for (const as of [operatorCookie, viewerCookie]) {
    assert.doesNotMatch(await home(as), /is not running\./);
    assert.equal((await post('/waiting/start', {}, as)).status, 403);
    assert.equal((await post('/waiting/leave', {}, as)).status, 403);
  }
  const page = async () => (await app.req('GET', '/servers/import', { cookie })).text;
  const own = await page();
  assert.equal(own.match(/is not running\./g).length, 1, 'said once, with the buttons');
  assert.match(own, /id="di-waiting"[^>]*role="alert">[^]*id="di-waiting-start"[^]*id="di-waiting-leave"/);
  add(2);
  const second = await copy(2);
  assert.equal(second.status, 409);
  assert.match(second.json.error, /still waits to be started again/);

  while (calls.length < 3) await new Promise((r) => setTimeout(r, 5)); // it keeps trying by itself
  docker.start = start;
  while (settings.get(STATE)) await new Promise((r) => setTimeout(r, 5));
  assert.equal(c.State.Running, true);
  assert.doesNotMatch(await home(cookie), /is not running\./);
  assert.match(await page(), /id="di-waiting"[^>]* hidden>/);
  assert.equal((await post('/waiting/start', {})).status, 404);
});

test('trying again for an earlier copy never touches the one that runs now', async (t) => {
  // Its timer fires exactly while the next original is being stopped.
  dockerImport.timing.retryMs = 1_234_567;
  let retry;
  const { setTimeout: real } = globalThis;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => {
    if (ms === 1_234_567) retry = fn;
    return real(fn, ms, ...rest);
  });
  add(1);
  docker.start = async () => {
    throw new Error('port is already allocated');
  };
  settings.set(STATE, { containerId: hex(1), name: 'first', restart: true, stage: null });
  await dockerImport.recoverInterrupted();
  assert.equal((await post('/waiting/leave', {})).status, 200); // and its timer still runs

  const c = add(2, { running: true, host: { PortBindings: { '25565/tcp': [{ HostPort: '25582' }] } } });
  docker.start = async () => (calls.push('start'), (c.State.Running = true));
  const { stop } = docker;
  docker.stop = async (id) => {
    await retry();
    return stop(id);
  };
  const task = await finished((await copy(2)).json.taskId);
  assert.equal(task.state, 'done', task.error);
  assert.deepEqual(
    calls.filter((x) => typeof x === 'string'),
    ['stop'],
    'the original was not started in the middle'
  );
});

test('an original that always ends at once is not started for ever, and can be left stopped', async () => {
  const c = add(1);
  docker.start = async () => calls.push('start');
  settings.set(STATE, { containerId: hex(1), name: 'smp', restart: true, stage: null });
  for (let i = 0; i < 6; i += 1) await dockerImport.recoverInterrupted();
  assert.equal(calls.length, 3);
  assert.match(dockerImport.waiting().text, /stops right after every start/);
  assert.match((await post('/waiting/start', {})).json.note, /stopped right away/);
  assert.equal(calls.length, 4, 'a person may always try');
  // Started by hand: the panel sees that by itself.
  c.State.Running = true;
  await dockerImport.recoverInterrupted();
  assert.equal(settings.get(STATE), null);
  assert.equal(calls.length, 4);

  c.State.Running = false;
  settings.set(STATE, { containerId: hex(1), name: 'smp', restart: true, stage: null });
  assert.equal((await post('/waiting/leave', {})).status, 200);
  assert.equal(settings.get(STATE), null);
  assert.equal(calls.length, 4);
});
