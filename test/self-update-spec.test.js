'use strict';

// The new panel container has to be the old one on another image. The fixture is what Docker
// 28 said about a real panel container with a bit of everything, and about its image.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { containerSpec, LABEL } = require('../src/services/selfUpdate/containerSpec');
const { whyNot, describeContainer, commandsFor, parseImage } = require('../src/services/selfUpdate/install');
const { findId } = require('../src/docker/ownContainer');
const { IMAGE } = require('../src/services/selfUpdate/official');

const recorded = require('./fixtures/panel-container.json');
const fresh = () => structuredClone(recorded);
const DRIVERS = { 'proxy-net': 'bridge', 'second-net': 'bridge' };

/** The spec for the recorded container, after `change` had its way with it. */
function spec(change = (/** @type {any} */ _r) => {}, options = {}) {
  const r = fresh();
  change(r);
  return containerSpec({
    container: r.container,
    image: r.image,
    drivers: DRIVERS,
    ref: `${IMAGE}:latest`,
    targetImageId: 'sha256:new',
    movedTag: `${IMAGE}:latest`,
    name: 'panel-new',
    updateId: 'u1',
    ...options,
  });
}

test('every setting of the container itself is taken over, whatever it is', () => {
  const { create } = spec((r) => (r.container.HostConfig.SomethingDockerAddsLater = { a: 1 }));
  const own = fresh().container.HostConfig;
  const { ContainerIDFile, RestartPolicy, ...rest } = own;
  assert.deepEqual(create.HostConfig, {
    ...rest,
    SomethingDockerAddsLater: { a: 1 },
    RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },
  });
  assert.equal(ContainerIDFile, '');
  assert.equal(RestartPolicy.Name, 'unless-stopped', 'the owner has one, and it is set once the new version works');
  // Spelled out, because losing one of these is what would hurt.
  assert.deepEqual(create.HostConfig.PortBindings['25564/tcp'], [{ HostIp: '127.0.0.1', HostPort: '25564' }]);
  assert.deepEqual(create.HostConfig.ExtraHosts, ['host.docker.internal:host-gateway']);
  assert.equal(create.HostConfig.Memory, 734003200);
  assert.deepEqual(create.HostConfig.LogConfig.Config, { 'max-size': '5m' });
  assert.equal(create.StopTimeout, 25);
  assert.equal(create.name, 'panel-new');
  assert.equal(create.Image, `${IMAGE}:latest`);
});

test("the owner's environment and labels stay, the old image's do not", () => {
  const { create } = spec();
  assert.deepEqual(create.Env, [
    'PORT_GAME_START=26000',
    'PORT_BEDROCK_START=20000',
    'DATA_DIR_HOST=/opt/msm/data',
    'OWNER_KEY=an owner value',
  ]);
  assert.deepEqual(create.Labels, { 'owner.label': 'kept', [LABEL]: 'u1' });
  for (const key of ['Cmd', 'Entrypoint', 'Healthcheck', 'WorkingDir', 'User', 'Hostname', 'OnBuild', 'StopSignal']) {
    assert.ok(!(key in create), `${key} comes from the new image`);
  }
  assert.deepEqual(create.Volumes, {});
});

test('what the owner changed about the image stays changed', () => {
  const { create } = spec(({ container: { Config } }) => {
    Config.Env = Config.Env.map((e) => (e.startsWith('PANEL_PORT') ? 'PANEL_PORT=9000' : e));
    Config.Cmd = ['node', '--max-old-space-size=300', 'src/server.js'];
    Config.User = '1000:1000';
    Config.Hostname = 'panel.lan';
    Config.Healthcheck.Interval = 5;
    Config.ExposedPorts['9000/tcp'] = {};
    Config.Labels['empty.label'] = '';
    Config.Labels['image.version'] = 'my own';
  });
  assert.ok(create.Env.includes('PANEL_PORT=9000'));
  assert.deepEqual(create.Cmd, ['node', '--max-old-space-size=300', 'src/server.js']);
  assert.ok(!('Entrypoint' in create));
  assert.equal(create.User, '1000:1000');
  assert.equal(create.Hostname, 'panel.lan');
  assert.equal(create.Healthcheck.Interval, 5);
  assert.match(create.Healthcheck.Test[1], /healthz/);
  assert.ok('9000/tcp' in create.ExposedPorts);
  assert.equal(create.Labels['empty.label'], '');
  assert.equal(create.Labels['image.version'], 'my own');
});

test('an entrypoint of the owner keeps its command, even one that looks like the image`s', () => {
  const { create } = spec(({ container: { Config } }) => (Config.Entrypoint = ['/my-start.sh']));
  assert.deepEqual(create.Entrypoint, ['/my-start.sh']);
  assert.deepEqual(create.Cmd, ['node', 'src/server.js']);
});

test('networks keep their names, fixed addresses and aliases, and lose what Docker made up', () => {
  const change = ({ container }) => container.NetworkSettings.Networks['proxy-net'].Aliases.push('9b7dfbeea06e');
  const expected = {
    'proxy-net': { Aliases: ['panel-alias'] },
    'second-net': { IPAMConfig: { IPv4Address: '172.31.99.77' }, Aliases: ['second-alias'] },
  };
  const { create, connect } = spec(change);
  assert.deepEqual(create.NetworkingConfig.EndpointsConfig, expected);
  assert.deepEqual(connect, []);

  const older = spec(change, { oneNetwork: true });
  assert.deepEqual(older.create.NetworkingConfig.EndpointsConfig, { 'proxy-net': expected['proxy-net'] });
  assert.deepEqual(older.connect, [{ network: 'second-net', endpoint: expected['second-net'] }]);
});

test('a hardware address the owner chose is kept, one that Docker chose is not', () => {
  const mac = (s) => s.create.NetworkingConfig.EndpointsConfig['proxy-net'].MacAddress;
  assert.equal(mac(spec()), undefined);
  assert.equal(mac(spec(({ container }) => (container.Config.MacAddress = '02:00:00:00:00:01'))), '02:00:00:00:00:01');
  const lan = spec(() => {}, { drivers: { ...DRIVERS, 'second-net': 'macvlan' } });
  assert.equal(lan.create.NetworkingConfig.EndpointsConfig['second-net'].MacAddress, '36:e0:a3:95:22:1e');
});

test('the default network, the host network and no network', () => {
  const onBridge = spec(({ container }) => {
    container.HostConfig.NetworkMode = 'default';
    container.NetworkSettings.Networks = {
      bridge: { Aliases: null, IPAMConfig: null, MacAddress: '02:42:ac:11:00:02' },
    };
  });
  assert.deepEqual(onBridge.create.NetworkingConfig.EndpointsConfig, { bridge: {} });
  for (const mode of ['host', 'none']) {
    const { create, connect } = spec(({ container }) => (container.HostConfig.NetworkMode = mode));
    assert.ok(!('NetworkingConfig' in create));
    assert.deepEqual(connect, []);
  }
  assert.throws(() => spec(({ container }) => (container.HostConfig.NetworkMode = 'container:abc')));
  assert.throws(() => spec(({ container }) => delete container.NetworkSettings.Networks['proxy-net']));
});

test('volumes without a name go along instead of being replaced by empty ones', () => {
  const { create } = spec(({ container }) => {
    container.HostConfig.Binds = ['C:\\msm\\sock:/var/run/docker.sock', '/srv/x:/extra/:ro'];
    container.HostConfig.Mounts = [
      { Type: 'volume', Target: '/cache' },
      { Type: 'bind', Source: '/srv/y', Target: '/y' },
    ];
    container.Config.Volumes['/cache'] = {};
    container.Mounts = [
      { Type: 'volume', Name: 'a'.repeat(64), Destination: '/data', RW: true },
      { Type: 'volume', Name: 'b'.repeat(64), Destination: '/cache', RW: false },
      { Type: 'volume', Name: 'named', Destination: '/extra', RW: true },
      { Type: 'bind', Source: '/srv/y', Destination: '/y', RW: true },
    ];
  });
  assert.deepEqual(create.HostConfig.Binds, [
    'C:\\msm\\sock:/var/run/docker.sock',
    '/srv/x:/extra/:ro',
    `${'a'.repeat(64)}:/data`,
    `${'b'.repeat(64)}:/cache:ro`,
  ]);
  assert.deepEqual(create.HostConfig.Mounts, [{ Type: 'bind', Source: '/srv/y', Target: '/y' }]);
});

test('legacy links are asked for the way Docker takes them', () => {
  const { create } = spec(({ container }) => (container.HostConfig.Links = ['/db:/minecraft-server-manager/database']));
  assert.deepEqual(create.HostConfig.Links, ['db:database']);
});

const COMPOSE_LABELS = {
  'com.docker.compose.project': 'msm',
  'com.docker.compose.service': 'panel',
  'com.docker.compose.config-hash': 'abc',
  'com.docker.compose.image': 'sha256:old',
  'com.docker.compose.project.working_dir': '/opt/msm',
  'com.docker.compose.project.config_files': '/opt/msm/docker-compose.yml',
};
const composed = (r) => Object.assign(r.container.Config.Labels, COMPOSE_LABELS);

test("Compose's labels stay, and it learns about the new image only when its tag moved", () => {
  assert.deepEqual(spec(composed).create.Labels, {
    'owner.label': 'kept',
    ...COMPOSE_LABELS,
    'com.docker.compose.image': 'sha256:new',
    [LABEL]: 'u1',
  });
  // The file names a fixed version: the label must go on matching that one.
  assert.equal(spec(composed, { movedTag: null }).create.Labels['com.docker.compose.image'], 'sha256:old');
});

// ---- Who may update itself --------------------------------------------------

/** The reason the recorded container can't update itself, after a change. */
function why(change = (/** @type {any} */ _r) => {}, options = {}) {
  const r = fresh();
  change(r);
  return whyNot({
    container: r.container,
    image: r.image,
    podman: false,
    socketPath: '/var/run/docker.sock',
    drivers: DRIVERS,
    ...options,
  });
}

test('the recorded container may update itself, with and without Compose, on latest and on a release', () => {
  assert.equal(why(), null);
  assert.equal(why(composed), null);
  assert.equal(
    why(({ container }) => (container.Config.Image = `${IMAGE}:v0.15.0`)),
    null
  );
  assert.equal(
    why(({ container }) => (container.Mounts[1].Destination = '/run/docker.sock')),
    null
  );
});

test('everything that is not certain to work shows the command instead', () => {
  const label =
    (key, value = 'x') =>
    ({ container }) =>
      (container.Config.Labels[key] = value);
  const image =
    (ref) =>
    ({ container }) =>
      (container.Config.Image = ref);
  const host =
    (changes) =>
    ({ container }) =>
      Object.assign(container.HostConfig, changes);
  /** @type {[RegExp, (r: any) => void, object?][]} */
  const cases = [
    [/built on this machine/, (r) => (r.image.RepoDigests = [])],
    [/built on this machine/, (r) => delete r.image.Config.Labels['org.opencontainers.image.revision']],
    [/not the official one/, image('my-panel:latest')],
    [/not the official one/, image(`registry.lan:5000/${IMAGE}:latest`)],
    [/digest/, image(`${IMAGE}@sha256:${'ab'.repeat(32)}`)],
    [/digest/, image(`${IMAGE}:v0.15.0@sha256:${'ab'.repeat(32)}`)],
    [/not a release/, image(`${IMAGE}:nightly`)],
    [/not the official one/, image(`sha256:${'ab'.repeat(32)}`)],
    [/systemd/, label('PODMAN_SYSTEMD_UNIT', 'msm.service'), { podman: true }],
    [/Podman/, () => {}, { podman: true }],
    [/Portainer/, label('com.docker.compose.project.working_dir', '/data/compose/3')],
    [/Docker Swarm/, label('com.docker.swarm.service.name')],
    [/Unraid/, label('net.unraid.docker.managed', 'dockerman')],
    [/TrueNAS/, label('com.docker.compose.project', 'ix-msm')],
    [/--rm/, host({ AutoRemove: true })],
    [/mounted socket/, () => {}, { socketPath: null }],
    [/mounted socket/, (r) => r.container.Mounts.pop()],
    [/keep this container running/, host({ RestartPolicy: { Name: 'no' } })],
    [/random/, host({ PortBindings: { '25564/tcp': [{ HostIp: '', HostPort: '' }] } })],
    [/random/, host({ PortBindings: { '25564/tcp': [{ HostIp: '', HostPort: '8000-8010' }] } })],
    [/random/, host({ PublishAllPorts: true })],
    [/health check/, (r) => (r.container.Config.Healthcheck = { Test: ['NONE'] })],
    [/health check/, (r) => delete r.container.State.Health],
    [/network/, host({ NetworkMode: 'container:abc' })],
  ];
  for (const [expected, change, options] of cases) {
    const reason = why(change, options);
    assert.match(String(reason), expected);
    assert.match(String(reason), /\.$/);
  }
});

test('image names are taken apart, with a registry port and without a tag', () => {
  assert.deepEqual(parseImage(IMAGE), { name: IMAGE, tag: 'latest', digest: null });
  assert.deepEqual(parseImage('localhost:5000/panel'), { name: 'localhost:5000/panel', tag: 'latest', digest: null });
  assert.deepEqual(parseImage('localhost:5000/panel:v1@sha256:x'), {
    name: 'localhost:5000/panel',
    tag: 'v1',
    digest: 'sha256:x',
  });
});

// ---- Commands ---------------------------------------------------------------

const described = (change = (/** @type {any} */ _r) => {}, options = {}) => {
  const r = fresh();
  change(r);
  return describeContainer({ container: r.container, podman: false, rootless: false, ...options });
};
const lines = (install, isNewest = true) => commandsFor(install, '0.16.0', { isNewest }).lines;

test('the commands name what this install is made of', () => {
  assert.deepEqual(lines(described(composed)), [
    'docker compose -f /opt/msm/docker-compose.yml pull',
    'docker compose -f /opt/msm/docker-compose.yml up -d',
  ]);
  assert.match(
    String(commandsFor(described(composed), '0.16.0', { isNewest: false }).before),
    /set the image to ghcr\.io\/anefzaoui\/minecraft-server-manager:v0\.16\.0 in \/opt\/msm\/docker-compose\.yml/
  );
  const elsewhere = described((r) => {
    composed(r);
    r.container.Config.Labels['com.docker.compose.project'] = 'my-panel';
    r.container.Config.Labels['com.docker.compose.project.config_files'] = '/srv/my files/a.yml,/srv/b.yml';
  });
  assert.equal(
    lines(elsewhere)[0],
    'docker compose -p my-panel -f "/srv/my files/a.yml" -f /srv/b.yml --project-directory /opt/msm pull'
  );

  assert.deepEqual(lines(described(() => {})), [
    `docker pull ${IMAGE}:latest`,
    'docker stop minecraft-server-manager',
    'docker rename minecraft-server-manager minecraft-server-manager-old',
  ]);
  const unit = (r) => (r.container.Config.Labels.PODMAN_SYSTEMD_UNIT = 'msm.service');
  assert.deepEqual(lines(described(unit, { podman: true, rootless: true })), [
    `podman pull ${IMAGE}:latest`,
    'systemctl --user daemon-reload',
    'systemctl --user restart msm.service',
  ]);
  assert.equal(lines(described(unit, { podman: true })).at(-1), 'sudo systemctl restart msm.service');
  assert.match(lines(described(composed, { podman: true }))[0], /^podman-compose -f .* pull$/);
  assert.deepEqual(lines({ kind: 'source', root: '/srv/msm', checkout: true }).slice(0, 3), [
    'cd /srv/msm',
    'git fetch --tags',
    'git checkout v0.16.0',
  ]);
  assert.match(
    lines(described((r) => (r.container.Config.Image = 'my-panel:1'))).at(-1),
    /docker build -t my-panel:1 \.$/
  );
  assert.deepEqual(lines({ kind: 'unknown' }), ['docker compose pull', 'docker compose up -d']);
});

test("a path can't add anything to a command", () => {
  const { lines: made } = commandsFor({ kind: 'source', root: '/srv/$(reboot)`x`"y', checkout: true }, '0.16.0', {
    isNewest: true,
  });
  assert.equal(made[0], 'cd "/srv/\\$(reboot)\\`x\\`\\"y"');
});

test('nothing the page is told holds the environment', () => {
  const page = JSON.stringify(described(composed));
  assert.ok(!page.includes('an owner value'));
});

// ---- Finding itself ---------------------------------------------------------

test('the mount table names the container, for Docker and Podman, and the host name is second', () => {
  const id = '4f'.repeat(32);
  const line = (root, point) => `612 600 8:32 ${root} ${point} rw,relatime - ext4 /dev/sdc rw`;
  assert.equal(findId(line(`/var/lib/docker/containers/${id}/hostname`, '/etc/hostname'), 'x'), id);
  assert.equal(findId(line(`/containers/overlay-containers/${id}/userdata/resolv.conf`, '/etc/resolv.conf'), 'x'), id);
  // Somebody else's id, mounted into the panel by its owner.
  assert.equal(findId(line(`/var/lib/docker/containers/${id}/log`, '/logs'), 'my-panel'), null);
  assert.equal(findId('', 'ab12cd34ef56'), 'ab12cd34ef56');
  assert.equal(findId('', 'my-panel'), null);
});
