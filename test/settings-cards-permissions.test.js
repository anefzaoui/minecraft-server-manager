'use strict';

// The settings page: who gets which card. The port card belongs to people who may
// change settings, the Docker card to admins only.

const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app');

let admin;
let operator;
let serverId;

test.before(async () => {
  await app.start();
  admin = await app.adminCookie();
  const auth = require('../src/services/auth');
  await auth.createUser({ username: 'cardsop', password: 'operatorpass123', role: 'operator' }, { actor: 'test' });
  const r = await app.req('POST', '/login', { body: { username: 'cardsop', password: 'operatorpass123' } });
  operator = (r.setCookie || []).map((c) => c.split(';')[0]).join('; ');
  const s = await app.seedServer('srv_cards');
  serverId = typeof s === 'string' ? s : s.id;
});
test.after(() => app.stop());

const page = async (cookie) => {
  const r = await app.req('GET', `/servers/${serverId}/settings`, { cookie });
  assert.equal(r.status, 200);
  return r.text;
};

test('an admin gets the port card and the Docker card', async () => {
  const html = await page(admin);
  assert.match(html, /data-port-card/);
  assert.match(html, /Advanced Docker Settings/);
});

test('an operator gets the port card and no Docker card', async () => {
  const html = await page(operator);
  assert.match(html, /data-port-card/);
  assert.doesNotMatch(html, /Advanced Docker Settings/);
});
