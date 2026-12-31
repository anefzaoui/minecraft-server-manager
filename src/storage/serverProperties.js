'use strict';

// The bytes of a server's server.properties. The game reads the file as UTF-8 and, when
// it isn't valid UTF-8, as Latin-1, which is all that old versions write. The panel does the
// same and writes it back the way it read it. What the text means: utils/javaProperties.js.

const fs = require('node:fs');
const { isUtf8 } = require('node:buffer');
const { dataPath } = require('./pathGuard');
const orNone = require('../utils/orNone');
const { serializeError } = require('../utils/logSanitize');
const getLogger = require('../logger');

const logger = getLogger(require('node:path').basename(__filename));

/** @typedef {{ text: string, encoding: 'utf8' | 'latin1' }} PropertiesFile */

/** @param {Buffer} bytes @returns {PropertiesFile} */
function decode(bytes) {
  const encoding = isUtf8(bytes) ? 'utf8' : 'latin1';
  return { text: bytes.toString(encoding), encoding };
}

const pathOf = (/** @type {string} */ serverId) => dataPath('servers', serverId, 'server.properties');

/**
 * What whoever writes the file, or acts on what it says, starts from.
 * @param {string} serverId
 * @returns {PropertiesFile | null} null when there is none yet (a fresh server)
 * @throws when the file is there and can't be read
 */
function readFile(serverId) {
  try {
    return decode(fs.readFileSync(pathOf(serverId)));
  } catch (err) {
    return orNone(err, 'server.properties');
  }
}

/** One for each server whose file can't be read: pages ask every few seconds. @type {Map<string, ReturnType<typeof getLogger.makeFailureThrottle>>} */
const throttles = new Map();

/**
 * The same for a page that only shows it: null as well when the file can't be read.
 * Never write, or pick what to change, from this answer.
 * @param {string} serverId
 */
function readForDisplay(serverId) {
  try {
    const file = readFile(serverId);
    throttles.get(serverId)?.ok(logger.info, 'The server.properties of a server can be read again.', { serverId });
    throttles.delete(serverId);
    return file;
  } catch (err) {
    const throttle = throttles.get(serverId) || getLogger.makeFailureThrottle();
    throttles.set(serverId, throttle);
    throttle.fail(logger.warn, 'The server.properties of a server could not be read.', {
      serverId,
      err: serializeError(/** @type {Error} */ (err).cause || err, { includeStack: false }),
    });
    return null;
  }
}

/** Replace the file in one step. The same bytes as on disk are not written. @param {string} serverId @param {PropertiesFile} file */
function writeFile(serverId, { text, encoding }) {
  const bytes = Buffer.from(text, encoding);
  const file = pathOf(serverId);
  try {
    if (fs.readFileSync(file).equals(bytes)) return;
  } catch (err) {
    orNone(err, 'server.properties');
    fs.mkdirSync(dataPath('servers', serverId), { recursive: true });
  }
  const tmp = dataPath('servers', serverId, 'server.properties.tmp');
  fs.writeFileSync(tmp, bytes);
  fs.renameSync(tmp, file);
}

module.exports = { decode, readFile, readForDisplay, writeFile };
