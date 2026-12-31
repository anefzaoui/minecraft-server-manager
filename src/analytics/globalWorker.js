'use strict';

// Worker thread of globalQueries.js: answers one question at a time over its own
// database connection. It only reads.

const { parentPort } = require('node:worker_threads');
const analytics = require('./global');

parentPort.on('message', ({ id, name, user, args }) => {
  try {
    parentPort.postMessage({ id, result: analytics[name](user, ...args) });
  } catch (err) {
    parentPort.postMessage({ id, error: String((err && err.message) || err), status: err && err.status });
  }
});
