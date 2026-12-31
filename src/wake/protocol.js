'use strict';

// The first few packets of the Minecraft: Java Edition protocol, and no more:
// enough to answer the server list, to read the name in a login, and to turn that
// login away with a message. Works for Minecraft 1.7 and newer.
//
// This reads bytes strangers send. Nothing here trusts a length it was given:
// every packet, every text and the whole conversation have a limit, and anything
// that doesn't fit throws a ProtocolError, which ends the connection.
//
// One rule is shared with the rest of the panel, what a player name looks like, and it
// needs nothing either: the helper container runs this too.

const { isValidPlayerName } = require('../utils/playerName');

/** The largest packet, and all bytes together, one connection may send. A real one needs under 1 KB. */
const MAX_PACKET = 4 * 1024;
const MAX_TOTAL = 8 * 1024;
/** A real conversation is two packets, or three with a ping. */
const MAX_PACKETS = 6;
/** The address the player typed. Mod loaders and proxies add to it. */
const MAX_ADDRESS_BYTES = 2 * 1024;
/** 16 characters, or 17 with the sign Floodgate puts in front of a Bedrock name; up to four bytes each. */
const MAX_NAME_BYTES = 17 * 4;
/** The game refuses a longer answer to the server list. */
const MAX_STATUS_CHARS = 32767;

class ProtocolError extends Error {}

/**
 * @param {Buffer} buf
 * @param {number} offset
 * @param {number} [maxBytes] most bytes the number may take
 * @returns {{ value: number, next: number } | null} null: the rest hasn't arrived yet
 */
function readVarInt(buf, offset, maxBytes = 5) {
  let value = 0;
  for (let i = 0; i < maxBytes; i += 1) {
    if (offset + i >= buf.length) return null;
    const byte = buf[offset + i];
    value |= (byte & 0x7f) << (7 * i);
    if ((byte & 0x80) === 0) return { value: value | 0, next: offset + i + 1 };
  }
  throw new ProtocolError('A number is too long.');
}

/** @param {number} value */
function writeVarInt(value) {
  const out = [];
  let rest = value >>> 0;
  do {
    let byte = rest & 0x7f;
    rest >>>= 7;
    if (rest) byte |= 0x80;
    out.push(byte);
  } while (rest);
  return Buffer.from(out);
}

/** @param {string} text */
function writeString(text) {
  const bytes = Buffer.from(text, 'utf8');
  return Buffer.concat([writeVarInt(bytes.length), bytes]);
}

/**
 * @param {number} id
 * @param {...Buffer} parts
 */
function writePacket(id, ...parts) {
  const body = Buffer.concat([writeVarInt(id), ...parts]);
  return Buffer.concat([writeVarInt(body.length), body]);
}

/** Reads the fields of one complete packet; running out of bytes is an error here. */
class PacketReader {
  /** @param {Buffer} body */
  constructor(body) {
    this.body = body;
    this.at = 0;
  }

  varInt() {
    const read = readVarInt(this.body, this.at);
    if (!read) throw new ProtocolError('A packet ends too early.');
    this.at = read.next;
    return read.value;
  }

  /** @param {number} length */
  bytes(length) {
    if (length < 0 || this.at + length > this.body.length) throw new ProtocolError('A packet ends too early.');
    const out = this.body.subarray(this.at, this.at + length);
    this.at += length;
    return out;
  }

  /** @param {number} maxBytes */
  string(maxBytes) {
    const length = this.varInt();
    if (length < 0 || length > maxBytes) throw new ProtocolError('A text is too long.');
    return this.bytes(length).toString('utf8');
  }

  atEnd() {
    return this.at === this.body.length;
  }
}

/**
 * What a sleeping server says.
 * @typedef {object} Answers
 * @property {string} motd        text under the server's name in the list
 * @property {number} maxPlayers
 * @property {string} [favicon]   data:image/png;base64,… or nothing
 * @property {string} goodbye     the message a login is turned away with
 */

/**
 * @param {Answers} answers
 * @param {number} protocol the visitor's own version, so the list never shows "outdated"
 */
function statusJson(answers, protocol) {
  const status = {
    version: { name: 'Sleeping', protocol },
    players: { max: answers.maxPlayers, online: 0 },
    description: { text: answers.motd },
  };
  if (answers.favicon) {
    const withIcon = JSON.stringify({ ...status, favicon: answers.favicon });
    if (withIcon.length <= MAX_STATUS_CHARS) return withIcon;
  }
  return JSON.stringify(status);
}

/**
 * One visitor's conversation. Feed it what arrives; it says what to send back.
 */
class Conversation {
  /** @param {() => Answers} getAnswers asked when an answer is needed, so a change applies at once */
  constructor(getAnswers) {
    this.getAnswers = getAnswers;
    /** @type {Buffer} */
    this.pending = Buffer.alloc(0);
    this.total = 0;
    this.packets = 0;
    /** @type {'handshake' | 'status' | 'login' | 'done'} */
    this.state = 'handshake';
    this.protocol = 0;
    this.statusSent = false;
  }

  /**
   * @param {Buffer} chunk
   * @returns {{ reply: Buffer | null, done: boolean, login: string | null }}
   *   login: the name in a login. Nobody has checked it: anyone can send any name.
   * @throws {ProtocolError} on anything a Minecraft client wouldn't send
   */
  push(chunk) {
    /** @type {Buffer[]} */
    const replies = [];
    /** @type {string | null} */
    let login = null;
    this.total += chunk.length;
    if (this.total > MAX_TOTAL) throw new ProtocolError('Too much data.');
    this.pending = Buffer.concat([this.pending, chunk]);
    while (this.state !== 'done') {
      const length = readVarInt(this.pending, 0, 3);
      if (!length) break;
      if (length.value < 1 || length.value > MAX_PACKET) throw new ProtocolError('A packet has a wrong size.');
      const end = length.next + length.value;
      if (this.pending.length < end) break;
      this.packets += 1;
      if (this.packets > MAX_PACKETS) throw new ProtocolError('Too many packets.');
      const packet = new PacketReader(this.pending.subarray(length.next, end));
      this.pending = this.pending.subarray(end);
      const answer = this.handle(packet);
      if (answer.reply) replies.push(answer.reply);
      if (answer.login) login = answer.login;
    }
    return { reply: replies.length ? Buffer.concat(replies) : null, done: this.state === 'done', login };
  }

  /**
   * @param {PacketReader} packet
   * @returns {{ reply?: Buffer, login?: string }}
   */
  handle(packet) {
    const id = packet.varInt();
    if (this.state === 'handshake') {
      if (id !== 0) throw new ProtocolError('Not a handshake.');
      this.protocol = packet.varInt();
      packet.string(MAX_ADDRESS_BYTES);
      packet.bytes(2); // the port
      const next = packet.varInt();
      if (!packet.atEnd()) throw new ProtocolError('A handshake is too long.');
      if (next === 1) this.state = 'status';
      // 3 is a login that another server sent over here.
      else if (next === 2 || next === 3) this.state = 'login';
      else throw new ProtocolError('A handshake asks for something unknown.');
      return {};
    }
    if (this.state === 'status') {
      if (id === 0 && packet.atEnd() && !this.statusSent) {
        this.statusSent = true;
        return { reply: writePacket(0, writeString(statusJson(this.getAnswers(), this.protocol))) };
      }
      if (id === 1) {
        const payload = packet.bytes(8);
        if (!packet.atEnd()) throw new ProtocolError('A ping is too long.');
        this.state = 'done';
        return { reply: writePacket(1, payload) };
      }
      throw new ProtocolError('Not a server list request.');
    }
    // login
    if (id !== 0) throw new ProtocolError('Not a login.');
    const name = packet.string(MAX_NAME_BYTES);
    // What follows the name differs between versions, and nothing here needs it.
    if (!isValidPlayerName(name)) throw new ProtocolError('Not a player name.');
    this.state = 'done';
    return { reply: writePacket(0, writeString(JSON.stringify({ text: this.getAnswers().goodbye }))), login: name };
  }
}

const LIMITS = { MAX_PACKET, MAX_TOTAL, MAX_PACKETS, MAX_ADDRESS_BYTES };

module.exports = { Conversation, ProtocolError, LIMITS };
