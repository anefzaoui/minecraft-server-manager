'use strict';

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/env');
const { Cron } = require('croner');
const { cronText } = require('../src/utils/cronText');
const browserModule = require('./helpers/browserModule');

let form;
before(async () => {
  form = await browserModule('cronForm');
});

test('a cron expression people use reads as words', () => {
  const words = {
    '* * * * *': 'Every minute',
    '*/15 * * * *': 'Every 15 minutes',
    '0 * * * *': 'Every hour',
    '1 * * * *': 'Every hour, 1 minute past',
    '30 */6 * * *': 'Every 6 hours, 30 minutes past',
    '0 4 * * *': 'Every day at 04:00',
    '5 16 * * 1': 'Every Monday at 16:05',
    '0 4 * * 1,3,FRI': 'Every Monday, Wednesday, and Friday at 04:00',
    '0 4 * * 6,0': 'Every Saturday and Sunday at 04:00',
    '0 4 * * 1-5': 'Monday to Friday at 04:00',
    '0 4 * * 0-6': 'Every day at 04:00',
    '0 4 * * 7': 'Every Sunday at 04:00',
    '30 3 15 * *': 'Every month on day 15 at 03:30',
  };
  for (const [cron, text] of Object.entries(words)) assert.equal(cronText(cron), text, cron);
});

test('one it cannot say correctly gets no words', () => {
  // */7 starts over each hour, and with both a day and a weekday either one is enough.
  for (const cron of [
    '*/7 * * * *',
    '0 */5 * * *',
    '0 4 1 * 1',
    '0 4 * 6 *',
    '0 0 4 * * *',
    '0 4,16 * * *',
    '0 25 * * *',
    '0 4 * * 5-1',
    'x',
    '',
    null,
  ])
    assert.equal(cronText(cron), null, String(cron));
});

test('what the form builds is valid and comes back as it was chosen', () => {
  const choices = [
    { repeat: 'hour', minute: 15 },
    { repeat: 'hours', hours: 8, minute: 0 },
    { repeat: 'day', time: '04:05' },
    { repeat: 'week', weekday: 0, time: '23:59' },
    { repeat: 'month', day: 31, time: '00:00' },
  ];
  for (const parts of choices) {
    const { cron } = form.toCron(parts);
    assert.deepEqual(form.fromCron(cron), parts);
    assert.ok(new Cron(cron, { paused: true }).nextRun());
    assert.ok(cronText(cron), `${cron} has words`);
  }
});

test('an expression no choice can say stays as it was written', () => {
  for (const cron of [
    '*/10 * * * *',
    '0 */5 * * *',
    '0 4 1 * 1',
    '0 4 * * 1-5',
    '0 4 * 6 *',
    '0 0 4 * * *',
    '99 4 * * *',
  ])
    assert.deepEqual(form.fromCron(cron), { repeat: 'custom', cron });
});

test('something missing names its field', () => {
  assert.equal(form.toCron({ repeat: 'custom', cron: ' ' }).field, 'cron');
  assert.equal(form.toCron({ repeat: 'hour', minute: '60' }).field, 'minute');
  assert.equal(form.toCron({ repeat: 'hour', minute: '' }).field, 'minute');
  assert.equal(form.toCron({ repeat: 'day', time: '' }).field, 'time');
  assert.equal(form.toCron({ repeat: 'month', day: '32', time: '04:00' }).field, 'day');
});
