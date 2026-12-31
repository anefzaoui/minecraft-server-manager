// @ts-nocheck - reads Docker's inspect answer, which isn't under checkJs yet.
'use strict';

// What becomes of a server that an update has just started:
//   'up'       it runs, and says so
//   'down'     it ended by itself before it was up
//   'taken'    somebody else stopped, restarted or started it meanwhile. Then it is
//              theirs: how it ended says nothing about the update.
//   'waiting'  time is up and it neither came up nor ended. A big pack on a slow disk
//              looks like this, so nobody may call it a failure.

const { getServer } = require('../services/servers');
const { fetchLogs } = require('../docker/logs');
const { inspectStatus } = require('../docker/containers');
const { lastEventId, lifecycleActionAfter } = require('../events');

const POLL_MS = 5000;
// Docker not answering says nothing about the server, but there is no use in asking forever.
const MAX_BLIND_POLLS = 12;
// SIGINT and SIGTERM: somebody ended it from outside the panel.
const ENDED_FROM_OUTSIDE = new Set([130, 143]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref());
const DONE = /Done \(/;

/** What one boot logged. A container that was stopped and started still has the boots before in its log. */
function bootLog(serverId, startedAt, tail) {
  const since = startedAt ? Math.floor(Date.parse(startedAt) / 1000) : undefined;
  return fetchLogs(serverId, { tail, since }).catch(() => '');
}

/**
 * With a Docker healthcheck: 3 'running' (healthy) checks in a row (~15s).
 * WITHOUT one (health null), inspect says 'running' the instant the process
 * starts - require 6 in a row (~30s) AND a 'Done (' line of this boot, or
 * slow-booting packs get a false OK (and false failures on rollback).
 * @param {string} serverId
 * @param {{ timeoutMs?: number, mark?: number }} [opts] mark: lastEventId() from right after our own start
 * @returns {Promise<{ outcome: 'up' | 'down' | 'taken' | 'waiting', startedAt: string | null }>}
 */
async function watchBoot(serverId, { timeoutMs = 10 * 60 * 1000, mark = lastEventId() } = {}) {
  const deadline = Date.now() + timeoutMs;
  let stable = 0;
  let blind = 0;
  let startedAt = null;
  const end = (outcome) => ({ outcome, startedAt });
  const saysDone = async () => DONE.test(await bootLog(serverId, startedAt, 100));
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    const info = await inspectStatus(serverId).catch(() => null);
    // Asked after the look at the container: the history has the line before anything happens to it.
    if (!getServer(serverId) || lifecycleActionAfter(serverId, mark)) return end('taken');
    if (!info) {
      blind += 1;
      if (blind >= MAX_BLIND_POLLS) return end('waiting');
      continue;
    }
    blind = 0;
    if (!info.exists) return end('down');
    startedAt = startedAt || info.startedAt || info.lastStartedAt || null;
    if (info.status === 'crashed') return end(ENDED_FROM_OUTSIDE.has(info.exitCode) ? 'taken' : 'down');
    // A clean end nobody asked the panel for: a stop typed into the game once it was up,
    // or a server that gave up while it was starting.
    if (info.status === 'stopped') return end((await saysDone()) ? 'taken' : 'down');
    if (info.status === 'running') {
      stable += 1;
      if (info.health != null && stable >= 3) return end('up');
      if (info.health == null && stable >= 6 && (await saysDone())) return end('up');
    } else {
      stable = 0;
      // Healthcheck still inside its (long) StartPeriod: the container reports
      // 'starting', not 'running', even after the server is genuinely up. Accept
      // once the MC server itself says it's done, so a slow pack boot with a
      // lagging mc-health probe isn't falsely called a failed upgrade.
      if (info.status === 'starting' && (await saysDone())) return end('up');
    }
  }
  return end('waiting');
}

/**
 * Whether that boot got as far as opening the world, so that a mod may have changed it.
 * Without a log of that very boot the answer is no: putting a world back undoes what
 * people played, so it needs a reason.
 */
async function openedWorld(serverId, startedAt) {
  return Boolean(startedAt) && /Preparing level "|Done \(/.test(await bootLog(serverId, startedAt, 20_000));
}

/**
 * Start a server for an update, unless somebody has stopped it since `mark`
 * (lastEventId() from right after the update's own stop): they want it off.
 * @returns {Promise<boolean>} whether it was started
 */
async function startUnlessTaken(serverId, mark, actor) {
  const { retryWhileBusy } = require('../services/opLock');
  return retryWhileBusy(async () => {
    if (lifecycleActionAfter(serverId, mark)) return false;
    await require('../services/servers').startServer(serverId, { actor });
    return true;
  });
}

module.exports = { watchBoot, bootLog, openedWorld, startUnlessTaken };
