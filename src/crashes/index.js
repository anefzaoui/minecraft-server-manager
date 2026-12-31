'use strict';

// Crash-report service: watches each server's crash-reports/ dir (plus JVM
// hs_err_pid*.log files in the server root), indexes new reports in SQLite
// with a parsed one-line summary + suspected mods, and links each to a
// history event. All filesystem access goes through pathGuard.

const fs = require('node:fs');
const fsp = fs.promises;
const { nanoid } = require('nanoid');
const db = require('../db');
const { dataPath, PathEscapeError } = require('../storage/pathGuard');
const { recordEvent } = require('../events');
const logger = require('../logger')('crashes');
const { serializeError } = require('../utils/logSanitize');
const { makeFailureThrottle } = require('../logger');
const { guardOp } = require('../services/opLock');
const httpError = require('../utils/httpError');

const scanAllThrottle = makeFailureThrottle();

// Package roots that never identify a mod (JDK, Minecraft, common libraries).
const BORING_ROOTS = [
  'java.',
  'jdk.',
  'sun.',
  'javax.',
  'net.minecraft.',
  'com.mojang.',
  'io.netty.',
  'org.apache.',
  'com.google.',
  'org.spongepowered.',
  'cpw.mods.',
  'net.minecraftforge.',
  'net.neoforged.',
  'net.fabricmc.',
  'org.quiltmc.',
  'org.slf4j.',
  'org.lwjgl.',
  'it.unimi.',
  'org.joml.',
  'kotlin.',
  'scala.',
];

function absPathFor(serverId, filename) {
  // hs_err files live in the server root; crash reports in crash-reports/.
  return filename.startsWith('hs_err')
    ? dataPath('servers', serverId, filename)
    : dataPath('servers', serverId, 'crash-reports', filename);
}

/** Parse a Minecraft crash report into { description, exception, summary, suspects }. */
function parseCrashReport(text) {
  const lines = text.split(/\r?\n/);

  let description = '';
  let exception = '';
  let descIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = /^Description:\s*(.+)$/.exec(lines[i]);
    if (m) {
      description = m[1].trim();
      descIdx = i;
      break;
    }
  }
  // The exception is the first non-indented, non-empty line after the
  // Description block (the "// joke" line and Time:/Description: header
  // precede it; the stacktrace follows it, indented).
  if (descIdx !== -1) {
    for (let i = descIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      if (/^\s/.test(line)) break; // hit indented content without an exception line
      exception = line.trim();
      break;
    }
  } else {
    // No Description header - fall back to the first line that looks like a throwable.
    const m = lines.find((l) => /^[a-zA-Z_$][\w.$]*(Exception|Error)(:|$)/.test(l));
    if (m) exception = m.trim();
  }

  const suspects = new Set();

  // Mod-loader-provided suspect list (Forge/NeoForge "-- Suspected Mod --"
  // section, or a "Suspected Mods:" line in system details).
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const inlineList = /^\s*Suspected Mods?:\s*(.+)$/.exec(line);
    if (inlineList && inlineList[1].trim().toLowerCase() !== 'none') {
      collectSuspectNames(inlineList[1], suspects);
      continue;
    }
    if (/^--\s*Suspected Mods?\s*--$/.test(line.trim())) {
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j];
        if (/^--\s.+\s--$/.test(l.trim())) break; // next section
        if (!l.trim()) continue;
        if (/^\s*(Details:\s*$|Mod File:|Stacktrace:|Failure message:|Version:)/i.test(l)) continue;
        // "Mod: NameOfMod (modid), Version: x" - drop the label before parsing.
        collectSuspectNames(l.replace(/^\s*Mods?:\s*/i, ''), suspects);
      }
    }
  }

  // Heuristic: scan the first 40 stack frames for non-vanilla package roots
  // and add the 2nd package segment (e.g. com.simibubi.create -> simibubi).
  let frames = 0;
  for (const line of lines) {
    const m = /^\s+at\s+([\w.$]+)/.exec(line);
    if (!m) continue;
    if (++frames > 40) break;
    const cls = m[1];
    if (BORING_ROOTS.some((root) => cls.startsWith(root))) continue;
    const parts = cls.split('.');
    if (parts.length >= 3) suspects.add(parts[1]);
  }

  const summary = exception ? exception + (description ? `: ${description}` : '') : description || 'Crash report';
  return { description, exception, summary, suspects: [...suspects] };
}

function collectSuspectNames(line, suspects) {
  // "NameOfMod (modid), Version: x" - prefer the modid in parentheses.
  const paren = /\(([\w-]+)\)/.exec(line);
  if (paren) {
    suspects.add(paren[1]);
    return;
  }
  const name = line.trim().split(',')[0].trim();
  if (name && name.length <= 64) suspects.add(name);
}

/** Parse a JVM fatal error log (hs_err_pid*.log). */
function parseHsErr(text) {
  const lines = text.split(/\r?\n/).slice(0, 40);
  let problem = '';
  for (const line of lines) {
    const m = /^#\s+(\S.*)$/.exec(line);
    if (!m) continue;
    const body = m[1].trim();
    if (
      /fatal error has been detected|Java Runtime Environment|please submit|bug report|http|see problematic frame|if you would like/i.test(
        body
      )
    )
      continue;
    problem = body;
    break;
  }
  return {
    description: '',
    exception: 'JVM fatal error',
    summary: 'JVM fatal error' + (problem ? `: ${problem}.` : '.'),
    suspects: [],
  };
}

async function listCandidateFiles(serverId) {
  const out = [];
  const crashDir = dataPath('servers', serverId, 'crash-reports');
  const rootDir = dataPath('servers', serverId);
  try {
    for (const name of await fsp.readdir(crashDir)) {
      if (name.endsWith('.txt')) out.push(name);
    }
  } catch {
    /* no crash-reports dir yet */
  }
  try {
    for (const name of await fsp.readdir(rootDir)) {
      if (/^hs_err_pid.*\.log$/.test(name)) out.push(name);
    }
  } catch {
    /* server dir missing */
  }
  return out;
}

// Dir-mtime change gate. Crash reports and hs_err logs are write-once files -
// they are never modified in place - so the two watched directories' mtimes are
// an EXACT "anything new?" signal: a dir's mtime only changes when a file is
// added or removed. Comparing them to the last scan lets a quiet fleet skip the
// two readdirs AND the N per-candidate existence SELECTs the watcher otherwise
// pays for every server every 30 seconds. A file dropped in the same
// millisecond a scan stat's the dir is picked up by that very scan (it stats
// before it lists); any later add bumps the dir mtime above the cached value,
// so the next tick re-scans. The one gap is filesystem timestamp granularity:
// on a coarse clock (1 s on some network shares and Docker Desktop mounts) a
// second file landing in the same tick as the scan leaves the mtime equal, and
// a report still being written when it is listed would be parsed partial. So a
// dir mtime that is younger than MTIME_SETTLE_MS is never remembered - the
// next tick always re-scans a directory that was changing while we looked.
const lastDirMtimes = new Map(); // serverId -> { crash: number|null, root: number|null }
const MTIME_SETTLE_MS = 2500;

function dirMtimeOrNull(abs) {
  try {
    return fs.statSync(abs).mtimeMs;
  } catch {
    return null;
  } // dir missing / unreadable
}

/** The value to remember for a dir: its mtime once it has settled, else undefined (= "check again"). */
function settledMtime(mtime) {
  if (mtime == null) return null;
  return Date.now() - mtime < MTIME_SETTLE_MS ? undefined : mtime;
}

/** @type {Map<string, Promise<string[]>>} */
const scansInFlight = new Map();

/**
 * Scan one server for crash files not yet indexed; parse + insert + record event.
 * The watcher and the pages that show reports all call this, so a scan already
 * running for the server is shared: two at once would index the same file twice.
 * @param {string} serverId
 * @returns {Promise<string[]>} ids of the reports it added
 */
function scanServer(serverId) {
  let scan = scansInFlight.get(serverId);
  if (!scan) {
    scan = scanServerImpl(serverId).finally(() => scansInFlight.delete(serverId));
    scansInFlight.set(serverId, scan);
  }
  return scan;
}

/** @param {string} serverId */
async function scanServerImpl(serverId) {
  const inserted = [];
  const dirMtimes = {
    crash: dirMtimeOrNull(dataPath('servers', serverId, 'crash-reports')),
    root: dirMtimeOrNull(dataPath('servers', serverId)),
  };
  const last = lastDirMtimes.get(serverId);
  if (last && last.crash === dirMtimes.crash && last.root === dirMtimes.root) return inserted;
  for (const filename of await listCandidateFiles(serverId)) {
    if (db.get('SELECT id FROM crash_reports WHERE server_id = ? AND filename = ?', serverId, filename)) continue;

    let stat, text;
    try {
      const abs = absPathFor(serverId, filename); // throws on a link, which is left out
      stat = await fsp.stat(abs);
      text = await fsp.readFile(abs, 'utf8');
    } catch {
      continue;
    } // a link, or deleted between readdir and read

    const parsed = filename.startsWith('hs_err') ? parseHsErr(text) : parseCrashReport(text);
    const id = `cr_${nanoid(8)}`;
    db.run(
      `INSERT INTO crash_reports (id, server_id, filename, file_mtime, size_bytes, summary, exception, suspected_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      serverId,
      filename,
      stat.mtime.toISOString(),
      stat.size,
      parsed.summary,
      parsed.exception,
      JSON.stringify(parsed.suspects)
    );
    const eventId = recordEvent({
      serverId,
      type: 'crash-report',
      actor: 'system',
      summary: `New crash report: ${filename}. ${parsed.exception || parsed.summary}.`,
      details: { crashId: id },
    });
    db.run('UPDATE crash_reports SET event_id = ? WHERE id = ?', eventId, id);
    logger.warn('Indexed a new crash report.', {
      serverId,
      crashId: id,
      filename,
      exception: parsed.exception || undefined,
    });
    inserted.push(id);
  }
  lastDirMtimes.set(serverId, { crash: settledMtime(dirMtimes.crash), root: settledMtime(dirMtimes.root) });
  return inserted;
}

/** Scan every (non-deleted) server; per-server errors are swallowed. */
let scanning = false;
async function scanAll() {
  if (scanning) return; // a slow scan must not overlap the next interval tick
  scanning = true;
  try {
    const { listServers } = require('../services/servers'); // lazy: avoid require cycles
    for (const server of listServers()) {
      try {
        await scanServer(server.id);
      } catch (err) {
        logger.warn('Scanning a server for crash reports failed.', {
          serverId: server.id,
          err: serializeError(err, { includeStack: false }),
        });
      }
    }
    scanAllThrottle.ok(logger.info, 'The crash-report scan recovered.');
  } finally {
    scanning = false;
  }
}

let watcherTimer = null;

/** Start the background watcher (immediate scan + interval). Returns stop(). */
function startCrashWatcher({ intervalMs = 30000 } = {}) {
  stopCrashWatcher();
  const onScanAllFailed = (err) =>
    scanAllThrottle.fail(logger.warn, 'A crash-report scan pass failed.', {
      err: serializeError(err, { includeStack: false }),
    });
  scanAll().catch(onScanAllFailed);
  watcherTimer = setInterval(() => {
    scanAll().catch(onScanAllFailed);
  }, intervalMs);
  watcherTimer.unref();
  return stopCrashWatcher;
}

function stopCrashWatcher() {
  if (watcherTimer) {
    clearInterval(watcherTimer);
    watcherTimer = null;
  }
}

/**
 * Newest-first reports for a server. `limit` bounds the list view (the export
 * path calls without it so the archive stays complete).
 * @param {string} serverId
 * @param {{ limit?: number }} [opts]
 */
function listCrashes(serverId, { limit } = {}) {
  return db
    .all(
      `SELECT * FROM crash_reports WHERE server_id = ? ORDER BY file_mtime DESC${limit ? ' LIMIT ?' : ''}`,
      ...[serverId, ...(limit ? [limit] : [])]
    )
    .map((row) => ({ ...row, suspected: JSON.parse(row.suspected_json || '[]') }));
}

function getCrash(crashId) {
  const row = db.get('SELECT * FROM crash_reports WHERE id = ?', crashId);
  return row ? { ...row, suspected: JSON.parse(row.suspected_json || '[]') } : null;
}

/** The file is not there (any more), or not inside the server's own folder. */
function isGone(err) {
  return err instanceof PathEscapeError || ['ENOENT', 'ENOTDIR'].includes(err && err.code);
}

/**
 * Whether a report's file is no longer in the server's folder: cleaned out by
 * hand, by a pack reinstall, or by a restore. Anything unclear counts as there.
 * @param {{ server_id: string, filename: string }} row
 */
async function isFileGone(row) {
  try {
    await fsp.lstat(absPathFor(row.server_id, row.filename));
    return false;
  } catch (err) {
    return isGone(err);
  }
}

/** Read one report's text; 404 with a plain sentence when its file is gone. */
async function readReport(row) {
  try {
    // Reports are 100KB+ - read async so a view never blocks the event loop.
    return await fsp.readFile(absPathFor(row.server_id, row.filename), 'utf8');
  } catch (err) {
    if (!isGone(err)) throw err;
    throw httpError(404, "This crash report's file is no longer in the server folder. Refresh the page to clear it.");
  }
}

/** Read a report's full text. The filename MUST be one indexed for this server. */
async function getCrashText(serverId, filename) {
  const row = db.get('SELECT * FROM crash_reports WHERE server_id = ? AND filename = ?', serverId, filename);
  if (!row) throw httpError(404, 'Crash report not found.');
  return readReport(row);
}

function markViewed(crashId) {
  db.run('UPDATE crash_reports SET viewed = 1 WHERE id = ?', crashId);
}

/** How many of a server's reports nobody has read yet: the number on every badge. */
function unreadCount(serverId) {
  return db.get('SELECT COUNT(*) AS n FROM crash_reports WHERE server_id = ? AND viewed = 0', serverId).n;
}

/**
 * Mark every unread report as read, up to and including the one written at
 * `through`, so a crash that came in after the page was opened stays unread.
 * @param {string} serverId
 * @param {string} through  file_mtime of the newest report the person was shown
 * @returns {string[]} the ids that were unread
 */
function markAllViewed(serverId, through) {
  const ids = db
    .all('SELECT id FROM crash_reports WHERE server_id = ? AND viewed = 0 AND file_mtime <= ?', serverId, through)
    .map((r) => r.id);
  db.run('UPDATE crash_reports SET viewed = 1 WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(ids));
  return ids;
}

const TAB_LIMIT = 100;
const AGE_CHOICES = [7, 30, 90];

/**
 * What the Crashes tab shows: one report opened up (the newest, or `reportId`),
 * the others for its table, and how many each "older than" choice would delete.
 * @param {string} serverId
 * @param {{ reportId?: string }} [opts]
 */
async function tabData(serverId, { reportId } = {}) {
  const rows = listCrashes(serverId, { limit: TAB_LIMIT });
  const newest = rows[0] || null;
  const asked = reportId ? getCrash(reportId) : null;
  const focus = asked && asked.server_id === serverId ? asked : newest;
  const shown = focus && !rows.some((r) => r.id === focus.id) ? [focus, ...rows] : rows;
  const all = await Promise.all(shown.map(async (r) => ({ ...r, fileGone: await isFileGone(r) })));
  const olderThan = AGE_CHOICES.map((days) => ({
    days,
    count: db.get(
      'SELECT COUNT(*) AS n FROM crash_reports WHERE server_id = ? AND file_mtime < ?',
      serverId,
      cutoffFor(days)
    ).n,
  })).filter((c) => c.count > 0);
  return {
    focus: all.find((r) => focus && r.id === focus.id) || null,
    focusIsNewest: Boolean(focus && newest && focus.id === newest.id),
    askedForMissing: Boolean(reportId && (!focus || focus.id !== reportId)),
    others: all.filter((r) => !focus || r.id !== focus.id),
    through: newest ? newest.file_mtime : null,
    total: db.get('SELECT COUNT(*) AS n FROM crash_reports WHERE server_id = ?', serverId).n,
    unread: unreadCount(serverId),
    olderThan,
  };
}

/** The report files that are still on disk, for the export archive. */
async function reportFiles(serverId) {
  const files = [];
  for (const row of listCrashes(serverId)) {
    if (!(await isFileGone(row))) files.push({ name: row.filename, abs: absPathFor(serverId, row.filename) });
  }
  return files;
}

/**
 * Share a crash report to mclo.gs. Publishes the report text on the public
 * internet, so this only ever runs from an explicit user action; a report
 * already shared returns its existing paste instead of re-uploading.
 */
async function shareCrash(crashId, { actor = 'system' } = {}) {
  const row = getCrash(crashId);
  if (!row) throw httpError(404, 'Crash report not found.');
  if (row.mclogs_url) return { id: row.mclogs_id, url: row.mclogs_url, alreadyShared: true };
  const text = await readReport(row);
  const paste = await require('../integrations/mclogs').uploadLog(text);
  db.run('UPDATE crash_reports SET mclogs_id = ?, mclogs_url = ? WHERE id = ?', paste.id, paste.url, crashId);
  recordEvent({
    serverId: row.server_id,
    actor,
    type: 'crash-shared',
    summary: `Crash report ${row.filename} shared to mclo.gs: ${paste.url}.`,
    details: { crashId, pasteUrl: paste.url },
  });
  logger.info('Shared a crash report to mclo.gs.', { serverId: row.server_id, crashId, actor });
  return { id: paste.id, url: paste.url, alreadyShared: false };
}

/**
 * mclo.gs's automated analysis of a crash report (known problems + suggested
 * solutions). Shares the report first when it isn't yet - the analysis runs
 * on an mclo.gs paste, so "analyze" implies "publish"; the UI says so.
 */
async function crashInsights(crashId, { actor = 'system' } = {}) {
  const row = getCrash(crashId);
  if (!row) throw httpError(404, 'Crash report not found.');
  const share = row.mclogs_id ? { id: row.mclogs_id, url: row.mclogs_url } : await shareCrash(crashId, { actor });
  const insights = await require('../integrations/mclogs').getInsights(share.id);
  return { ...insights, url: share.url };
}

/** ISO cutoff for "older than N days". */
function cutoffFor(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

const plural = (n) => `${n} crash ${n === 1 ? 'report' : 'reports'}`;

/**
 * Delete reports of one server: the files, then their rows, then ONE history
 * event for the whole action. A report whose file was already gone is just
 * cleared. When a file can't be removed its row stays: without the row, the
 * next scan would list the report again as a brand-new unread crash.
 */
async function deleteRows(serverId, rows, actor) {
  const removed = [];
  let missing = 0;
  let failed = 0;
  let freedBytes = 0;
  for (const row of rows) {
    try {
      await fsp.unlink(absPathFor(serverId, row.filename));
      freedBytes += row.size_bytes;
    } catch (err) {
      if (!isGone(err)) {
        failed += 1;
        logger.warn('Could not delete a crash report file.', {
          serverId,
          crashId: row.id,
          err: serializeError(err, { includeStack: false }),
        });
        continue;
      }
      missing += 1;
    }
    db.run('DELETE FROM crash_reports WHERE id = ?', row.id);
    removed.push(row);
  }
  if (removed.length) {
    const only = removed.length === 1 ? removed[0] : null;
    let summary = `Deleted ${plural(removed.length)}.`;
    if (only) {
      summary = missing
        ? `Cleared crash report ${only.filename}, whose file was already gone.`
        : `Deleted crash report: ${only.filename}.`;
    }
    recordEvent({
      serverId,
      type: 'crash-report-deleted',
      actor,
      summary,
      details: only
        ? { crashId: only.id, filename: only.filename, freedBytes }
        : { deleted: removed.length, filenames: removed.slice(0, 50).map((r) => r.filename), freedBytes },
    });
    logger.info('Deleted crash reports.', { serverId, deleted: removed.length, missing, failed, actor });
  }
  if (failed && !removed.length) {
    throw httpError(
      409,
      `The panel could not delete ${failed === 1 ? 'that crash report' : 'those crash reports'}. Check that it may change the files in the server folder, then try again.`
    );
  }
  return { deleted: removed.length, failed, freedBytes, ids: removed.map((r) => r.id) };
}

/**
 * Delete reports by id, or every report up to the one written at `through`.
 * Holds the server's lock, so a backup or a restore never has files taken away
 * under it. Ids of another server, or of a report already deleted, are skipped.
 * @type {(serverId: string, which: { ids?: string[], through?: string }, opts?: { actor?: string }) =>
 *   Promise<{ deleted: number, failed: number, freedBytes: number, ids: string[] }>}
 */
const deleteReports = guardOp('delete crash reports', async (serverId, { ids, through }, { actor = 'system' } = {}) => {
  const rows = ids
    ? db.all(
        'SELECT * FROM crash_reports WHERE server_id = ? AND id IN (SELECT value FROM json_each(?))',
        serverId,
        JSON.stringify(ids)
      )
    : db.all('SELECT * FROM crash_reports WHERE server_id = ? AND file_mtime <= ?', serverId, through);
  return deleteRows(serverId, rows, actor);
});

/**
 * Bulk cleanup: delete this server's reports older than `days`.
 * @type {(serverId: string, days: number, opts?: { actor?: string }) =>
 *   Promise<{ deleted: number, failed: number, freedBytes: number, ids: string[] }>}
 */
const deleteOlderThan = guardOp('delete crash reports', async (serverId, days, { actor = 'system' } = {}) =>
  deleteRows(
    serverId,
    db.all('SELECT * FROM crash_reports WHERE server_id = ? AND file_mtime < ?', serverId, cutoffFor(days)),
    actor
  )
);

module.exports = {
  scanServer,
  scanAll,
  startCrashWatcher,
  stopCrashWatcher,
  listCrashes,
  getCrash,
  getCrashText,
  markViewed,
  markAllViewed,
  unreadCount,
  tabData,
  reportFiles,
  shareCrash,
  crashInsights,
  deleteReports,
  deleteOlderThan,
};
