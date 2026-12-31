'use strict';

// While the panel is about to be replaced, nothing new may start that the restart would cut
// off: tasks (services/tasks.js) and server operations (services/opLock.js) ask here first.

const httpError = require('../utils/httpError');

let held = false;

const hold = () => void (held = true);
const release = () => void (held = false);

/** Throws while the panel is being replaced. Code BUSY: callers that can wait try again. */
function assertOpen() {
  if (!held) return;
  throw Object.assign(httpError(409, 'The panel is being updated. Try again when it is back.'), { code: 'BUSY' });
}

module.exports = { hold, release, assertOpen };
