'use strict';

// What the server's memory settings mean for the number the panel shows.
//
// Issue #25: a modded server "sat at 12 GB of RAM with nobody playing". The
// image hands MEMORY to Java as BOTH the starting (-Xms) and the maximum (-Xmx)
// heap, and Java fills a heap it was given up front within the first minute of
// world generation - measured live: a 2 GB heap reads 2.5 GB with Aikar's flags
// AND 2.5 GB with no flags at all. The presets' -XX:+AlwaysPreTouch only makes
// the jump instantaneous. The setting that actually lowers idle memory is a
// smaller starting heap (INIT_MEMORY): the same server read 1.35 GB with
// INIT_MEMORY=512M (1.25 GB with no preset at all). So the note the meters
// show keys on "starting heap equals maximum heap", not on which flag preset is
// on. Re-measured for the PR on Paper 1.21.1 at 0/30/60/120/180 s after "Done":
// the figures moved by under 50 MB over those three minutes.

const SIZE_RE = /^\s*(\d+(?:\.\d+)?)\s*([kmgt]?)b?\s*$/i;
const UNIT_MB = { '': 1, k: 1 / 1024, m: 1, g: 1024, t: 1024 * 1024 };

/**
 * A JVM memory size ("512M", "4G", "4096", "2g") in megabytes, or null when it
 * cannot be read (empty, a percentage, junk). A bare number is taken as MB,
 * which is how the panel's own size fields store values.
 * @param {unknown} raw
 * @returns {number | null}
 */
function parseMemMb(raw) {
  if (raw == null) return null;
  const m = SIZE_RE.exec(String(raw));
  if (!m) return null;
  const mb = Number(m[1]) * UNIT_MB[m[2].toLowerCase()];
  return Number.isFinite(mb) && mb > 0 ? Math.round(mb) : null;
}

/**
 * How the JVM will treat its heap, from the server row's env + heap setting.
 * @param {Record<string, string> | null | undefined} env
 * @param {number} heapMb  the panel's "Memory for Minecraft" value
 * @returns {{ heapMb: number, initMb: number, growsOnDemand: boolean, note: string | null }}
 */
function heapPlan(env, heapMb) {
  const e = env || {};
  const maxMb = parseMemMb(e.MAX_MEMORY) || Number(heapMb) || 0;
  const initMb = parseMemMb(e.INIT_MEMORY) || maxMb;
  const growsOnDemand = initMb < maxMb;
  let note = null;
  if (maxMb > 0) {
    note = growsOnDemand
      ? `Minecraft starts with ${initMb} MB and takes up to ${maxMb} MB as the world needs it.`
      : `Minecraft takes all of its ${maxMb} MB when it starts and keeps them, even when nobody is playing. That is normal. To let it grow as needed, set a smaller "Memory at the Start" on Settings → Configuration.`;
  }
  return { heapMb: maxMb, initMb, growsOnDemand, note };
}

module.exports = { parseMemMb, heapPlan };
