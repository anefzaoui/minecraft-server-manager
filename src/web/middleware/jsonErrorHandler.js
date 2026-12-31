'use strict';

const { z } = require('zod');
const multer = require('multer');
const getLogger = require('../../logger');
const { serializeError } = require('../../utils/logSanitize');
const { captureError } = require('../../instrument');

// Docker daemon connection failures are socket/pipe *connect* errors, or name
// the docker socket directly. Do NOT match a bare "docker" substring - it also
// appears in data-dir paths like /home/docker/…, which would mislabel an
// ordinary filesystem EACCES (e.g. deleting container-owned files) as this.
/** @param {string} msg */
function dockerIsAway(msg) {
  if (/connect (ECONNREFUSED|ENOENT|EACCES|ETIMEDOUT)\b/i.test(msg) || /docker\.sock|docker_engine/i.test(msg))
    return true;
  // A socket proxy that is gone takes its name along.
  const proxy = /^\w+:\/\/([^:/]+)/.exec(process.env.DOCKER_HOST || '')?.[1];
  return Boolean(proxy) && /^getaddrinfo /.test(msg) && msg.endsWith(` ${proxy}`);
}

/**
 * Map known infrastructure errors to a user-safe message, or null if the error
 * isn't recognized (callers redact unrecognized 5xx rather than leaking internals).
 */
function friendlyError(err) {
  const msg = err.message || 'Unexpected error';
  if (dockerIsAway(msg)) return 'Docker is not reachable. Is Docker running?';
  if (/port is already allocated/i.test(msg)) return 'That port is already taken by another container.';
  // A host process (not a container) holding the port, as Docker reports it.
  if (/address already in use/i.test(msg)) return 'That port is already in use by another program on this machine.';
  if (/No such image/i.test(msg))
    return 'The server image is missing. It will be downloaded automatically on the next start.';
  return null;
}

/** What zod refused, once each. Several read as sentences after one another. */
function issuesText(issues) {
  const messages = [...new Set(issues.map((i) => i.message))];
  if (messages.length === 1) return messages[0];
  return messages.map((m) => (/[.!?…]$/.test(m) ? m : `${m}.`)).join(' ');
}

/**
 * Build a JSON error handler for an API router. Handles zod validation errors,
 * multer upload-limit errors (message via opts.fileTooLarge), maps known
 * infrastructure errors to friendly text, and - crucially - never leaks raw
 * internal error text (SQLite messages, absolute paths) on an unexpected 5xx.
 */
// Error codes the panel's own clients act on (see changeGamePort, guardOp, modConfigs).
const CLIENT_CODES = new Set(['BUSY', 'NEEDS_CONFIRM', 'PENDING_CHANGES', 'FILE_CHANGED']);

function makeJsonErrorHandler(tag, { fileTooLarge = 'File too large' } = {}) {
  const log = getLogger(tag);
  // Express recognizes an error handler by its 4-arg signature (next unused).
  return function jsonErrorHandler(err, req, res, next) {
    const reqMeta = () => ({ method: req.method, path: req.originalUrl.split('?')[0] });
    if (err instanceof z.ZodError) {
      log.debug('Rejected a request with invalid input.', {
        ...reqMeta(),
        issues: err.issues.map((i) => i.message),
      });
      return res.status(400).json({ ok: false, error: issuesText(err.issues) });
    }
    if (err instanceof multer.MulterError) {
      log.debug('Rejected an upload.', { ...reqMeta(), code: err.code });
      return res.status(400).json({ ok: false, error: err.code === 'LIMIT_FILE_SIZE' ? fileTooLarge : err.message });
    }
    // Docker being away is not the panel's fault.
    const status = err.status || err.statusCode || (dockerIsAway(String(err.message)) ? 503 : 500);
    if (status >= 500) {
      log.error('An API request handler failed.', {
        ...reqMeta(),
        status,
        userId: req.user ? req.user.id : undefined,
        requestId: req.requestId,
        err: serializeError(err),
      });
      captureError(err, { tag, path: req.path });
    } else {
      log.debug('An API request failed with a client error.', {
        ...reqMeta(),
        status,
        userId: req.user ? req.user.id : undefined,
        reason: err.message,
      });
    }
    // If a streaming route already sent headers, we can't send an error body;
    // hand off to Express's finalizer rather than throw ERR_HTTP_HEADERS_SENT.
    if (res.headersSent) return next(err);
    // A panel error code on a client error lets the UI react to the case rather
    // than parse the wording. An allow-list: system codes (ENOENT, ...) never pass.
    const code = status < 500 && CLIENT_CODES.has(err.code) ? err.code : undefined;
    const friendly = friendlyError(err);
    if (friendly) return res.status(status).json({ ok: false, error: friendly, code });
    // Only httpError() sets `expose`: a sentence of ours, never a system error's text.
    if (status >= 500 && err.expose !== true)
      return res
        .status(status)
        .json({ ok: false, error: 'Something went wrong on the server. Check the panel logs for details.' });
    return res.status(status).json({ ok: false, error: err.message || 'Unexpected error', code });
  };
}

module.exports = { makeJsonErrorHandler, friendlyError };
