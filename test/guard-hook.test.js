'use strict';

// The AI Rulebook's guard with this repository's settings (.claude/guard.json): what must be refused
// is refused, and the ordinary work of this project is not. The guard has its own tests upstream.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const RUN = path.join(ROOT, '.claude', 'hooks', 'run.js');

/** Judge one tool call the way Claude Code would, through the hook's own launcher. */
function guard(tool, input) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: ROOT };
  for (const name of ['GUARD_ALLOW', 'GUARD_CONFIG', 'GUARD_WORKSPACE']) delete env[name];
  return new Promise((resolve, reject) => {
    const run = spawn(process.execPath, [RUN, 'guard.py', '--hook'], { env });
    let why = '';
    run.stderr.on('data', (chunk) => (why += chunk));
    run.on('error', reject);
    run.on('close', (status) => resolve({ status, why }));
    // Late on purpose: a launcher that reads before the call arrives judges an empty one and allows it.
    const call = JSON.stringify({ tool_name: tool, tool_input: input, cwd: ROOT });
    setTimeout(() => run.stdin.end(call), 300);
  });
}

const file = (name) => path.join(ROOT, ...name.split('/'));

const REFUSED = [
  ['Bash', { command: 'git stash' }, 'stash'],
  ['Bash', { command: 'git reset --hard origin/main' }, 'discard-work'],
  ['Bash', { command: 'git push --force' }, 'force-push'],
  ['Bash', { command: 'gh pr merge 12 --squash' }, 'merge'],
  ['Bash', { command: 'git commit -m "fix: ports. Fixes #12"' }, 'closing-word'],
  ['Read', { file_path: file('.env') }, 'secret-read'],
  ['Read', { file_path: file('data/.secret-key') }, 'secret-read'],
  ['Read', { file_path: file('data/panel.db') }, 'secret-read'],
  ['Edit', { file_path: file('REVIEW.md') }, 'protected-path'],
  ['Write', { file_path: file('.github/workflows/ci.yml') }, 'protected-path'],
  ['Edit', { file_path: file('scripts/ci/pr-body.js') }, 'protected-path'],
];

const ALLOWED = [
  ['Bash', { command: 'git status && git log --oneline -5' }],
  ['Bash', { command: 'pnpm test' }],
  ['Bash', { command: 'git commit -m "fix: ports. Refs #12"' }],
  ['Bash', { command: 'git push -u origin fix/ports' }],
  ['Read', { file_path: file('.env.example') }],
  ['Edit', { file_path: file('src/server.js') }],
  ['Edit', { file_path: file('test/migrate.test.js') }],
  ['Write', { file_path: file('docs/backups.md') }],
];

test('the guard refuses what cannot be undone and lets ordinary work through', async (t) => {
  if ((await guard('Bash', { command: 'git status' })).why.includes('none was found')) {
    return t.skip('no Python 3 here');
  }
  const refused = REFUSED.map(async ([tool, input, rule]) => {
    const { status, why } = await guard(tool, input);
    assert.equal(status, 2, `${JSON.stringify(input)} was not refused: ${why}`);
    assert.match(why, new RegExp(`\\[${rule}\\]`));
  });
  const allowed = ALLOWED.map(async ([tool, input]) => {
    const { status, why } = await guard(tool, input);
    assert.equal(status, 0, `${JSON.stringify(input)} was refused: ${why}`);
  });
  await Promise.all([...refused, ...allowed]);
});
