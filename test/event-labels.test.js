'use strict';

// The history shows words, never an internal name such as "outside-power".

const h = require('./helpers/app');
const test = require('node:test');
const assert = require('node:assert/strict');
const { actorLabel, eventLabel, eventText } = require('../src/events/labels');
const { recordEvent } = require('../src/events');

test('event types read as words', () => {
  assert.equal(eventLabel('backup-created'), 'Backup Created');
  assert.equal(eventLabel('api-token-created'), 'API Token Created');
  assert.equal(eventLabel('oom'), 'Out of Memory');
  assert.equal(eventLabel('mc-version-held'), 'Minecraft Version Kept');
  assert.equal(eventLabel('asleep'), 'Fell Asleep');
  assert.equal(eventLabel('constructor'), 'Constructor', "an object's own names are no labels");
  assert.equal(eventLabel(undefined), '');
});

test('who did it and what was said read as words', () => {
  assert.equal(actorLabel('system'), 'The panel');
  assert.equal(actorLabel('scheduler'), 'A schedule');
  assert.equal(actorLabel('wizard:Steve'), 'Steve, through the chatbot');
  assert.equal(actorLabel('alex'), 'alex');
  assert.equal(actorLabel('constructor'), 'constructor');
  assert.equal(eventText('chat-sent', 'Chat (say) → @a: Tea: at 5.'), 'To everyone: Tea: at 5.');
  assert.equal(eventText('chat-sent', 'Chat (tellraw) → Steve: Hi.'), 'To Steve: Hi.');
  assert.equal(eventText('rcon', 'Chat (say) → @a: Hi.'), 'Chat (say) → @a: Hi.');
});

test('Activity shows the words and still filters by the type', async () => {
  await h.start();
  const cookie = await h.adminCookie();
  recordEvent({ type: 'outside-power', summary: 'Start asked for with an API key.' });
  recordEvent({ type: 'tmp-clean', summary: 'Cleaned temporary files.' });
  const all = (await h.req('GET', '/activity', { cookie })).text;
  assert.match(all, /class="badge">API or Discord Action</);
  assert.match(all, /data-choices="[^"]*API or Discord Action/);
  assert.doesNotMatch(all, />outside-power</);
  const one = (await h.req('GET', '/activity?f.type=Temporary+Files+Cleaned', { cookie })).text;
  assert.match(one, /class="badge">Temporary Files Cleaned</);
  assert.doesNotMatch(one, /Start asked for/);

  // Shown in words; the filter and the export keep what is stored.
  recordEvent({ type: 'chat-sent', actor: 'scheduler', summary: 'Chat (say) → @a: Tea time.' });
  const mine = (await h.req('GET', '/activity?f.who=scheduler', { cookie })).text;
  assert.match(mine, />To everyone: Tea time\.</);
  assert.match(mine, />A schedule</);
  assert.doesNotMatch(mine, /@a|>scheduler</);
  const file = (await h.req('GET', '/api/events/export?format=csv', { cookie })).text;
  assert.match(file, /scheduler.*Chat \(say\) → @a: Tea time\./);
  await h.stop();
});
