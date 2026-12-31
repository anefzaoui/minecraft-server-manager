// @ts-nocheck - dynamic tellraw JSON component building (incremental typing).
'use strict';

// Admin chat: send styled messages to players over RCON - `tellraw` (per-target,
// full styling) or `say` (plain broadcast). The component builder and target
// validation are pure + exported for tests.

const { execCaptureChecked, inspectStatus } = require('../docker/containers');
const { cleanText } = require('../utils/ansi');
const { recordEvent } = require('../events');
const httpError = require('../utils/httpError');
const { PLAYER_NAME_RE } = require('../utils/playerName');

// The 16 vanilla text colors → hex (also drives the UI swatches).
const COLORS = {
  black: '#000000',
  dark_blue: '#0000AA',
  dark_green: '#00AA00',
  dark_aqua: '#00AAAA',
  dark_red: '#AA0000',
  dark_purple: '#AA00AA',
  gold: '#FFAA00',
  gray: '#AAAAAA',
  dark_gray: '#555555',
  blue: '#5555FF',
  green: '#55FF55',
  aqua: '#55FFFF',
  red: '#FF5555',
  light_purple: '#FF55FF',
  yellow: '#FFFF55',
  white: '#FFFFFF',
};
const FORMATS = ['bold', 'italic', 'underlined', 'strikethrough', 'obfuscated'];

/** Build a tellraw JSON text component from text + style - pure, only sets chosen props. */
function buildComponent(opts = {}) {
  const c = { text: String(opts.text ?? '') };
  if (opts.color && Object.prototype.hasOwnProperty.call(COLORS, opts.color)) c.color = opts.color;
  for (const f of FORMATS) if (opts[f]) c[f] = true;
  return c;
}

/** Validate a tellraw target: @a/@p/@r/@s or a Java username. Blocks entity selectors. */
function normalizeTarget(target) {
  const t = String(target || '@a').trim();
  if (['@a', '@p', '@r', '@s'].includes(t)) return t;
  if (PLAYER_NAME_RE.test(t)) return t;
  throw httpError(400, 'Invalid recipient. Pick Everyone or a valid player name.');
}

async function assertRunning(serverId) {
  const info = await inspectStatus(serverId);
  if (!info.exists || !(info.status === 'running' || info.status === 'unhealthy')) {
    throw httpError(409, 'Start the server before sending chat.');
  }
}

function normalizeMessageText(value, preserveNewlines = false) {
  const text = String(value || '').replace(/\r\n?/g, '\n');
  return (preserveNewlines ? text.replace(/\n{3,}/g, '\n\n') : text.replace(/\n+/g, ' ')).trim();
}

function deliveryLines(text, separateLines = false) {
  return separateLines ? String(text).split('\n') : [String(text)];
}

/** Send an admin chat message. Returns the sent message (for the panel's chat log). */
async function sendChat(serverId, opts = {}) {
  const text = normalizeMessageText(opts.text, opts.preserveNewlines === true);
  if (!text) throw httpError(400, 'Message text is required.');
  if (text.length > 512) throw httpError(400, 'Message is too long (512 characters max).');
  const mode = opts.mode === 'say' ? 'say' : 'tellraw';
  const actor = opts.actor || 'system';
  await assertRunning(serverId);

  let target = '@a';
  let cmd;
  if (mode === 'say') {
    cmd = ['say', text];
  } else {
    target = normalizeTarget(opts.target);
    cmd = ['tellraw', target, JSON.stringify(buildComponent({ ...opts, text }))];
  }

  const commands =
    mode === 'tellraw' && opts.separateLines === true
      ? deliveryLines(text, true).map((line) => [
          'tellraw',
          target,
          JSON.stringify(buildComponent({ ...opts, text: line })),
        ])
      : [cmd];
  for (const command of commands) {
    const { stdout, exitCode } = await execCaptureChecked(serverId, ['rcon-cli', '--', ...command]);
    // rcon-cli prints its own trouble and exits non-zero when no console listens.
    // null means Docker didn't say, which is not a failure.
    if (exitCode) {
      throw httpError(
        409,
        "The server's console did not answer, so the message was not sent. It may still be starting."
      );
    }
    const out = cleanText(stdout);
    if (/No player was found/i.test(out)) {
      const who = target.startsWith('@') ? 'Nobody is online' : `${target} is not online`;
      throw httpError(409, `${who}, so the message was not sent.`);
    }
    if (out.trim() && /Unknown or incomplete|Incorrect argument|Expected|<--\[HERE\]/i.test(out)) {
      throw httpError(502, 'The server rejected the message. Check the console for details.');
    }
  }

  const message = {
    mode,
    target,
    text,
    color: opts.color && COLORS[opts.color] ? opts.color : null,
    bold: !!opts.bold,
    italic: !!opts.italic,
    underlined: !!opts.underlined,
    strikethrough: !!opts.strikethrough,
    obfuscated: !!opts.obfuscated,
  };
  // Full style flags in the event details: the panel's chat history replays
  // these events with a live tellraw preview, so the styling must round-trip.
  recordEvent({
    serverId,
    actor,
    type: 'chat-sent',
    summary: `Chat (${mode}) → ${target}: ${text.slice(0, 80)}.`,
    details: { ...message, text: text.slice(0, 300) },
  });
  return { ...message, actor, ts: new Date().toISOString() };
}

module.exports = {
  sendChat,
  buildComponent,
  normalizeTarget,
  normalizeMessageText,
  deliveryLines,
  COLORS,
  FORMATS,
};
