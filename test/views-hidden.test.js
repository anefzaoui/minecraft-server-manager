'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const VIEWS = path.join(__dirname, '../views');
const CONDITION = /\{\{#(?:if|unless)\b[^}]*\}\}((?:(?!\{\{[#/]).)*)\{\{\/(?:if|unless)\}\}/gs;
const SHOWS = /(?:^|\s)(?:sm|md|lg|xl|2xl):(?:flex|grid|block|contents|table\S*|inline\S*)(?=\s|$)/;

/** The class lists that hide something on a condition, and show it again from some width on. */
function shownAgain(html) {
  const lists = [...html.matchAll(/\bclass="((?:\{\{.*?\}\}|[^"{]|\{(?!\{))*)"/gs)].map((m) => m[1]);
  return lists.filter((list) => {
    const hides = [...list.matchAll(CONDITION)].some((m) =>
      m[1].split(/\{\{else\b[^}]*\}\}/).some((branch) => branch.split(/\s+/).includes('hidden'))
    );
    return hides && SHOWS.test(list.replace(CONDITION, ' '));
  });
}

test('the check knows the pattern', () => {
  assert.equal(shownAgain('<div class="grid sm:flex{{#unless perms.content}} hidden{{/unless}}">').length, 1);
  assert.equal(shownAgain('<div class="{{#if (eq a "b")}}hidden {{/if}}md:grid">').length, 1);
  assert.equal(shownAgain('<div class="{{#if a}}hidden{{else}}sm:flex{{/if}}">').length, 0);
  assert.equal(shownAgain('<div class="hidden sm:flex">').length, 0);
  assert.equal(shownAgain('<div class="grid sm:grid-cols-3 {{#if a}}hidden{{/if}}">').length, 0);
});

test('nothing in a view is hidden on a condition and shown again on a wider screen', () => {
  const found = [];
  for (const name of fs.readdirSync(VIEWS, { recursive: true, encoding: 'utf8' })) {
    if (!name.endsWith('.hbs')) continue;
    for (const list of shownAgain(fs.readFileSync(path.join(VIEWS, name), 'utf8'))) found.push(`${name}: ${list}`);
  }
  assert.deepEqual(found, [], 'sm:flex beats hidden: leave the element out with {{#if}} instead');
});
