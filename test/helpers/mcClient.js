'use strict';

// A small Minecraft client for tests: enough of the protocol to ask for the
// server list and to try a login, written apart from the code it tests.

const net = require('node:net');

/** @param {number} n */
function varInt(n) {
  const out = [];
  let v = n >>> 0;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}
/** @param {string} s */
const text = (s) => Buffer.concat([varInt(Buffer.byteLength(s)), Buffer.from(s)]);
/** @param {number} id @param {...Buffer} parts */
function packet(id, ...parts) {
  const body = Buffer.concat([varInt(id), ...parts]);
  return Buffer.concat([varInt(body.length), body]);
}
/** @param {number} next 1 server list, 2 login, 3 login after a transfer */
function handshake(next, { protocol = 772, address = 'play.example', port = 25565 } = {}) {
  const p = Buffer.alloc(2);
  p.writeUInt16BE(port);
  return packet(0, varInt(protocol), text(address), p, varInt(next));
}
/** What a client since 1.20.2 sends: the name and its own UUID. */
const loginStart = (name) => packet(0, text(name), Buffer.alloc(16, 7));

/** @param {Buffer} buf @returns {{ id: number, body: Buffer }[]} */
function packetsIn(buf) {
  const out = [];
  let at = 0;
  const num = () => {
    let v = 0;
    for (let shift = 0; ; shift += 7) {
      const b = buf[at++];
      v |= (b & 0x7f) << shift;
      if (!(b & 0x80)) return v;
    }
  };
  while (at < buf.length) {
    const len = num();
    const end = at + len;
    const id = num();
    out.push({ id, body: buf.subarray(at, end) });
    at = end;
  }
  return out;
}
/** The text a packet body starts with. @param {Buffer} body */
function textIn(body) {
  let v = 0;
  let at = 0;
  for (let shift = 0; ; shift += 7) {
    const b = body[at++];
    v |= (b & 0x7f) << shift;
    if (!(b & 0x80)) break;
  }
  return body.subarray(at, at + v).toString('utf8');
}

/**
 * Send some bytes and collect what comes back until the other side closes.
 * @param {number} port
 * @param {Buffer[]} chunks sent one after the other
 * @param {{ gapMs?: number, host?: string }} [opts]
 * @returns {Promise<{ data: Buffer, ms: number }>}
 */
function talk(port, chunks, { gapMs = 0, host = '127.0.0.1' } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    /** @type {Buffer[]} */
    const got = [];
    const socket = net.connect({ port, host });
    socket.on('data', (d) => got.push(d));
    socket.on('error', () => {});
    // A side that never closes fails a test, it doesn't hang it.
    const giveUp = setTimeout(() => socket.destroy(), 5000);
    socket.on('close', () => {
      clearTimeout(giveUp);
      resolve({ data: Buffer.concat(got), ms: Date.now() - started });
    });
    socket.on('connect', async () => {
      for (const c of chunks) {
        if (socket.destroyed) return;
        socket.write(c);
        if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
      }
    });
  });
}

/** The server list entry, and whether the ping came back right. @param {number} port */
async function serverList(port, opts = {}) {
  const payload = Buffer.from('0102030405060708', 'hex');
  const { data } = await talk(port, [handshake(1, opts), packet(0), packet(1, payload)], opts);
  const [status, pong] = packetsIn(data);
  return { status: JSON.parse(textIn(status.body)), pong: pong.id === 1 && pong.body.equals(payload) };
}

/** The message a login is turned away with, or null. @param {number} port @param {string} name */
async function login(port, name, opts = {}) {
  const { data } = await talk(port, [handshake(opts.next || 2, opts), loginStart(name)], opts);
  if (!data.length) return null;
  const [kick] = packetsIn(data);
  return kick.id === 0 ? JSON.parse(textIn(kick.body)).text : null;
}

module.exports = { varInt, text, packet, handshake, loginStart, packetsIn, talk, serverList, login };
