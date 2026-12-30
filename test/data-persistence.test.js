'use strict';

// Which mounts keep the panel's data when its container is replaced (#145). The
// lines are from real containers: /proc/self/mountinfo of the panel image.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { whatHolds, dataIsNotKept } = require('../src/storage/dataPersistence');

const ROOT = '700 600 0:60 / / rw,relatime master:1 - overlay overlay rw,lowerdir=/x';
const SOCK = '710 700 8:1 /run/docker.sock /run/docker.sock rw - ext4 /dev/sda1 rw';
const HEX = '3f1c9a7be0d24c5f8a6b7c8d9e0f112233445566778899aabbccddeeff001122';
const info = (...lines) => [ROOT, SOCK, ...lines].join('\n');

test('a folder of the host, a named volume and a whole dataset are kept', () => {
  for (const line of [
    '720 700 8:1 /opt/msm/data /data rw,relatime - ext4 /dev/sda1 rw',
    '720 700 8:1 /var/lib/docker/volumes/msm_data/_data /data rw,relatime master:1 - ext4 /dev/sda1 rw',
    '720 700 0:55 / /data rw,noatime - zfs tank/apps/msm rw,xattr',
    '720 700 8:1 /srv/my\\040data /data rw - ext4 /dev/sda1 rw',
  ])
    assert.equal(whatHolds(info(line), '/data'), 'kept', line);
});

test('the throwaway volume Docker makes for an unmapped /data is not kept', () => {
  assert.equal(
    whatHolds(info(`720 700 8:1 /var/lib/docker/volumes/${HEX}/_data /data rw - ext4 /dev/sda1 rw`), '/data'),
    'unnamed-volume'
  );
  // Docker's own folder on a partition of its own.
  assert.equal(whatHolds(info(`720 700 8:2 /volumes/${HEX}/_data /data rw - ext4 /dev/sdb1 rw`), '/data'), 'unnamed-volume');
});

test('no mount at all means the data lives in the container', () => {
  assert.equal(whatHolds(info(), '/data'), 'container');
  assert.equal(whatHolds(info('720 700 8:1 /srv /database rw - ext4 /dev/sda1 rw'), '/data'), 'container');
});

test('the closest mount counts, and a mount on top hides the one below', () => {
  const lost = `720 700 8:1 /var/lib/docker/volumes/${HEX}/_data /data rw - ext4 /dev/sda1 rw`;
  assert.equal(whatHolds(info(lost, '730 720 8:1 /opt/msm /data rw - ext4 /dev/sda1 rw'), '/data'), 'kept');
  assert.equal(whatHolds(info('715 700 8:1 /srv /mnt rw - ext4 /dev/sda1 rw'), '/mnt/msm/data'), 'kept');
});

test('nothing to go by, or no container, warns about nothing', () => {
  assert.equal(whatHolds('', '/data'), 'kept');
  assert.equal(typeof dataIsNotKept(), 'boolean');
});
