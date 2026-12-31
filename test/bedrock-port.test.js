'use strict';

// The port Bedrock players use to join a Java server through Geyser: published on
// TCP and UDP under one number inside and outside, added, moved and removed after
// creation like the game port, and what happens to servers that had one before.
// Docker and the OS are stand-ins, as in server-port-change.test.js.

const BASE = 43000;
const BEDROCK = 44500;
process.env.PORT_GAME_START = String(BASE);
process.env.PORT_BEDROCK_START = String(BEDROCK);
const P = (n) => BASE + n;
const R = (n) => BASE + n + 1000;
const B = (n) => BEDROCK + n;

const app = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const db = require('../src/db');
const containers = require('../src/docker/containers');
const images = require('../src/docker/images');
const ports = require('../src/services/ports');
const servers = require('../src/services/servers');
const { geyserProperties } = require('../src/utils/bedrockPort');

let cookie;
let opCookie;
let viewerCookie;

async function login(username, role) {
  const password = `${username}-password1`;
  await require('../src/services/auth').createUser({ username, password, role }, { actor: 'test' });
  const r = await app.req('POST', '/login', { body: { username, password } });
  return (r.setCookie || []).map((c) => c.split(';')[0]).join('; ');
}

function seed(id, game, { bedrock = null, extraPorts = [], env = {} } = {}) {
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, port_bedrock, rcon_password_cipher, heap_mb, container_memory_mb, extra_ports_json, env_json)
     VALUES (?, ?, 'PAPER', ?, ?, ?, 'x', 1024, 1536, ?, ?)`,
    id,
    id,
    game,
    game + 1000,
    bedrock,
    JSON.stringify(extraPorts),
    JSON.stringify(env)
  );
}

const row = (id) => ({
  ...db.get('SELECT port_game, port_bedrock, extra_ports_json, pending_recreate FROM servers WHERE id = ?', id),
});
const put = (id, port, { who = cookie, restart = true } = {}) =>
  app.req('PUT', `/api/servers/${id}/bedrock-port`, { cookie: who, body: { port, restart } });
const get = (path, who = cookie) => app.req('GET', path, { cookie: who });
const summaries = (id) =>
  db.all('SELECT summary FROM events WHERE server_id = ? ORDER BY id', id).map((e) => e.summary);

/** "port/protocol" pairs something outside the panel holds. */
const osHeld = new Set();
const realProbe = ports.probe;

/** Docker for one server. `failOn(spec)` returns an error text when starting that container must fail. */
function mockDocker(t, { running = false, failOn = () => null, hostPorts = [] } = {}) {
  const built = [];
  let up = running;
  let stops = 0;
  t.mock.method(containers, 'inspectStatus', async () => ({
    exists: true,
    status: up ? 'running' : 'stopped',
    hostPorts,
  }));
  t.mock.method(containers, 'stopContainer', async () => {
    stops += 1;
    up = false;
  });
  t.mock.method(containers, 'removeContainer', async () => {});
  t.mock.method(images, 'ensureImage', async () => {});
  t.mock.method(images, 'ensureRecentImage', async () => {});
  t.mock.method(containers, 'createContainer', async (spec) => {
    built.push(spec);
    return `cid-${built.length}`;
  });
  t.mock.method(containers, 'startContainer', async () => {
    const message = failOn(built.at(-1));
    if (message) throw Object.assign(new Error(message), { statusCode: 500 });
    up = true;
  });
  return { built, isUp: () => up, stops: () => stops };
}

/** What Docker would publish for a built container, as "host -> container/protocol". */
const published = (spec) =>
  Object.entries(containers.portBindings(spec.ports, spec.extraPorts, ''))
    .flatMap(([key, binds]) => binds.map((b) => `${b.HostPort} -> ${key}`))
    .filter((line) => !/ -> 255[67]5\//.test(line))
    .sort();

test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
  opCookie = await login('bedrockop', 'operator');
  viewerCookie = await login('bedrockviewer', 'viewer');
});
test.after(app.stop);
test.beforeEach((t) => {
  db.run('DELETE FROM servers');
  db.run('DELETE FROM events');
  ports.clearPortCache();
  osHeld.clear();
  t.mock.method(ports, 'probe', async (port, protocol = 'tcp') => !osHeld.has(`${port}/${protocol}`));
  t.mock.method(containers, 'inspectStatus', async () => ({ exists: true, status: 'stopped' }));
  t.mock.method(require('../src/services/scheduler'), 'createSchedule', () => {});
});

// ---- the free-port checks ----------------------------------------------------------

test('a Bedrock port has to be free on TCP and on UDP', async () => {
  seed('srv_a', P(0));
  osHeld.add(`${B(0)}/tcp`).add(`${B(1)}/udp`);
  for (const port of [B(0), B(1)]) {
    assert.equal((await ports.checkBedrockPort(port, { exceptServerId: 'srv_a' })).reason, 'taken', String(port));
  }
  assert.equal(await ports.suggestBedrockPort('srv_a'), B(2));
  assert.equal((await get('/api/ports/suggest?bedrock=true')).json.ports.bedrock, B(2));
  assert.equal((await get(`/api/ports/check?port=${B(1)}&bedrock=true`)).json.free, false);
});

test('the real probe finds a program on UDP that the TCP probe cannot see', async () => {
  const outside = dgram.createSocket('udp4');
  await new Promise((r) => outside.bind(0, '0.0.0.0', () => r(null)));
  const { port } = outside.address();
  let open = true;
  try {
    assert.equal(await realProbe(port, 'udp'), false);
    await new Promise((r) => outside.close(() => r(null)));
    open = false;
    assert.equal(await realProbe(port, 'udp'), true, 'free again once it closed');
  } finally {
    if (open) outside.close();
  }
});

test("another server's ports, its extra ports included, are taken whatever their protocol", async () => {
  seed('srv_a', P(0));
  seed('srv_b', P(1), {
    bedrock: B(0),
    extraPorts: [{ hostPort: B(1), containerPort: 8123, protocol: 'tcp' }],
  });
  for (const port of [P(1), R(1), B(0), B(1), P(0), R(0)]) {
    const r = await put('srv_a', port);
    assert.equal(r.status, 400, `${port}: ${r.text}`);
    assert.equal(
      r.json.error,
      `Port ${port} is already in use on TCP or UDP. Pick another, or use the next free port.`
    );
  }
  assert.equal(row('srv_a').port_bedrock, null);
});

test('ports the server uses inside itself, and its own extra ports, are refused with the reason', async () => {
  seed('srv_a', P(0), { extraPorts: [{ hostPort: B(3), containerPort: B(3), protocol: 'udp' }] });
  for (const port of [25565, 25575, 8100]) {
    const r = await put('srv_a', port);
    assert.equal(r.status, 400);
    assert.match(r.json.error, new RegExp(`^Port ${port} can't be a Bedrock port`));
  }
  const own = await put('srv_a', B(3));
  assert.equal(
    own.json.error,
    `Port ${B(3)} is already in one of this server's extra port rows. Change that row first, or pick another port.`
  );
  assert.equal((await get(`/api/servers/srv_a/bedrock-port/check?port=${B(3)}`)).json.reason, 'extra');
});

test('Use Next Free Port offers the lowest free one, whatever the server has now', async () => {
  const geyser = { hostPort: B(6), containerPort: 19132, protocol: 'tcp' };
  seed('srv_a', P(0), { bedrock: B(6), extraPorts: [geyser] });
  assert.equal(await ports.suggestBedrockPort('srv_a'), B(0));
});

test('a port that an extra port leads to inside is refused, offered to nobody, and refused the other way round', async (t) => {
  mockDocker(t);
  const map = { hostPort: P(50), containerPort: B(0), protocol: 'tcp' };
  seed('srv_a', P(0), { extraPorts: [map] });
  assert.equal((await ports.checkBedrockPort(B(0), { exceptServerId: 'srv_a' })).reason, 'extra');
  assert.equal(await ports.suggestBedrockPort('srv_a'), B(1));
  const input = { name: 'New', type: 'PAPER', mcVersion: '1.21.1', extraPorts: [{ ...map, hostPort: P(51) }] };
  await assert.rejects(servers.createServer({ ...input, portBedrock: B(0) }), /An extra port already leads to port/);
  assert.equal((await servers.createServer({ ...input, withBedrock: true })).port_bedrock, B(1));

  seed('srv_b', P(5), { bedrock: B(8) });
  const extraPorts = [{ hostPort: P(52), containerPort: B(8), protocol: 'tcp' }];
  const r = await app.req('PATCH', '/api/servers/srv_b', { cookie, body: { extraPorts } });
  assert.equal(r.status, 400, r.text);
  assert.match(r.json.error, /because that is the server's Bedrock port/);
});

// ---- add, change, remove -------------------------------------------------------------

test('a running server gets, changes, and loses a Bedrock port, with a restart each time', async (t) => {
  const docker = mockDocker(t, { running: true });
  seed('srv_a', P(0));

  const added = await put('srv_a', B(0));
  assert.equal(added.status, 200, added.text);
  assert.deepEqual([added.json.changed, added.json.restarted], [true, true]);
  assert.deepEqual(published(docker.built.at(-1)), [`${B(0)} -> ${B(0)}/tcp`, `${B(0)} -> ${B(0)}/udp`]);
  assert.match(docker.built.at(-1).env.JVM_DD_OPTS, new RegExp(`geyserUdpPort=${B(0)}$`));
  assert.ok(docker.isUp());

  assert.equal((await put('srv_a', B(5))).status, 200);
  assert.deepEqual(published(docker.built.at(-1)), [`${B(5)} -> ${B(5)}/tcp`, `${B(5)} -> ${B(5)}/udp`]);
  assert.match(docker.built.at(-1).env.JVM_DD_OPTS, new RegExp(`geyserUdpPort=${B(5)}$`));

  assert.equal((await put('srv_a', null)).status, 200);
  assert.deepEqual(published(docker.built.at(-1)), []);
  assert.equal(docker.built.at(-1).env.JVM_DD_OPTS, undefined);
  assert.equal(row('srv_a').port_bedrock, null);
  assert.equal(row('srv_a').port_game, P(0), 'the game port never moved');
  assert.equal(row('srv_a').pending_recreate, 0);
  assert.deepEqual(
    summaries('srv_a').filter((s) => s.startsWith('Bedrock port')),
    [
      `Bedrock port ${B(0)} added. The server restarted on it.`,
      `Bedrock port changed from ${B(0)} to ${B(5)}. The server restarted on it.`,
      `Bedrock port ${B(5)} removed. The server restarted.`,
    ]
  );
});

test('a running server is only restarted once the person agreed', async (t) => {
  const docker = mockDocker(t, { running: true });
  seed('srv_a', P(0));
  const r = await put('srv_a', B(0), { restart: false });
  assert.deepEqual([r.status, r.json.code], [409, 'NEEDS_CONFIRM']);
  assert.equal(docker.stops(), 0);
  assert.equal(row('srv_a').port_bedrock, null);
});

test('changes that wait for a rebuild go first', async (t) => {
  mockDocker(t);
  seed('srv_a', P(0));
  db.run("UPDATE servers SET pending_recreate = 1 WHERE id = 'srv_a'");
  assert.equal((await put('srv_a', B(0))).json.code, 'PENDING_CHANGES');
});

test('a Bedrock port that cannot be opened leaves the server as it was, and running', async (t) => {
  const mapping = { hostPort: B(0), containerPort: 19132, protocol: 'udp' };
  const docker = mockDocker(t, {
    running: true,
    failOn: (spec) => (spec.ports.bedrock ? `Bind for 0.0.0.0:${B(0)} failed: port is already allocated` : null),
  });
  seed('srv_a', P(0), { extraPorts: [mapping] });
  const r = await put('srv_a', B(0));
  assert.notEqual(r.status, 200);
  assert.ok(docker.isUp(), 'running again');
  assert.equal(row('srv_a').port_bedrock, null);
  assert.deepEqual(JSON.parse(row('srv_a').extra_ports_json), [mapping], 'its own mapping is back');
  assert.deepEqual(published(docker.built.at(-1)), [`${B(0)} -> 19132/udp`]);
  assert.equal(row('srv_a').pending_recreate, 0);
  assert.ok(
    summaries('srv_a').includes(
      `Adding Bedrock port ${B(0)} failed while starting on the new port, so the server is back as it was.`
    ),
    summaries('srv_a').join('\n')
  );
});

test('an extra port that led to Geyser is offered first, and makes way for the Bedrock port', async (t) => {
  const docker = mockDocker(t, { running: true });
  const voice = { hostPort: 24454, containerPort: 24454, protocol: 'udp' };
  seed('srv_a', P(0), {
    extraPorts: [{ hostPort: B(7), containerPort: 19132, protocol: 'udp', label: 'Geyser' }, voice],
  });
  assert.equal((await get('/api/servers/srv_a/bedrock-port/suggest')).json.port, B(7), 'the port players know');
  const r = await put('srv_a', B(7));
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(JSON.parse(row('srv_a').extra_ports_json), [voice]);
  assert.deepEqual(published(docker.built.at(-1)), [
    '24454 -> 24454/udp',
    `${B(7)} -> ${B(7)}/tcp`,
    `${B(7)} -> ${B(7)}/udp`,
  ]);
  assert.ok(
    summaries('srv_a').includes(
      `Bedrock port ${B(7)} added in place of the extra port with the same number. The server restarted on it.`
    )
  );
});

// ---- servers that had a Bedrock port before ----------------------------------------------

test('the next rebuild of a server with a Bedrock port opens TCP too and moves Geyser onto its port', async (t) => {
  const docker = mockDocker(t, { running: true });
  // Built by an earlier version as host B(3) -> 19132/udp, with Geyser on its default port.
  // The second mapping is what an owner added by hand to get TCP.
  seed('srv_old', P(0), {
    bedrock: B(3),
    extraPorts: [{ hostPort: B(3), containerPort: 19132, protocol: 'tcp' }],
    env: { JVM_DD_OPTS: 'my.flag=1 geyserUdpPort=19132' },
  });
  await servers.recreateServer('srv_old', { actor: 'test' });
  const spec = docker.built.at(-1);
  assert.deepEqual(published(spec), [`${B(3)} -> ${B(3)}/tcp`, `${B(3)} -> ${B(3)}/udp`]);
  assert.equal(spec.env.JVM_DD_OPTS, `my.flag=1 geyserUdpPort=19132 geyserTransport=nethernet geyserUdpPort=${B(3)}`);
  assert.ok(docker.isUp());
  assert.equal(row('srv_old').port_bedrock, B(3), 'players keep the port they know');
  assert.equal(
    JSON.parse(db.get("SELECT env_json FROM servers WHERE id = 'srv_old'").env_json).JVM_DD_OPTS,
    'my.flag=1 geyserUdpPort=19132'
  );
});

test('if TCP on that port belongs to another program, the start says which port, and it can be changed', async (t) => {
  const docker = mockDocker(t, {
    failOn: (spec) =>
      spec.ports.bedrock === B(3)
        ? `driver failed programming external connectivity: failed to bind host port for 0.0.0.0:${B(3)}:172.17.0.2:${B(3)}/tcp: address already in use`
        : null,
  });
  seed('srv_old', P(0), { bedrock: B(3) });
  db.run("UPDATE servers SET pending_recreate = 1 WHERE id = 'srv_old'");
  await assert.rejects(
    servers.startServer('srv_old', { actor: 'test' }),
    new RegExp(`Port ${B(3)} is already in use on this machine. Pick another port for this server.`)
  );
  assert.equal((await put('srv_old', B(4))).status, 200);
  await servers.startServer('srv_old', { actor: 'test' });
  assert.ok(docker.isUp());
});

test('Geyser is told its port, and NetherNet unless the owner chose a transport', () => {
  assert.equal(geyserProperties({}, 19133), 'geyserTransport=nethernet geyserUdpPort=19133');
  assert.equal(
    geyserProperties({ JVM_DD_OPTS: 'geyserTransport=both' }, 19133),
    'geyserTransport=both geyserUdpPort=19133'
  );
  assert.equal(geyserProperties({ JVM_OPTS: '-DgeyserTransport=both' }, 19133), 'geyserUdpPort=19133');
  assert.equal(geyserProperties({}, 25565), 'geyserTransport=nethernet geyserUdpPort=19132');
});

/** A running server from an earlier version (Bedrock on UDP only), with TCP on its port held by something else. */
function seedUdpOnly(t, { hostPorts = [`${B(3)}/udp`], pending = 0 } = {}) {
  const docker = mockDocker(t, {
    running: true,
    hostPorts,
    failOn: (spec) =>
      spec.ports.bedrock === B(3) ? `Bind for 0.0.0.0:${B(3)} failed: port is already allocated` : null,
  });
  seed('srv_old', P(0), { bedrock: B(3) });
  db.run("UPDATE servers SET pending_recreate = ? WHERE id = 'srv_old'", pending);
  osHeld.add(`${B(3)}/tcp`);
  return docker;
}

const REBUILDS = {
  rebuild: () => servers.recreateServer('srv_old', { actor: 'test' }),
  'game port change': () => servers.changeGamePort('srv_old', P(9), { restart: true, isAdmin: true }),
};
for (const [what, run] of Object.entries(REBUILDS)) {
  test(`a ${what} that could not open the Bedrock port on TCP is refused while the server still runs`, async (t) => {
    const docker = seedUdpOnly(t);
    await assert.rejects(run(), (/** @type {any} */ err) => {
      assert.equal(err.status, 409);
      assert.match(err.message, new RegExp(`^Bedrock port ${B(3)} has to be open on TCP .* Bedrock Port card`));
      return true;
    });
    assert.deepEqual([docker.stops(), docker.built.length, docker.isUp()], [0, 0, true]);
    assert.equal(row('srv_old').port_game, P(0));
  });
}

test('a restart that would apply waiting changes is refused too, and says how to get out', async (t) => {
  const docker = seedUdpOnly(t, { pending: 1 });
  await assert.rejects(
    servers.restartServer('srv_old'),
    /Stop the server, click Apply Changes, then pick another port/
  );
  assert.equal(docker.stops(), 0);
  // That way out works.
  await servers.stopServer('srv_old');
  await servers.recreateServer('srv_old');
  assert.equal((await put('srv_old', B(4))).status, 200);
  await servers.startServer('srv_old');
  assert.ok(docker.isUp());
});

test('a plain restart rebuilds nothing, so it goes ahead', async (t) => {
  const docker = seedUdpOnly(t);
  t.mock.method(containers, 'startContainer', async () => {});
  await servers.restartServer('srv_old');
  assert.equal(docker.stops(), 1);
  assert.equal(docker.built.length, 0);
});

test('moving the Bedrock port away is not held up by the port it leaves', async (t) => {
  const docker = seedUdpOnly(t);
  assert.equal((await put('srv_old', B(4))).status, 200);
  assert.ok(docker.isUp());
});

test('a server whose container has TCP already is not asked about its own port', async (t) => {
  const docker = mockDocker(t, { running: true, hostPorts: [`${B(3)}/tcp`, `${B(3)}/udp`] });
  seed('srv_new', P(0), { bedrock: B(3) });
  osHeld.add(`${B(3)}/tcp`); // held by its own container
  await servers.recreateServer('srv_new', { actor: 'test' });
  assert.deepEqual([docker.stops(), docker.isUp()], [1, true]);
});

test('TCP held by another container counts, which a panel in a container cannot probe', async (t) => {
  const docker = seedUdpOnly(t);
  osHeld.clear();
  t.mock.method(containers, 'tcpPortPublished', async (port) => port === B(3));
  await assert.rejects(REBUILDS.rebuild(), /has to be open on TCP/);
  assert.equal(docker.stops(), 0);
});

// ---- new servers --------------------------------------------------------------------------

const create = (extra) => servers.createServer({ name: 'New', type: 'PAPER', mcVersion: '1.21.1', ...extra });

test('a new server gets the Bedrock port asked for, or the next free one, with any choice of game port', async (t) => {
  mockDocker(t);
  const pick = async (extra) => {
    const s = await create(extra);
    return [s.port_game, s.port_bedrock];
  };
  assert.deepEqual(await pick({}), [P(0), null]);
  assert.deepEqual(await pick({ withBedrock: true }), [P(1), B(0)]);
  assert.deepEqual(await pick({ portGame: P(20), withBedrock: true }), [P(20), B(1)]);
  assert.deepEqual(await pick({ portBedrock: B(9) }), [P(2), B(9)]);
  assert.deepEqual(await pick({ portBedrock: P(3), withBedrock: true }), [P(4), P(3)], 'the game port steps aside');
  assert.deepEqual(await pick({ portGame: B(2), withBedrock: true }), [B(2), B(3)]);
});

test('a new server with a port twice, or a Bedrock port it needs itself, is refused before anything exists', async (t) => {
  mockDocker(t);
  await assert.rejects(create({ portGame: P(0), portBedrock: P(0) }), /can't be the same/);
  await assert.rejects(create({ portBedrock: 25565 }), /can't be a Bedrock port/);
  await assert.rejects(
    create({ portBedrock: B(0), extraPorts: [{ hostPort: B(0), containerPort: 24454, protocol: 'udp' }] }),
    /is both an extra port and one of the server's own ports/
  );
  assert.equal(db.get('SELECT COUNT(*) AS n FROM servers').n, 0);
});

test('a Bedrock port somebody chose never moves by itself at the first start', async (t) => {
  mockDocker(t, {
    failOn: (spec) =>
      spec.ports.bedrock === B(0) ? `Bind for 0.0.0.0:${B(0)} failed: port is already allocated` : null,
  });
  const chosen = await create({ portBedrock: B(0) });
  await assert.rejects(servers.startServer(chosen.id), new RegExp(`Port ${B(0)} is already in use on this machine`));
  assert.equal(row(chosen.id).port_bedrock, B(0));
  db.run('DELETE FROM servers');
  const picked = await create({ portGame: P(30), withBedrock: true });
  await servers.startServer(picked.id);
  assert.deepEqual([row(picked.id).port_game, row(picked.id).port_bedrock], [P(30), B(1)]);
});

test('the wizard can ask for a Bedrock port on every way to create a server', async (t) => {
  const asked = [];
  t.mock.method(servers, 'createServer', async (input) => {
    asked.push([input.portGame, input.portBedrock, input.withBedrock]);
    throw Object.assign(new Error('Stop here.'), { status: 400 });
  });
  const body = { name: 'New', portGame: P(40), portBedrock: B(40), withBedrock: true };
  await app.req('POST', '/api/servers', { cookie, body: { ...body, type: 'PAPER' } });
  await app.req('POST', '/api/servers/from-mods', {
    cookie,
    body: { ...body, loader: 'fabric', mcVersion: '1.21.1', mods: [] },
  });
  assert.deepEqual(asked, [
    [P(40), B(40), true],
    [P(40), B(40), true],
  ]);
});

// ---- who may -------------------------------------------------------------------------------

test('an operator changes it inside its range; a viewer and a hidden server get nothing', async (t) => {
  mockDocker(t);
  seed('srv_a', P(0));
  assert.equal((await put('srv_a', B(1), { who: opCookie })).status, 200);
  const low = await put('srv_a', BEDROCK - 100, { who: opCookie });
  assert.equal(low.json.error, `Pick a Bedrock port from ${BEDROCK} to 65535.`);
  assert.equal((await put('srv_a', BEDROCK - 100)).status, 200, 'an admin may go below it');
  const calls = (who) =>
    Promise.all([
      put('srv_a', B(2), { who }),
      get(`/api/servers/srv_a/bedrock-port/check?port=${B(2)}`, who),
      get('/api/servers/srv_a/bedrock-port/suggest', who),
    ]);
  for (const r of await calls(viewerCookie)) assert.ok([403, 404].includes(r.status), String(r.status));
  assert.equal((await put('srv_nope', B(2))).status, 404);
  assert.equal(row('srv_a').port_bedrock, BEDROCK - 100);
});

// ---- where people read it --------------------------------------------------------------------

test('the overview, the settings, and the invite show the Bedrock port, and nothing when there is none', async (t) => {
  t.mock.method(globalThis, 'fetch', globalThis.fetch);
  seed('srv_a', P(0), { bedrock: B(0) });
  seed('srv_b', P(1));
  const overview = (await get('/servers/srv_a')).text;
  assert.match(overview, new RegExp(`id="ov-bedrock-port">${B(0)}<`));
  assert.doesNotMatch((await get('/servers/srv_b')).text, /ov-bedrock/);
  assert.match((await get('/servers/srv_a/settings')).text, new RegExp(`id="st-bedrock-port" value="${B(0)}"`));
  const { inviteInfo } = require('../src/integrations/invites');
  assert.match((await inviteInfo('srv_a')).inviteText, new RegExp(`Bedrock .*and port ${B(0)}`));
  assert.doesNotMatch((await inviteInfo('srv_b')).inviteText, /Bedrock/);
});
