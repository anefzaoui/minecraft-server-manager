'use strict';

// The ports a person picks for a new server, spread into every request schema
// that creates one (wizard, from-pack, from-mods, from-zip, blueprint import).
// Shape only: whether they are free is checked in services/servers.js, under the
// lock that also reserves them.

const { z } = require('zod');

const hostPort = z.coerce.number().int().min(1024).max(65535).optional();

const newServerPortsSchema = {
  portGame: hostPort,
  // Without a number, withBedrock lets the panel pick the next free one.
  portBedrock: hostPort,
  withBedrock: z.coerce.boolean().optional(),
};

/** Those fields of a parsed request, as createServer() takes them. */
const newServerPorts = (/** @type {any} */ input) => ({
  portGame: input.portGame,
  portBedrock: input.portBedrock,
  withBedrock: input.withBedrock,
});

module.exports = { newServerPortsSchema, newServerPorts };
