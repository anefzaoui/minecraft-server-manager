'use strict';

// Which container the panel itself runs in. The kernel's mount table names it: Docker and
// Podman mount /etc/hostname, /etc/hosts and /etc/resolv.conf from a folder named after the
// container's id. The host name is only the second guess, because the owner can set it.

const fs = require('node:fs');
const os = require('node:os');
const { inContainer } = require('../storage/dataPersistence');

const NAMED_AFTER_IT = new Set(['/etc/hostname', '/etc/hosts', '/etc/resolv.conf']);

/**
 * @param {string} mountinfo the text of /proc/self/mountinfo
 * @param {string} hostname
 * @returns {string | null} a full or a 12-digit container id
 */
function findId(mountinfo, hostname) {
  for (const line of mountinfo.split('\n')) {
    const [, , , root, point] = line.split(' ');
    const id = NAMED_AFTER_IT.has(point) && /\/([0-9a-f]{64})\//.exec(root);
    if (id) return id[1];
  }
  return /^[0-9a-f]{12}$/.test(hostname) ? hostname : null;
}

let own;
/** The panel's own container id, or null outside a container or when nothing says. */
function ownContainerId() {
  if (own === undefined) {
    let mounts = '';
    try {
      mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8');
    } catch {
      /* not Linux */
    }
    own = inContainer() ? findId(mounts, os.hostname()) : null;
  }
  return own;
}

module.exports = { findId, ownContainerId };
