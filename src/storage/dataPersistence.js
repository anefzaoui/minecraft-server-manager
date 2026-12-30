'use strict';

// Is the panel's data folder still there after its container is replaced (#145)?
// The image declares VOLUME /data, so a container started without mapping it gets
// a throwaway volume: everything works until some setup (TrueNAS apps, "recreate"
// in a container UI) makes a new container, and the panel comes back empty.
//
// The kernel says what is mounted where, so this needs no Docker: an unnamed
// volume's folder is named by 64 hex digits, a named one by its name.

const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');

let container;
/** Whether the panel itself runs in a Docker or Podman container. */
function inContainer() {
  container ??= fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv');
  return container;
}

/**
 * What holds `dir`, from the text of /proc/self/mountinfo.
 * @param {string} mountinfo
 * @param {string} dir
 * @returns {'kept' | 'unnamed-volume' | 'container'}
 */
function whatHolds(mountinfo, dir) {
  let best = { point: '', source: '' };
  for (const line of mountinfo.split('\n')) {
    // id, parent, major:minor, root (the path on the mounted filesystem), mount point
    const [, , , root, point] = line.split(' ');
    if (!point) continue;
    const mount = point.replace(/\\(\d{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
    const inside = mount === '/' || dir === mount || dir.startsWith(`${mount}/`);
    // On a tie the later line wins: it is mounted on top.
    if (inside && mount.length >= best.point.length) best = { point: mount, source: root };
  }
  if (!best.point) return 'kept'; // nothing to go by: don't warn on a guess
  if (best.point === '/') return 'container';
  return /\/volumes\/[0-9a-f]{64}\/_data(\/|$)/.test(best.source) ? 'unnamed-volume' : 'kept';
}

let lost = null;
/**
 * True when the panel runs in a container and its data goes away with it. Mounts
 * don't change while a container runs, so this is read once.
 */
function dataIsNotKept() {
  if (lost === null) {
    try {
      const dir = path.resolve(config.dataDir);
      lost = inContainer() && whatHolds(fs.readFileSync('/proc/self/mountinfo', 'utf8'), dir) !== 'kept';
    } catch {
      lost = false;
    }
  }
  return lost;
}

module.exports = { inContainer, whatHolds, dataIsNotKept };
