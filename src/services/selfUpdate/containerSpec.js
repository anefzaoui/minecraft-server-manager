// @ts-nocheck - dynamic Docker interop; not yet under checkJs (incremental typing).
'use strict';

// The new panel container: the old one as Docker describes it, on another image.
//
// The whole description is taken over, not a list of known settings, so an option nobody
// thought of here still arrives. What is taken out is what the owner didn't set: values that
// came from the old image (its environment, command, labels, health check) must come from the
// new image instead, and values Docker made up for the old container (its id as host name).
// An owner's value that is equal to the old image's can't be told apart from it.
//
// The result holds the owner's environment. It goes to Docker and nowhere else.

const { isDeepStrictEqual } = require('node:util');

/** Marks the containers an update makes. Its value is the update's id. */
const LABEL = 'msm.panel-update';
/** Compose compares this with the image a tag points at, and rebuilds when they differ. */
const COMPOSE_IMAGE_LABEL = 'com.docker.compose.image';

/** Docker writes "nothing" as null, '', [] or {}, depending on the version and the field. */
function isEmpty(value) {
  if (value === null || value === undefined || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === 'object' && Object.keys(value).length === 0;
}
const same = (a, b) => (isEmpty(a) && isEmpty(b)) || isDeepStrictEqual(a, b);

/** The entries of `own` that `image` doesn't have with the same value. */
const without = (own, image) =>
  Object.fromEntries(
    Object.entries(own || {}).filter(([key, value]) => !(key in (image || {}) && same(value, image[key])))
  );

/** Where a bind like "/srv/data:/data:rw" or "C:\\data:/data" ends up in the container. */
function bindTarget(bind) {
  const m = /^(?:[A-Za-z]:[\\/][^:]*|[^:]+):([^:]+)(?::[^:]*)?$/.exec(bind);
  return m ? m[1] : bind;
}
const trimmed = (dir) => String(dir).replace(/(?<=.)\/+$/, '');

function configFrom(container, image, { movedTag, targetImageId, updateId }) {
  const own = structuredClone(container.Config);
  const base = image.Config || {};

  // From the image, unless the owner chose something else. OnBuild and ArgsEscaped are never
  // the owner's.
  for (const key of ['User', 'WorkingDir', 'Healthcheck', 'StopSignal', 'Shell', 'OnBuild', 'ArgsEscaped']) {
    if (key === 'OnBuild' || key === 'ArgsEscaped' || same(own[key], base[key])) delete own[key];
  }
  // A changed entrypoint switches the image's command off, so then both are the owner's.
  if (same(own.Entrypoint, base.Entrypoint)) {
    delete own.Entrypoint;
    if (same(own.Cmd, base.Cmd)) delete own.Cmd;
  }
  const inherited = new Set(base.Env || []);
  own.Env = (own.Env || []).filter((entry) => !inherited.has(entry));

  own.Labels = without(own.Labels, base.Labels);
  delete own.Labels[LABEL];
  own.Labels[LABEL] = updateId;
  // The owner's tag now means the new image. Compose must see that, or its next `up` would
  // make the container again. With a fixed version in the Compose file it stays as it is.
  if (movedTag && own.Labels[COMPOSE_IMAGE_LABEL]) own.Labels[COMPOSE_IMAGE_LABEL] = targetImageId;

  const published = container.HostConfig.PortBindings || {};
  own.ExposedPorts = Object.fromEntries(
    Object.entries(own.ExposedPorts || {}).filter(([port]) => port in published || !(base.ExposedPorts || {})[port])
  );
  own.Volumes = without(own.Volumes, base.Volumes);

  // Docker's own choice, the start of the id. A new container gets a new one.
  if (own.Hostname === container.Id.slice(0, 12)) delete own.Hostname;
  return own;
}

function hostConfigFrom(container) {
  const host = structuredClone(container.HostConfig);
  delete host.ContainerIDFile; // a file the docker command writes
  // Until it has proved itself, nothing but the helper starts it. The owner's policy follows.
  host.RestartPolicy = { Name: 'no', MaximumRetryCount: 0 };
  // Described as "/other:/this/alias", asked for as "other:alias".
  if (host.Links) {
    host.Links = host.Links.map((link) => {
      const [other, alias] = link.split(':');
      return `${other.replace(/^\//, '')}:${String(alias || other)
        .split('/')
        .pop()}`;
    });
  }

  // A volume without a name of its own belongs to one container: name it, or the new
  // container would get an empty one.
  host.Mounts = (host.Mounts || []).filter((mount) => mount.Type !== 'volume' || mount.Source);
  if (!host.Mounts.length) delete host.Mounts;
  const covered = new Set(
    [...(host.Binds || []).map(bindTarget), ...(host.Mounts || []).map((mount) => mount.Target)].map(trimmed)
  );
  const unnamed = (container.Mounts || []).filter(
    (mount) => mount.Type === 'volume' && mount.Name && !covered.has(trimmed(mount.Destination))
  );
  if (unnamed.length) {
    host.Binds = [
      ...(host.Binds || []),
      ...unnamed.map((mount) => `${mount.Name}:${mount.Destination}${mount.RW === false ? ':ro' : ''}`),
    ];
  }
  return host;
}

/** One network as the owner set it up, without the addresses Docker handed out. */
function endpointFrom(container, endpoint, { isMain, driver }) {
  const out = {};
  for (const key of ['IPAMConfig', 'Links', 'DriverOpts', 'GwPriority']) {
    if (!isEmpty(endpoint[key]) && endpoint[key] !== 0) out[key] = structuredClone(endpoint[key]);
  }
  const aliases = (endpoint.Aliases || []).filter((alias) => alias !== container.Id.slice(0, 12));
  if (aliases.length) out.Aliases = aliases;
  // Docker says which hardware address the owner chose for the main network only. On a macvlan
  // the router sees it and may know it, so there it stays the same either way.
  const mac = (isMain && container.Config.MacAddress) || (driver === 'macvlan' && endpoint.MacAddress);
  if (mac) out.MacAddress = mac;
  return out;
}

/**
 * @param {object} o
 * @param {object} o.container       the old container, as inspected while it runs
 * @param {object} o.image           the image it was made from, as inspected
 * @param {Record<string, string>} o.drivers network name -> driver
 * @param {string} o.ref             the image name for the new one
 * @param {string} o.targetImageId
 * @param {string | null} o.movedTag see stateFile.js
 * @param {string} o.name
 * @param {string} o.updateId
 * @param {boolean} [o.oneNetwork]  Docker before 25 takes only one network at creation
 * @returns {{ create: object, connect: { network: string, endpoint: object }[] }}
 *   what to create, and the networks to connect it to before it starts
 */
function containerSpec({ container, image, drivers, ref, targetImageId, movedTag, name, updateId, oneNetwork }) {
  const HostConfig = hostConfigFrom(container);
  const create = {
    name,
    ...configFrom(container, image, { movedTag, targetImageId, updateId }),
    Image: ref,
    HostConfig,
  };

  const mode = HostConfig.NetworkMode || 'default';
  if (mode === 'host' || mode === 'none') return { create, connect: [] };
  if (mode.startsWith('container:')) throw new Error("The panel uses another container's network.");

  const networks = container.NetworkSettings.Networks || {};
  const isDefaultBridge = mode === 'default' || mode === 'bridge';
  const main = Object.keys(networks).find((key) =>
    isDefaultBridge ? key === 'bridge' : key === mode || networks[key].NetworkID === mode
  );
  if (!main) throw new Error('The panel is no longer in the network it was started with.');
  const endpoints = Object.entries(networks).map(([key, endpoint]) => [
    key,
    endpointFrom(container, endpoint, { isMain: key === main, driver: drivers[key] }),
  ]);
  const atCreation = endpoints.filter(([key]) => key === main || !oneNetwork);
  create.NetworkingConfig = { EndpointsConfig: Object.fromEntries(atCreation) };
  return {
    create,
    connect: endpoints
      .filter((entry) => !atCreation.includes(entry))
      .map(([network, endpoint]) => ({ network, endpoint })),
  };
}

module.exports = { containerSpec, LABEL, COMPOSE_IMAGE_LABEL };
