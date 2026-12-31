'use strict';

// Cleanroom: Minecraft 1.12.2 with Forge mods on a current Java (#143).
//
// The first start of a Cleanroom server stops with a question. It misses two
// mods it wants for older Forge mods (Fugue and Scalar) and waits for somebody
// to type "/fml confirm". Nobody is at that console, so the panel answers ahead:
//   - the setting Cleanroom has for this is written before the server starts,
//     which is enough on its own, also when a mod site is down
//   - the wizard installs the two mods, because most Forge mods do need them
//
// Starting Java with -Dfml.queryResult=confirm would get past it too, but that
// also says yes to Forge's "blocks are missing from this world, load it anyway?"
// for good, which can destroy a world. That one stays a question.

const fs = require('node:fs');
const path = require('node:path');
const httpError = require('../utils/httpError');
const { serializeError } = require('../utils/logSanitize');
const { dataPath } = require('../storage/pathGuard');
const logger = require('../logger')(path.basename(__filename));

const MC_VERSION = '1.12.2';
const JAVA_TAG = 'java25'; // the oldest Java it runs on
const SETTING = 'DISABLE_PATCH_MOD_CHECK';

// Scalar 3 is a newer Scala than existing mods were made for and stops most of
// them, so the release for those mods is named. Fugue is simply the newest.
const COMPANION_MODS = [
  { name: 'Fugue', slug: 'fugue', url: 'https://modrinth.com/mod/fugue' },
  { name: 'Scalar', slug: 'scalar-legacy', url: 'https://github.com/CleanroomMC/Scalar/releases/tag/2.11.1' },
];

const isCleanroom = (/** @type {{ type: string }} */ server) => server.type === 'CLEANROOM';

/**
 * Refuse a Java that Cleanroom can't start on. '' is the automatic choice.
 * @param {string} type
 * @param {string|null|undefined} javaTag
 */
function assertJava(type, javaTag) {
  if (type !== 'CLEANROOM') return;
  const number = Number((/^java(\d+)/.exec(javaTag || '') || [])[1]);
  if (number && number < 25) {
    throw httpError(400, 'Cleanroom needs Java 25 or newer. Leave Java on automatic.');
  }
}

/** The config with the question turned off. Whatever else it holds stays, a choice made by hand included. @param {string} text */
function withoutQuestion(text) {
  if (new RegExp(`^\\s*B:"?${SETTING}"?\\s*=`, 'm').test(text)) return text;
  const line = `    B:${SETTING}=true\n`;
  const general = /^general\s*\{[ \t]*\r?\n/m.exec(text);
  if (general) {
    const at = general.index + general[0].length;
    return text.slice(0, at) + line + text.slice(at);
  }
  return `${text}${text && !text.endsWith('\n') ? '\n' : ''}general {\n${line}}\n`;
}

/**
 * Answer the first-start question before it is asked. Safe to call before every
 * start: a file that is right already is not written.
 * @param {{ id: string, type: string }} server
 */
function skipFirstStartQuestion(server) {
  if (!isCleanroom(server)) return;
  try {
    const file = dataPath('servers', server.id, 'config', 'forge_early.cfg');
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const after = withoutQuestion(before);
    if (after === before) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, after);
  } catch (err) {
    logger.warn('Could not turn off the first-start question of a Cleanroom server.', {
      serverId: server.id,
      err: serializeError(err, { includeStack: false }),
    });
  }
}

/**
 * Install the two mods Cleanroom asks for, as ordinary mods of the server. The
 * server starts without them as well, so a failed download is reported and no more.
 * @param {string} serverId
 * @param {{ actor: string, step?: (label: string) => void, chosen?: string[] }} opts
 *   chosen: slugs or ids of the mods picked in the wizard, so none is installed twice
 * @returns {Promise<string[]>} what failed, with the reason
 */
async function installCompanions(serverId, { actor, step = () => {}, chosen = [] }) {
  const failed = [];
  for (const mod of COMPANION_MODS) {
    if (chosen.includes(mod.slug)) continue;
    step(`Installing ${mod.name}, which Cleanroom needs for older mods…`);
    try {
      await require('./mods').installFromUrl(serverId, mod.url, { actor });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      failed.push(`${mod.name} (${reason})`);
      logger.warn('A mod that Cleanroom asks for could not be installed.', {
        serverId,
        mod: mod.slug,
        err: serializeError(err, { includeStack: false }),
      });
    }
  }
  return failed;
}

module.exports = {
  MC_VERSION,
  JAVA_TAG,
  COMPANION_MODS,
  isCleanroom,
  assertJava,
  withoutQuestion,
  skipFirstStartQuestion,
  installCompanions,
};
