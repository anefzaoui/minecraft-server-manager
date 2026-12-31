'use strict';

// In-process integration harness: boots the real Express app against a
// throwaway DB (no Docker, no background services), creates a first admin, and
// exposes a small request helper. createApp() only wires routes/middleware - the
// background services live in server.js - so this is safe to run headless.

require('./env');
const { migrate } = require('../../src/db/migrate');
migrate();
const { createApp } = require('../../src/web/app');

let server = null;
let base = '';

async function start() {
  if (server) return base;
  const app = createApp();
  // fetch refuses some low ports ("bad port"), and a computer may be set up to hand those out.
  for (const passedOver = []; ;) {
    const candidate = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    if (candidate.address().port > 10080) {
      server = candidate;
      for (const s of passedOver) s.close();
      break;
    }
    passedOver.push(candidate); // held until a good one is found, or the same number comes again
  }
  // On a busy machine this process can stall for longer than the five seconds a server
  // keeps an idle connection. The next request then went out on a connection that was just
  // being closed, and failed with ECONNRESET (#102). Here the client decides when to close.
  server.keepAliveTimeout = 0;
  base = `http://127.0.0.1:${server.address().port}`;
  return base;
}

async function stop() {
  if (server) await new Promise((r) => server.close(r));
  server = null;
}

async function req(method, path, { body, form, cookie, headers } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      Accept: 'application/json',
      // A FormData body sets its own multipart Content-Type (with boundary),
      // so only add the JSON header when we're actually sending JSON.
      ...(body !== undefined && form === undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
    body: form !== undefined ? form : body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON response (CSV, redirect, …) */
  }
  const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return { status: res.status, json, text, setCookie, headers: res.headers };
}

/** Create the first admin (first-run) and return its session cookie string. */
async function adminCookie() {
  const r = await req('POST', '/setup', { body: { username: 'admin', password: 'supersecret123' } });
  return (r.setCookie || []).map((c) => c.split(';')[0]).join('; ');
}

/** Insert a minimal server row directly (no Docker) and return its id. */
function seedServer(id = 'srv_test01') {
  const db = require('../../src/db');
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb)
     VALUES (?, ?, 'PAPER', 25599, 26599, 'x', 1024, 1536)`,
    id,
    'Test Server'
  );
  return id;
}

/** The underlying http.Server (for tests that attach WebSockets to it). */
function httpServer() {
  return server;
}

module.exports = { start, stop, req, adminCookie, seedServer, httpServer };
