'use strict';

// What runs inside the helper container of a sleeping server (see
// docker/wakeHelper.js). It has no Docker socket, no files of the panel and no
// secrets: only the port, and the two pipes to the panel.
//
//   in:  one JSON line with what to answer, again whenever that changes.
//        When the panel goes away the pipe closes, and so does this.
//   out: {"ready":true}, {"join":"<name>"}, {"error":"<why>"}, a JSON line each.

const { createListener } = require('./listener');

/** The icon is the biggest part, and it is under 30 KB. */
const MAX_LINE = 128 * 1024;

/** @param {object} message */
const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

/** @param {unknown} err */
function fail(err) {
  say({ error: String((err && /** @type {any} */ (err).message) || err).slice(0, 300) });
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 50);
}

/** @type {ReturnType<typeof createListener> | null} */
let listener = null;

/** @param {string} line */
function onLine(line) {
  const { answers } = JSON.parse(line);
  if (!answers) return; // not for us: see the line break in docker/wakeHelper.js
  if (listener) return listener.update(answers);
  listener = createListener({ answers, onLogin: (join) => say({ join }), onError: fail });
  // The variables are only for tests: a container always uses the game's own port.
  const { MSM_WAKE_TEST_PORT: port, MSM_WAKE_TEST_HOST: host } = process.env;
  listener.listen(Number(port) || 25565, host).then(() => say({ ready: true }), fail);
}

let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  pending += chunk;
  if (pending.length > MAX_LINE) return fail(new Error('The settings are too long.'));
  let end;
  while ((end = pending.indexOf('\n')) !== -1) {
    const line = pending.slice(0, end);
    pending = pending.slice(end + 1);
    try {
      if (line.trim()) onLine(line);
    } catch (err) {
      fail(err);
    }
  }
});
process.stdin.on('end', () => process.exit(0));
process.stdin.on('error', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('uncaughtException', fail);
