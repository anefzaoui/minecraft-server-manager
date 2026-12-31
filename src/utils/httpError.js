'use strict';

/**
 * Build an Error carrying an HTTP status code. Services throw these; the JSON
 * error handler (see web/middleware/jsonErrorHandler.js) turns them into the
 * matching response status. The message is written for people, so the handler
 * shows it even on a 5xx, where an unexpected error's own text stays hidden.
 */
module.exports = function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  err.expose = true;
  return err;
};
