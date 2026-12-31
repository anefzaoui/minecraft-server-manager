'use strict';

// Where Geyser listens inside a server's container, and how it is told.
//
// Bedrock's network layer (NetherNet) sends players the address and port the game
// runs on, and Geyser only knows its own port. So the port inside the container
// is the same number as the one on this machine: with 19133 mapped to 19132,
// Geyser would send players to 19132, which is another server's port or nobody's.
// Players find the server over TCP and play over UDP, so it needs both.

/** Bedrock's own default, and Geyser's. */
const BEDROCK_PORT = 19132;

/** Ports something else listens on inside a server's container: the game, RCON, and the live map. */
const TAKEN_INSIDE = new Set([25565, 25575, 8100]);

/** Whether a port can be a server's Bedrock port at all, free or not. */
const usableForBedrock = (/** @type {number} */ port) => !TAKEN_INSIDE.has(port);

/**
 * The port Geyser listens on inside the container for a Bedrock port on this
 * machine. A server that was given one of the ports in TAKEN_INSIDE before they
 * were refused keeps Geyser's default inside.
 * @param {number} hostPort
 */
function bedrockContainerPort(hostPort) {
  return usableForBedrock(hostPort) ? hostPort : BEDROCK_PORT;
}

/**
 * JVM_DD_OPTS with the system properties Geyser reads at startup: its port, and
 * NetherNet, which older configs leave off. They win over Geyser's config file,
 * and a server without Geyser ignores them. The port goes last so that it beats
 * one set by hand, which could only point away from the published port. The
 * transport stays the owner's when they set one.
 * @param {Record<string, string>} env
 * @param {number} hostPort
 */
function geyserProperties(env, hostPort) {
  const own = String(env.JVM_DD_OPTS || '').trim();
  const parts = own ? [own] : [];
  if (!`${own} ${env.JVM_OPTS || ''} ${env.JVM_XX_OPTS || ''}`.includes('geyserTransport')) {
    parts.push('geyserTransport=nethernet');
  }
  parts.push(`geyserUdpPort=${bedrockContainerPort(hostPort)}`);
  return parts.join(' ');
}

module.exports = { BEDROCK_PORT, usableForBedrock, bedrockContainerPort, geyserProperties };
