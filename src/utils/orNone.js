'use strict';

const httpError = require('./httpError');

/**
 * For the catch of a read: null when the file isn't there, an error for people
 * when it is there and can't be read (locked by another program, no permission,
 * a folder in its place). Taking that for "no file" and writing would lose what is in it.
 * @param {unknown} err
 * @param {string} name what people know the file as
 * @returns {null}
 */
module.exports = function orNone(err, name) {
  const { code, status } = /** @type {{ code?: string, status?: number }} */ (err);
  if (code === 'ENOENT') return null;
  if (!code || status) throw err; // a mistake in the code, or already a sentence
  throw Object.assign(
    httpError(
      409,
      `The panel can't read ${name} right now, so it stopped before changing it. Another program may have the file open, or its permissions changed. Please try again in a moment.`
    ),
    { code: 'UNREADABLE', cause: err }
  );
};
