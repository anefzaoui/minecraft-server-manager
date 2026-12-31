'use strict';

// One long-lived connection to Discord's gateway: hello, heartbeat, identify,
// resume, reconnect. Knows the protocol and nothing about servers or commands;
// integrations/discordBot.js decides what to do with what arrives.
//
// Follows docs.discord.com/developers/events/gateway and
// topics/opcodes-and-status-codes (API v10):
//   - the first heartbeat waits interval * random(0..1), then one per interval;
//     no ACK by the next one means a dead connection: close with a code other
//     than 1000/1001 (those end the session) and resume
//   - resume on resume_gateway_url with session id and last sequence number;
//     Invalid Session with d=false means a new session
//   - closes 4004 and 4010 to 4014 must not be retried
//   - 1000 identifies a day, or Discord resets the token: every retry waits
//     longer than the last, and the count only starts over after a connection
//     that held

const WebSocket = require('ws');
const { endpoints } = require('./discordApi');
const { serializeError } = require('../utils/logSanitize');
const logger = require('../logger')(require('node:path').basename(__filename));

const OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
};
// "Reconnect: false" in Discord's table, as a reason the panel can word.
const FATAL_CLOSES = new Map([
  [4004, 'bad-token'],
  [4010, 'refused'],
  [4011, 'refused'],
  [4012, 'refused'],
  [4013, 'refused'],
  [4014, 'refused'],
]);
// Reconnect, but the old session is no use: not authenticated, bad sequence number, timed out.
const NEW_SESSION_CLOSES = new Set([4003, 4007, 4009]);
const CLOSE_TO_RESUME = 4000;
const DAY_MS = 24 * 60 * 60_000;

const TIMING = {
  retryMs: 1_000, // first retry; doubles up to retryMaxMs
  retryMaxMs: 5 * 60_000,
  stableMs: 60_000, // a connection that held this long starts the retries over
  readyMs: 30_000, // from opening the socket to READY or RESUMED
  invalidSessionMs: [1_000, 5_000],
  closeMs: 1_000, // how long a clean close may take before the socket is cut
};

/** An error that retrying can't fix. `reason` is one of the bot's reason codes. */
class FatalGatewayError extends Error {
  /** @param {string} reason */
  constructor(reason) {
    super(`The Discord connection cannot work: ${reason}`);
    this.reason = reason;
  }
}

class DiscordGateway {
  /**
   * @param {object} options
   * @param {string} options.token
   * @param {number} [options.intents]
   * @param {() => Promise<string>} options.freshUrl  the address for a new session. Asked before every
   *   identify; throws FatalGatewayError to give up, or an error with `retryAfterMs` to wait at least that long
   * @param {(type: string, data: any) => void} options.onDispatch
   * @param {(state: { state: 'connecting' | 'connected' | 'waiting' | 'failed', reason?: string, retryAt?: number }) => void} options.onState
   * @param {Partial<typeof TIMING>} [options.timing]  for tests
   */
  constructor({ token, intents = 0, freshUrl, onDispatch, onState, timing = {} }) {
    this.token = token;
    this.intents = intents;
    this.freshUrl = freshUrl;
    this.onDispatch = onDispatch;
    this.onState = onState;
    this.timing = { ...TIMING, ...timing };
    /** @type {WebSocket | null} */
    this.ws = null;
    /** @type {{ id: string, url: string } | null} */
    this.session = null;
    /** @type {number | null} */
    this.seq = null;
    this.attempts = 0;
    this.failedResumes = 0;
    this.connectedAt = 0;
    this.stopped = true;
    this.acked = true;
    /** @type {NodeJS.Timeout | undefined} */
    this.beatTimer = undefined;
    /** @type {NodeJS.Timeout | undefined} */
    this.readyTimer = undefined;
    /** @type {NodeJS.Timeout | undefined} */
    this.retryTimer = undefined;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.onState({ state: 'connecting' });
    this.open();
  }

  /** End the session for good (close 1000: the bot shows as offline at once). */
  async stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    const ws = this.detach();
    this.session = null;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    await new Promise((resolve) => {
      const cut = setTimeout(() => {
        ws.terminate();
        resolve(undefined);
      }, this.timing.closeMs);
      ws.once('close', () => {
        clearTimeout(cut);
        resolve(undefined);
      });
      ws.close(1000);
    });
  }

  async open() {
    const resuming = this.session;
    let ws;
    try {
      const url = new URL(resuming ? resuming.url : await this.freshUrl());
      if (this.stopped) return;
      if (!endpoints.isGateway(url)) throw new Error('Discord named a gateway address outside discord.gg');
      url.searchParams.set('v', '10');
      url.searchParams.set('encoding', 'json');
      // Inside the try: ws throws on an address it can't use, like one with a fragment.
      ws = new WebSocket(url, {
        handshakeTimeout: this.timing.readyMs,
        maxPayload: 4 * 1024 * 1024,
        followRedirects: false,
      });
    } catch (err) {
      if (this.stopped) return;
      this.session = null;
      this.down(err);
      return;
    }

    this.ws = ws;
    this.acked = true;
    this.readyTimer = setTimeout(
      () => this.drop('Discord did not finish the connection in time.'),
      this.timing.readyMs
    );
    this.readyTimer.unref();
    // Always listened to: an 'error' without a listener takes the process down.
    ws.on('error', (err) =>
      logger.debug('The Discord connection hit an error.', { err: serializeError(err, { includeStack: false }) })
    );
    ws.on('message', (raw) => {
      if (this.ws === ws) this.receive(String(raw));
    });
    ws.on('close', (code) => {
      if (this.ws === ws) this.closed(code);
    });
  }

  /** @param {string} raw */
  receive(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      msg = null;
    }
    if (!msg || typeof msg !== 'object') {
      this.drop('Discord sent something that is not a gateway message.');
      return;
    }
    switch (msg.op) {
      case OP.HELLO:
        this.startHeartbeat(Number(msg.d?.heartbeat_interval));
        if (this.session) {
          this.send(OP.RESUME, { token: this.token, session_id: this.session.id, seq: this.seq });
        } else {
          this.seq = null;
          this.send(OP.IDENTIFY, {
            token: this.token,
            intents: this.intents,
            properties: {
              os: process.platform,
              browser: 'minecraft-server-manager',
              device: 'minecraft-server-manager',
            },
          });
        }
        break;
      case OP.HEARTBEAT:
        this.send(OP.HEARTBEAT, this.seq);
        break;
      case OP.HEARTBEAT_ACK:
        this.acked = true;
        break;
      case OP.RECONNECT:
        this.drop('Discord asked for a new connection.');
        break;
      case OP.INVALID_SESSION: {
        if (msg.d !== true) this.session = null;
        const [min, max] = this.timing.invalidSessionMs;
        this.drop('Discord ended the session.', min + Math.random() * (max - min));
        break;
      }
      case OP.DISPATCH:
        if (typeof msg.s === 'number') this.seq = msg.s;
        if (msg.t === 'READY') {
          this.session = { id: String(msg.d?.session_id), url: String(msg.d?.resume_gateway_url) };
          this.up();
        } else if (msg.t === 'RESUMED') {
          this.up();
        }
        this.onDispatch(msg.t, msg.d);
        break;
      default:
        break;
    }
  }

  /** @param {number} interval */
  startHeartbeat(interval) {
    clearTimeout(this.beatTimer);
    if (!(interval > 0)) {
      this.drop('Discord named no heartbeat interval.');
      return;
    }
    const beat = () => {
      if (!this.acked) {
        this.drop('Discord stopped answering heartbeats.');
        return;
      }
      this.acked = false;
      this.send(OP.HEARTBEAT, this.seq);
      this.beatTimer = setTimeout(beat, interval);
      this.beatTimer.unref();
    };
    this.beatTimer = setTimeout(beat, interval * Math.random());
    this.beatTimer.unref();
  }

  /**
   * @param {number} op
   * @param {unknown} d
   */
  send(op, d) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ op, d }));
  }

  up() {
    clearTimeout(this.readyTimer);
    this.connectedAt = Date.now();
    this.failedResumes = 0;
    logger.info('Connected to Discord.');
    this.onState({ state: 'connected' });
  }

  /** Let go of the current socket and its timers; its later events are ignored. */
  detach() {
    clearTimeout(this.beatTimer);
    clearTimeout(this.readyTimer);
    const ws = this.ws;
    this.ws = null;
    return ws;
  }

  /**
   * Leave a connection that is no use, keeping the session (if there still is one) for a resume.
   * @param {string} why
   * @param {number} [waitMs]
   */
  drop(why, waitMs = 0) {
    const ws = this.detach();
    if (ws) {
      ws.close(CLOSE_TO_RESUME);
      setTimeout(() => ws.terminate(), this.timing.closeMs).unref();
    }
    logger.debug('Left a Discord connection.', { why });
    this.down({ retryAfterMs: waitMs });
  }

  /** @param {number} code */
  closed(code) {
    this.detach();
    logger.debug('Discord closed the connection.', { code });
    const fatal = FATAL_CLOSES.get(code);
    if (fatal) {
      this.down(new FatalGatewayError(fatal));
      return;
    }
    if (NEW_SESSION_CLOSES.has(code)) this.session = null;
    this.down({});
  }

  /**
   * The connection is gone, or never came: give up, or say when to try again.
   * @param {any} err
   */
  down(err) {
    if (this.stopped) return;
    if (err instanceof FatalGatewayError) {
      this.stopped = true;
      this.session = null;
      logger.warn('The Discord bot cannot connect and will not try again by itself.', { reason: err.reason });
      this.onState({ state: 'failed', reason: err.reason });
      return;
    }
    if (this.connectedAt) {
      if (Date.now() - this.connectedAt >= this.timing.stableMs) this.attempts = 0;
    } else if (this.session && ++this.failedResumes >= 3) {
      this.session = null; // the resume address itself may be what's broken
      this.failedResumes = 0;
    }
    this.connectedAt = 0;

    const { retryMs, retryMaxMs } = this.timing;
    const backoff = Math.min(retryMaxMs, retryMs * 2 ** Math.min(this.attempts, 20)) * (0.5 + Math.random() / 2);
    this.attempts += 1;
    const wait = Math.min(DAY_MS, Math.max(backoff, Number(err && err.retryAfterMs) || 0));
    if (this.attempts === 4) logger.warn('Still cannot reach Discord. The panel keeps trying.');
    // Discord drops connections now and then; one that is resumed a moment later is normal, not news.
    this.onState(
      this.attempts === 1 && wait <= 10_000
        ? { state: 'connecting' }
        : { state: 'waiting', reason: (err && err.reason) || 'unreachable', retryAt: Date.now() + wait }
    );
    this.retryTimer = setTimeout(() => {
      this.onState({ state: 'connecting' });
      this.open();
    }, wait);
    this.retryTimer.unref();
  }
}

module.exports = { DiscordGateway, FatalGatewayError };
