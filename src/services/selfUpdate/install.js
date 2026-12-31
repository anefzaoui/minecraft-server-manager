// @ts-nocheck - dynamic Docker interop; not yet under checkJs (incremental typing).
'use strict';

// How this panel was installed, whether it can replace itself, and the command that updates
// it when it can't.
//
// The rule is one-sided: every condition that isn't clearly met means "show the command".
// Somebody who has to paste two lines is fine, somebody whose panel is gone isn't.

const fs = require('node:fs');
const path = require('node:path');
const config = require('../../config');
const { IMAGE } = require('./official');
const { containerSpec } = require('./containerSpec');

const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;
const COMPOSE = 'com.docker.compose.project';

/** Tools that keep their own idea of the containers they made, and how to spot them. */
const MANAGERS = [
  ['Kubernetes', (l) => 'io.kubernetes.pod.name' in l],
  ['Docker Swarm', (l) => 'com.docker.swarm.service.name' in l],
  ['Unraid', (l) => 'net.unraid.docker.managed' in l],
  ['CasaOS', (l) => 'casaos' in l || 'io.casaos.v1.app.store.id' in l],
  ['TrueNAS', (l) => String(l[COMPOSE] || '').startsWith('ix-')],
  ['Portainer', (l) => /^\/data\/compose\/\d+/.test(l[`${COMPOSE}.working_dir`] || '')],
];

/** "name:tag@digest" in its parts. A colon before the last slash is a registry's port. */
function parseImage(ref) {
  const [named, digest = null] = String(ref || '').split('@');
  const colon = named.lastIndexOf(':');
  const hasTag = colon > named.lastIndexOf('/');
  return { name: hasTag ? named.slice(0, colon) : named, tag: hasTag ? named.slice(colon + 1) : 'latest', digest };
}

/** An owner's own path in a command they paste into a shell. */
const quoted = (value) => (/^[\w./:\\@%+=-]+$/.test(value) ? value : `"${String(value).replace(/(["$`])/g, '\\$1')}"`);

/** /var/run is a link to /run in the image, and either may be written in a mount. */
const realRun = (p) => String(p || '').replace(/^\/var\/run(?=\/|$)/, '/run');

/** Why the panel can't replace its container, as one sentence, or null when it can. */
function whyNot({ container, image, podman, socketPath, drivers }) {
  const labels = container.Config.Labels || {};
  const host = container.HostConfig;
  const manager = MANAGERS.find(([, matches]) => matches(labels));
  if (manager) {
    return `${manager[0]} manages this panel's container, so an update made here would be undone or lost there. Update it in ${manager[0]}.`;
  }
  if (labels.PODMAN_SYSTEMD_UNIT)
    return "systemd manages this panel's container, and the panel can't update it from inside.";
  if (podman) return 'The panel updates itself only with Docker so far, and this one runs with Podman.';
  if (host.AutoRemove) {
    return 'This container is deleted as soon as it stops (it was started with --rm), so there would be nothing to go back to if an update failed.';
  }

  const { name, tag, digest } = parseImage(container.Config.Image);
  if (name !== IMAGE) return `This panel runs the image ${name}, not the official one.`;
  if (digest) return 'This panel is pinned to one exact image by its digest.';
  if (tag !== 'latest' && !RELEASE_TAG.test(tag))
    return `This panel follows the image tag "${tag}", which is not a release.`;
  // Every published image since the panel can update itself says which commit it was built from.
  const published = /^[0-9a-f]{40}$/.test((image.Config.Labels || {})['org.opencontainers.image.revision'] || '');
  if (!published || !(image.RepoDigests || []).some((digestRef) => digestRef.startsWith(`${IMAGE}@`))) {
    return 'This panel runs an image that was built on this machine, not a published one.';
  }

  const socket = realRun(socketPath);
  const holdsSocket = ({ Destination: dir }) => socket === realRun(dir) || socket.startsWith(`${realRun(dir)}/`);
  if (!socketPath || !(container.Mounts || []).some(holdsSocket)) {
    return "The panel doesn't reach Docker through a mounted socket, so the container that would do the update couldn't reach it either.";
  }
  if (!['always', 'unless-stopped', 'on-failure'].includes(host.RestartPolicy?.Name)) {
    return 'Docker is not told to keep this container running, so something else may be starting it and would get in the way.';
  }
  const bindings = Object.values(host.PortBindings || {}).flat();
  if (host.PublishAllPorts || bindings.some((binding) => !/^\d+$/.test(binding?.HostPort || ''))) {
    return "The panel's port is picked at random each time its container is made, so its address would change.";
  }
  if (container.Config.Healthcheck?.Test?.[0] === 'NONE' || !container.State.Health) {
    return "This container's health check is switched off, so nothing could tell whether the new version works.";
  }
  try {
    containerSpec({
      container,
      image,
      drivers,
      ref: '',
      targetImageId: '',
      movedTag: null,
      name: '',
      updateId: '',
    });
  } catch {
    return "The panel can't take over this container's network settings.";
  }
  return null;
}

/** What the page and the commands need to know about a container. */
function describeContainer({ container, podman, rootless }) {
  const labels = container.Config.Labels || {};
  const image = parseImage(container.Config.Image);
  const project = labels[COMPOSE];
  let kind = 'docker';
  if (labels.PODMAN_SYSTEMD_UNIT) kind = 'quadlet';
  else if (project || labels['io.podman.compose.project']) kind = podman ? 'podman-compose' : 'compose';
  else if (podman) kind = 'podman';
  return {
    kind,
    name: container.Name.replace(/^\//, ''),
    image,
    imageRef: container.Config.Image,
    /** Changes with the owner's tag: nothing to edit to get the newest version. */
    followsLatest: image.tag === 'latest' && !image.digest,
    official: image.name === IMAGE,
    unit: labels.PODMAN_SYSTEMD_UNIT || null,
    rootless,
    compose: project
      ? {
          project,
          files: (labels[`${COMPOSE}.config_files`] || '').split(',').filter(Boolean),
          dir: labels[`${COMPOSE}.working_dir`] || '',
        }
      : null,
  };
}

/**
 * The commands that bring this install to `version`.
 * @param {ReturnType<typeof describeContainer> | { kind: 'source' | 'unknown', root?: string, checkout?: boolean }} install
 * @param {string} version
 * @param {{ isNewest: boolean }} o
 * @returns {{ before: string | null, lines: string[], after: string | null }}
 */
function commandsFor(install, version, { isNewest }) {
  const tag = `v${version}`;
  const ref = `${IMAGE}:${tag}`;
  if (install.kind === 'source') {
    if (!install.checkout) {
      return {
        before: `Download the source code of ${tag} from its release page and unpack it over the panel's folder. Keep your data folder and your .env file. Then run this there:`,
        lines: ['pnpm install --frozen-lockfile', 'pnpm run build'],
        after: 'Then restart the panel.',
      };
    }
    return {
      before: null,
      lines: [
        `cd ${quoted(install.root)}`,
        'git fetch --tags',
        `git checkout ${tag}`,
        'pnpm install --frozen-lockfile',
        'pnpm run build',
      ],
      after: 'Then restart the panel.',
    };
  }

  if (install.kind !== 'unknown' && !install.official) {
    return {
      before: `Build ${tag} from the source code, in the folder you built this image in, then start the panel from it the way you did before:`,
      lines: ['git fetch --tags', `git checkout ${tag}`, `docker build -t ${quoted(install.imageRef)} .`],
      after: null,
    };
  }

  // With :latest in the owner's file and the newest version wanted, pulling is enough.
  const pullIsEnough = isNewest && (install.kind === 'unknown' || install.followsLatest);
  const edit = (/** @type {string} */ where) => (pullIsEnough ? null : `First set the image to ${ref} in ${where}.`);
  const pulled = pullIsEnough ? `${IMAGE}:latest` : ref;

  if (install.kind === 'quadlet') {
    const user = install.rootless ? '--user ' : '';
    const sudo = install.rootless ? '' : 'sudo ';
    return {
      before: edit('the Image= line of your .container file'),
      lines: [
        `${sudo}podman pull ${pulled}`,
        `${sudo}systemctl ${user}daemon-reload`,
        `${sudo}systemctl ${user}restart ${quoted(install.unit)}`,
      ],
      after: null,
    };
  }
  if (install.kind === 'compose' || install.kind === 'podman-compose') {
    const { files, dir, project } = install.compose || { files: [], dir: '', project: '' };
    const program = install.kind === 'compose' ? 'docker compose' : 'podman-compose';
    // Compose takes both from the first file's folder. Only what differs is spelled out.
    const base = path.posix.dirname((files[0] || '').replace(/\\/g, '/'));
    const usual = path.posix
      .basename(base)
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '');
    const options = [
      ...(files.length && project && project !== usual ? [`-p ${quoted(project)}`] : []),
      ...files.map((file) => `-f ${quoted(file)}`),
      ...(files.length && dir && install.kind === 'compose' && dir.replace(/\\/g, '/') !== base
        ? [`--project-directory ${quoted(dir)}`]
        : []),
    ].join(' ');
    const call = options ? `${program} ${options}` : program;
    return {
      before: edit(files.length ? files.join(' or ') : 'your Compose file'),
      lines: [`${call} pull`, `${call} up -d`],
      after: null,
    };
  }
  if (install.kind === 'unknown') {
    return {
      before: `${edit('your Compose file') || ''} Run this in the folder of your Compose file:`.trim(),
      lines: ['docker compose pull', 'docker compose up -d'],
      after: null,
    };
  }
  const program = install.kind === 'podman' ? 'podman' : 'docker';
  return {
    before: null,
    lines: [
      `${program} pull ${pulled}`,
      `${program} stop ${quoted(install.name)}`,
      `${program} rename ${quoted(install.name)} ${quoted(`${install.name}-old`)}`,
    ],
    after: `Then start the panel with the same ${program} run command as the first time, with the image ${pulled}. Delete ${install.name}-old once the new one works.`,
  };
}

/** The socket the panel talks to Docker through, or null when it isn't one. */
function socketPath() {
  const set = process.env.DOCKER_HOST;
  if (set) return set.startsWith('unix://') ? set.slice('unix://'.length) : null;
  return require('../../docker/connect').detectOptions().socketPath || null;
}

/** Network name -> driver, for the networks a container is in. */
async function networkDrivers(docker, container) {
  const names = Object.keys(container.NetworkSettings.Networks || {});
  const drivers = await Promise.all(
    names.map(async (name) => {
      const id = container.NetworkSettings.Networks[name].NetworkID || name;
      return [name, (await docker.getNetwork(id).inspect()).Driver];
    })
  );
  return Object.fromEntries(drivers);
}

const unknown = (why, command = true) => ({ kind: 'unknown', canUpdate: false, why, hasCommand: command });

/**
 * Look at this panel's own install.
 * @returns {Promise<any>} what describeContainer() says plus { canUpdate, why, hasCommand },
 *   and, for the caller that goes on to update, `raw` (never sent to a page)
 */
async function inspectInstall() {
  const { inContainer, dataIsNotKept } = require('../../storage/dataPersistence');
  if (!inContainer()) {
    return {
      kind: 'source',
      canUpdate: false,
      hasCommand: true,
      why: "This panel runs from its source code, and it doesn't change its own files.",
      root: config.root,
      checkout: fs.existsSync(path.join(config.root, '.git')),
    };
  }
  if (dataIsNotKept()) {
    return unknown(
      "This panel's data folder isn't mapped to a folder or a named volume, so any update would lose every account, server, and backup. Map it first.",
      false
    );
  }

  const { getDocker, isPodmanDaemon } = require('../../docker/connect');
  const id = require('../../docker/ownContainer').ownContainerId();
  if (!id) return unknown("The panel can't tell which container it runs in.");
  const docker = getDocker();
  let container;
  let image;
  let podman;
  let info;
  let drivers;
  try {
    container = await docker.getContainer(id).inspect();
    [image, podman, info, drivers] = await Promise.all([
      docker.getImage(container.Image).inspect(),
      isPodmanDaemon(),
      docker.info(),
      networkDrivers(docker, container),
    ]);
  } catch (err) {
    return unknown(
      err.statusCode === 404
        ? "The panel can't find its own container in the Docker it is connected to."
        : "The panel can't reach Docker right now, and it needs it for an update."
    );
  }
  const rootless = (info.SecurityOptions || []).some((option) => /rootless/.test(option));
  const why = whyNot({ container, image, podman, socketPath: socketPath(), drivers });
  return {
    ...describeContainer({ container, podman, rootless }),
    canUpdate: !why,
    why,
    // A manager has its own button for this, and a pasted command would go around it too.
    hasCommand: !MANAGERS.some(([, matches]) => matches(container.Config.Labels || {})),
    raw: { container, image, drivers },
  };
}

module.exports = { inspectInstall, whyNot, describeContainer, commandsFor, parseImage, networkDrivers, socketPath };
