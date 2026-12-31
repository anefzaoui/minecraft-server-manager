// What to say about an extra port row, and about a mod whose port is missing.
// No DOM and no imports, so test/port-hints.test.js runs this same file in Node.

/**
 * @typedef {{ hostPort: number, containerPort: number, protocol: string }} PortRow
 * @typedef {{ name: string, hostPort: number, containerPort: number, protocol: string, config: string | null, taken: boolean }} NeededPort
 */

const GEYSER_PORT = 19132;

const covers = (row, protocol) => row.protocol === 'both' || row.protocol === protocol;

const sameDigits = (a, b) => [...String(a)].sort().join('') === [...String(b)].sort().join('');

/** The rows that already let players reach this mod. */
const leadsTo = (row, need) =>
  row.hostPort === need.hostPort && row.containerPort === need.containerPort && covers(row, need.protocol);

/** The row somebody most likely meant for this mod, or -1. */
export function rowMeantFor(rows, need) {
  const byContainer = rows.findIndex((row) => row.containerPort === need.containerPort);
  return byContainer !== -1 ? byContainer : rows.findIndex((row) => row.hostPort === need.hostPort);
}

/**
 * The mods no row leads to yet.
 * @param {PortRow[]} rows
 * @param {NeededPort[]} needed
 */
export function missingPorts(rows, needed) {
  return needed.filter((need) => !rows.some((row) => leadsTo(row, need)));
}

/**
 * A hint for a row whose two numbers differ, or null. That is allowed, so never
 * an error: `warn` is only for a pair that is most likely a mistake. A row for
 * Geyser gets one too, since the Bedrock port does that job better.
 * @param {PortRow} row
 * @param {NeededPort[]} [needed]
 * @returns {{ text: string, warn: boolean } | null}
 */
export function portRowHint({ hostPort, containerPort, protocol }, needed = []) {
  if (!hostPort || !containerPort) return null;
  if (containerPort === GEYSER_PORT) {
    return {
      text: "Port 19132 is Geyser's. Set a Bedrock port on this page instead: it opens TCP and UDP, and Geyser needs both.",
      warn: false,
    };
  }
  if (hostPort === containerPort) return null;
  const mod = needed.find((need) => need.containerPort === containerPort || need.hostPort === hostPort);
  if (mod) {
    if (leadsTo({ hostPort, containerPort, protocol }, mod)) return null;
    const both =
      mod.hostPort === mod.containerPort
        ? `both numbers should be ${mod.hostPort}`
        : `the row should lead from ${mod.hostPort} to ${mod.containerPort}`;
    return { text: `For ${mod.name}, ${both}.`, warn: true };
  }
  if (sameDigits(hostPort, containerPort)) {
    return {
      text: `Swapped digits? ${hostPort} and ${containerPort} have the same digits in a different order. If you meant one port, use the same number twice.`,
      warn: true,
    };
  }
  return {
    text: `The two numbers differ: players use ${hostPort}, and the mod or plugin has to listen on ${containerPort}. That's fine if you want it that way. Voice chat mods usually need the same number twice.`,
    warn: false,
  };
}
