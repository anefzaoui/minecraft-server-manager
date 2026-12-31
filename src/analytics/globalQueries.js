'use strict';

// Asks global.js, without stopping the panel for it. Counting a few thousand
// sessions takes milliseconds and happens right here. With a long history it
// takes seconds, so then a worker thread with its own database connection does it.

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const db = require('../db');
const httpError = require('../utils/httpError');
const analytics = require('./global');

const SMALL_HISTORY = 10_000; // sessions; about 50 ms
const IDLE_MS = 60_000;

let limit = SMALL_HISTORY;
let worker = null;
let idleTimer = null;
let nextId = 1;
/** @type {Map<number, { resolve: (value: any) => void, reject: (err: Error) => void }>} */
const waiting = new Map();
/** @type {Map<string, Promise<any>>} the same question asked twice is answered once */
const asked = new Map();

/** Newest minus oldest id: never less than the number of sessions, and free to read. */
function historySize() {
  const r = db.get(
    'SELECT (SELECT MAX(id) FROM player_sessions) AS newest, (SELECT MIN(id) FROM player_sessions) AS oldest'
  );
  return r.newest === null ? 0 : r.newest - r.oldest + 1;
}

function stop(err) {
  clearTimeout(idleTimer);
  const old = worker;
  worker = null;
  const ended = old ? old.terminate() : Promise.resolve(0);
  for (const { reject } of waiting.values()) reject(err);
  waiting.clear();
  return ended;
}

function start() {
  const started = new Worker(path.join(__dirname, 'globalWorker.js'));
  started.on('message', (msg) => {
    // Under `node --watch` Node posts its own messages here too.
    const question = msg && waiting.get(msg.id);
    if (!question) return;
    waiting.delete(msg.id);
    if (msg.error) question.reject(msg.status ? httpError(msg.status, msg.error) : new Error(msg.error));
    else question.resolve(msg.result);
    if (!waiting.size) {
      idleTimer = setTimeout(() => stop(new Error('The analytics worker was idle.')), IDLE_MS);
      idleTimer.unref();
    }
  });
  const gone = (err) => {
    if (worker === started) stop(err);
  };
  started.on('error', gone);
  started.on('exit', (code) => gone(new Error(`The analytics worker exited with code ${code}.`)));
  started.unref(); // never keeps the panel from shutting down
  return started;
}

/**
 * @param {'overview'|'summary'|'onlineSeries'|'serverRows'|'serverDetail'|'playerRows'|'playerDetail'|'activityByHour'} name
 * @param {{ id: string, role: string }} user
 * @param {...any} args what the function of that name in global.js takes after the user
 * @returns {Promise<any>}
 */
async function ask(name, user, ...args) {
  const who = { id: user.id, role: user.role };
  if (historySize() <= limit) return /** @type {any} */ (analytics)[name](who, ...args);
  const question = JSON.stringify([name, who, args]);
  let answer = asked.get(question);
  if (!answer) {
    answer = new Promise((resolve, reject) => {
      clearTimeout(idleTimer);
      worker = worker || start();
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      worker.postMessage({ id, name, user: who, args });
    }).finally(() => asked.delete(question));
    asked.set(question, answer);
  }
  return answer;
}

/** For tests: how many sessions are still counted without the worker. */
function setSmallHistory(sessions = SMALL_HISTORY) {
  limit = sessions;
}

/** For tests: ends the worker, which holds the database open. Windows can't delete the test folder before. */
const stopWorker = () => stop(new Error('The analytics worker was stopped.'));

module.exports = { ask, setSmallHistory, stopWorker };
