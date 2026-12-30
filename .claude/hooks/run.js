'use strict';

// Runs one of the AI Rulebook's Python hooks (guard.py, on_stop.py) with whichever Python 3 this
// computer has. Node is always here (the panel needs it); `python3` is not: on Windows it is often
// the Store's stub, which prints a message and runs nothing.
//
// Exit codes are the hook's own: 0 allowed, 2 refused. Without Python the hook can't run, and this
// says so and exits 1, which Claude Code shows without blocking the call.

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const [script, ...args] = process.argv.slice(2);
const file = path.join(__dirname, path.basename(script || ''));
const PYTHONS =
  process.platform === 'win32'
    ? [['py', '-3'], ['python3'], ['python']]
    : [['python3'], ['python']];

// The hook's input arrives on stdin. Read it once here, so a stub that swallows it costs nothing.
// Not with readFileSync(0): on Linux the pipe can be non-blocking, and that read throws EAGAIN when
// the writer is a moment late, which would hand the guard an empty call to judge.
async function readInput() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function main() {
  const input = await readInput();
  for (const [command, ...first] of PYTHONS) {
    const run = spawnSync(command, [...first, file, ...args], { input, stdio: ['pipe', 'pipe', 'pipe'] });
    // Not installed, or a stub or launcher that ran no Python (its exit codes are never 0, 1 or 2).
    if (run.error || ![0, 1, 2].includes(run.status)) continue;
    process.stdout.write(run.stdout);
    process.stderr.write(run.stderr);
    process.exitCode = run.status;
    return;
  }
  process.stderr.write(`${script} did not run: it needs Python 3, and none was found. Its rules still hold.\n`);
  process.exitCode = 1;
}

main().catch((err) => {
  process.stderr.write(`${script} did not run: ${err.message}\n`);
  process.exitCode = 1;
});
