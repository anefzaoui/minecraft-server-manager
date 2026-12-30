'use strict';

// The pull request description check (scripts/ci/pr-body.js) and what it does about an outside
// author's missing screenshots (scripts/ci/pr-gate.js). GitHub is a fake here.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { check, visible, REPO } = require('../scripts/ci/pr-body');
const gate = require('../scripts/ci/pr-gate');

const VERIFIED = 'Verified: a panel from source, Paper 1.21.4\nNot verified: nothing left\n';
const PICTURE = '![after](https://github.com/user-attachments/assets/0a1b)\n';
const PAGE = 'views/backups.hbs';
const rules = (pr) => check({ files: [], ...pr }).map((r) => `${r.level} ${r.rule}`);

test('a described change with nothing on screen passes', () => {
  assert.deepEqual(rules({ body: VERIFIED, files: ['src/services/backups.js', 'docs/backups.md'] }), []);
});

test("the template's own placeholders are not answers", () => {
  const template = fs.readFileSync(path.join(__dirname, '..', '.github', 'PULL_REQUEST_TEMPLATE.md'), 'utf8');
  assert.deepEqual(rules({ body: template, files: [PAGE], fork: false }), [
    'error pr-verified',
    'error pr-screenshots',
  ]);
});

test('an answer may be a list under its label, but the next label is not one', () => {
  assert.deepEqual(rules({ body: 'Verified:\n- Vanilla 1.12.2, from source\n\nNot verified: arm64' }), []);
  assert.deepEqual(rules({ body: 'Verified:\nNot verified: arm64' }), ['warning pr-verified']);
  assert.deepEqual(rules({ body: '**Verified:** from source\n**Not verified:** arm64' }), []);
});

test('a visible change needs a picture or a reason with words in it', () => {
  const shot = (extra, files = [PAGE]) => rules({ body: VERIFIED + extra, files });
  assert.deepEqual(shot(''), ['error pr-screenshots']);
  assert.deepEqual(shot(PICTURE), []);
  assert.deepEqual(shot(`<img width="600" src="https://raw.githubusercontent.com/${REPO}/pr-shots/9/a.png">`), []);
  assert.deepEqual(shot('![badge](https://example.com/a.png)'), ['error pr-screenshots']);
  assert.deepEqual(shot('Screenshots: none (n/a)'), ['error pr-screenshots']);
  assert.deepEqual(shot('Screenshots: none (only the log filter changed)'), []);
  assert.deepEqual(shot(`<!-- ${PICTURE} -->`), ['error pr-screenshots']);
});

test('the files people see are the pages, their scripts and styles, and the settings labels', () => {
  const seen = [
    PAGE,
    'public/js/pages/console.js',
    'assets/css/input.css',
    'src/config/field-catalog/packs.js',
    'website/src/pages/index.astro',
  ];
  const unseen = ['src/services/backups.js', 'test/ui.test.js', 'docs/backups.md', 'public/vendor/chart.umd.js'];
  assert.deepEqual(
    visible([...seen, ...unseen]).map(([file]) => file),
    seen
  );
});

test("an outside author's new feature links its issue; the maintainer's need not", () => {
  const pr = { title: 'feat(backups): keep fewer', body: VERIFIED };
  assert.deepEqual(rules({ ...pr, user: { login: 'someone' } }), ['error pr-feature-issue']);
  assert.deepEqual(rules({ ...pr, body: `${VERIFIED}Refs #90`, user: { login: 'someone' } }), []);
  assert.deepEqual(rules({ ...pr, user: { login: 'anefzaoui' } }), []);
  assert.deepEqual(rules({ ...pr, title: 'fix: features list', user: { login: 'someone' } }), []);
});

test('a description written by Claude Code names its row and never closes an issue', () => {
  const footer = '\nGenerated with [Claude Code](https://claude.com/claude-code)';
  assert.deepEqual(rules({ body: `${VERIFIED}Closes #12${footer}`, fork: false }), [
    'warning pr-rulebook',
    'error pr-refs',
  ]);
  assert.deepEqual(rules({ body: `${VERIFIED}Rulebook: bug-fixer\nRefs #12${footer}` }), []);
  assert.deepEqual(rules({ body: `${VERIFIED}Closes #12` }), []);
});

test("a path with a person's account name is caught, a made-up one is not", () => {
  const at = (text) => rules({ body: VERIFIED + text });
  assert.deepEqual(at('Ran in C:\\Users\\Jane Doe\\msm'), ['warning pr-private-path']);
  assert.deepEqual(at('Ran in /home/jane/msm'), ['warning pr-private-path']);
  assert.deepEqual(at('Ran in /home/<user>/msm, C:\\Users\\you\\msm, https://example.com/home/page'), []);
});

test("a bot's pull request is skipped", () => {
  assert.deepEqual(rules({ user: { login: 'dependabot[bot]', type: 'Bot' }, files: [PAGE] }), []);
});

/** A GitHub that remembers what was written to it. */
function fakeGitHub(pr, files, comments = []) {
  const writes = [];
  const write =
    (name) =>
    async (...args) =>
      void writes.push([name, ...args]);
  return {
    writes,
    apply: true,
    pull: async () => pr,
    files: async () => files.map((filename) => ({ filename, status: 'modified' })),
    comments: async () => comments,
    comment: write('comment'),
    editComment: write('editComment'),
    addLabel: write('addLabel'),
    removeLabel: write('removeLabel'),
    draft: write('draft'),
  };
}
const quiet = { repo: REPO, log: () => {} };
const openPr = (extra) => ({
  number: 7,
  node_id: 'PR_7',
  state: 'open',
  draft: false,
  title: 'fix(ui): tidy the backups page',
  body: VERIFIED,
  user: { login: 'someone', type: 'User' },
  author_association: 'CONTRIBUTOR',
  head: { repo: { full_name: 'someone/minecraft-server-manager' } },
  labels: [],
  ...extra,
});

test('an outside pull request without screenshots is asked once, labelled and drafted', async () => {
  const gh = fakeGitHub(openPr(), [PAGE]);
  assert.equal(await gate.run(gh, 7, quiet), 1);
  assert.deepEqual(
    gh.writes.map(([name]) => name),
    ['comment', 'addLabel', 'draft']
  );
  const asked = gh.writes[0][2];
  assert.ok(asked.startsWith(gate.MARKER) && asked.includes(PAGE));

  const ours = { id: 1, user: { login: 'github-actions[bot]' }, body: asked };
  const again = fakeGitHub(openPr({ draft: true, labels: [{ name: gate.LABEL }] }), [PAGE], [ours]);
  await gate.run(again, 7, quiet);
  assert.deepEqual(again.writes, []);
});

test('the label comes off when the screenshots arrive', async () => {
  const ours = {
    id: 1,
    user: { login: 'github-actions[bot]' },
    body: gate.askForScreenshots(REPO, [[PAGE, 'a page']]),
  };
  const pr = openPr({ body: VERIFIED + PICTURE, draft: true, labels: [{ name: gate.LABEL }] });
  const gh = fakeGitHub(pr, [PAGE], [ours]);
  assert.equal(await gate.run(gh, 7, quiet), 0);
  assert.deepEqual(
    gh.writes.map(([name]) => name),
    ['removeLabel', 'editComment']
  );
});

test("a maintainer's or a closed pull request is judged but never written to", async () => {
  for (const extra of [{ author_association: 'OWNER' }, { state: 'closed' }]) {
    const gh = fakeGitHub(openPr(extra), [PAGE]);
    assert.equal(await gate.run(gh, 7, quiet), 1);
    assert.deepEqual(gh.writes, []);
  }
});

test('a comment that cannot be posted is a warning, and the rest still happens', async () => {
  const gh = fakeGitHub(openPr(), [PAGE]);
  const lines = [];
  gh.comment = async () => {
    throw new Error('answered 403');
  };
  assert.equal(await gate.run(gh, 7, { repo: REPO, log: (line) => lines.push(line) }), 1);
  assert.deepEqual(
    gh.writes.map(([name]) => name),
    ['addLabel', 'draft']
  );
  assert.ok(lines.some((line) => line.startsWith('::warning')));
});

test('without --apply nothing is written to GitHub', async () => {
  const calls = [];
  const fetchImpl = async (url, { method }) => {
    calls.push(method);
    return { ok: true, status: 200, json: async () => [] };
  };
  const gh = gate.github({ repo: REPO, apply: false, fetchImpl, log: () => {} });
  await gh.comment(7, 'hello');
  await gh.draft('PR_7');
  await gh.comments(7);
  assert.deepEqual(calls, ['GET']);
});

test('the workflow never checks out or runs the pull request', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'pr-description.yml'), 'utf8');
  const active = workflow.replace(/#.*$/gm, '');
  assert.deepEqual(active.match(/\bref: .*/g), ['ref: ${{ github.base_ref }}']);
  assert.doesNotMatch(active, /secrets\.|head[._](?:sha|ref)|pnpm|npm |: write/);
  assert.deepEqual(active.match(/run: .*/g), ['run: node scripts/ci/pr-gate.js']);
});
