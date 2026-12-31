'use strict';

// The listener that holds a sleeping server's game port. It runs in the panel
// itself, or in a small helper container when the panel runs in Docker
// (wake/helper.js), so it needs nothing but Node and
// one small file of the panel that needs nothing itself.
//
// The port is open to the internet: a connection lives a few seconds at most,
// sends a few kilobytes at most, and there are only so many of them.

const net = require('node:net');
const { Conversation } = require('./protocol');

/** Connections at a time. A new one past this ends the oldest, so a flood can't lock players out for long. */
const MAX_CONNECTIONS = 128;
/** From connecting to the last byte. A real client is done within a second or two. */
const MAX_CONNECTION_MS = 5000;
/** Logins passed on per second. More than this is not people. */
const MAX_LOGINS_PER_SECOND = 20;

/**
 * @typedef {import('./protocol').Answers} Answers
 * @param {object} options
 * @param {Answers} options.answers
 * @param {(name: string) => void} options.onLogin the unchecked name of somebody who tried to join
 * @param {(err: Error) => void} [options.onError] the listener broke and holds the port no longer
 * @param {number} [options.maxConnections]
 * @param {number} [options.maxConnectionMs]
 */
function createListener({
  answers,
  onLogin,
  onError = () => {},
  maxConnections = MAX_CONNECTIONS,
  maxConnectionMs = MAX_CONNECTION_MS,
}) {
  let current = answers;
  /** @type {Set<net.Socket>} in order of arrival */
  const open = new Set();
  let second = 0;
  let loginsThisSecond = 0;

  /** @param {string} name */
  function login(name) {
    const now = Math.floor(Date.now() / 1000);
    if (now !== second) {
      second = now;
      loginsThisSecond = 0;
    }
    loginsThisSecond += 1;
    if (loginsThisSecond <= MAX_LOGINS_PER_SECOND) onLogin(name);
  }

  /** @param {net.Socket} socket */
  function onConnection(socket) {
    const oldest = open.size >= maxConnections ? open.values().next().value : null;
    if (oldest) {
      open.delete(oldest); // now, not once it has closed: many can arrive in the same moment
      oldest.destroy();
    }
    open.add(socket);
    const deadline = setTimeout(() => socket.destroy(), maxConnectionMs);
    socket.on('close', () => {
      clearTimeout(deadline);
      open.delete(socket);
    });
    socket.on('error', () => socket.destroy()); // the other side left, nothing to report
    const talk = new Conversation(() => current);
    let over = false;
    socket.on('data', (chunk) => {
      if (over || typeof chunk === 'string') return void socket.destroy(); // nothing more is expected
      try {
        const { reply, done, login: name } = talk.push(chunk);
        if (reply) socket.write(reply);
        if (done) {
          over = true;
          socket.end();
        }
        if (name) login(name);
      } catch {
        socket.destroy(); // not a Minecraft client, or one that is up to something
      }
    });
  }

  const server = net.createServer({ noDelay: true }, onConnection);

  /** Lets go of the port; resolves once it is free. @returns {Promise<void>} */
  function close() {
    return new Promise((resolve) => {
      server.close(() => resolve()); // also calls back when it never listened
      for (const socket of open) socket.destroy();
    });
  }

  return {
    /**
     * @param {number} port
     * @param {string} [host] every address when left out
     * @returns {Promise<number>} the port it listens on
     */
    listen(port, host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ port, host, exclusive: true }, () => {
          server.removeListener('error', reject);
          // It must not go on listening when nobody knows about it any more: that port would stay taken.
          let broken = false;
          server.on('error', (err) => {
            if (broken) return;
            broken = true;
            close().then(() => onError(err));
          });
          const address = server.address();
          resolve(address && typeof address === 'object' ? address.port : port);
        });
      });
    },
    /** @param {Answers} next */
    update(next) {
      current = next;
    },
    close,
    connections: () => open.size,
  };
}

module.exports = { createListener, MAX_CONNECTIONS, MAX_CONNECTION_MS };
