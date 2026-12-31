'use strict';

// Telling which of two builds is the newer one, by the dates their site gives.

/** SQLite's datetime('now') in milliseconds; NaN for nothing. @param {string | null | undefined} text */
const storedAt = (text) => Date.parse(`${String(text || '').replace(' ', 'T')}Z`);

/**
 * The moment a build has to be younger than to be newer than the installed one:
 * the day that one was published or, when its site no longer has it, the day it
 * was installed here. It was out by then, so whatever came later is newer.
 * @param {number | null | undefined} publishedAt  NaN or nothing when it isn't known
 * @param {string | null | undefined} installedAt  from the database
 * @returns {number} NaN when there is nothing to go by; no build is newer than that
 */
const newerThan = (publishedAt, installedAt) =>
  Number.isFinite(publishedAt) ? Number(publishedAt) : storedAt(installedAt);

/**
 * A build its site may have taken down: null then. Any other trouble isn't an answer.
 * @template T
 * @param {Promise<T>} promise
 * @returns {Promise<T | null>}
 */
const unlessGone = (promise) =>
  promise.catch((err) => {
    if (err.status === 404) return null;
    throw err;
  });

module.exports = { newerThan, unlessGone };
