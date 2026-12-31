'use strict';

// The dates in the panel's pages (public/js/lib/datetime.js), from every form
// they come in: the database, ISO, and the server's own ban files.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const browserModule = require('./helpers/browserModule');

test('a ban date reads as the same moment as the other forms', async () => {
  const { formatDateTime, timeAgo } = await browserModule('datetime');
  const utc = { timeZone: 'UTC' };
  const expected = formatDateTime(Date.UTC(2026, 11, 25, 12), utc);
  assert.match(expected, /2026/);
  for (const form of [
    '2026-12-25 12:00:00',
    '2026-12-25 12:00:00 +0000',
    '2026-12-25 14:00:00 +0200',
    '2026-12-25 07:00:00 -05:00',
    '2026-12-25T12:00:00.000Z',
  ]) {
    assert.equal(formatDateTime(form, utc), expected, form);
  }
  assert.equal(formatDateTime('forever', utc), '');
  assert.equal(timeAgo('(unknown)'), '');
});

test('a timezone reads as people say it', async () => {
  const { timezoneName } = await browserModule('datetime');
  const winter = Date.UTC(2026, 0, 5);
  assert.equal(timezoneName('Etc/GMT-1', winter), 'UTC+1');
  assert.equal(timezoneName('Etc/GMT+5', winter), 'UTC-5');
  assert.equal(timezoneName('UTC', winter), 'UTC');
  assert.equal(timezoneName('America/New_York', winter), 'America/New York (UTC-5)');
  assert.equal(timezoneName('Europe/Paris', Date.UTC(2026, 6, 5)), 'Europe/Paris (UTC+2)');
});
