'use strict';

// Crash-report API. Mounted at /api/servers/:id/crashes (mergeParams gives
// this router access to :id).

const asyncHandler = require('../middleware/asyncHandler');
const { makeJsonErrorHandler } = require('../middleware/jsonErrorHandler');
const express = require('express');
const { ZipArchive } = require('archiver');
const { z } = require('zod');
const crashes = require('../../crashes');
const logger = require('../../logger')('crashes');
const { serializeError } = require('../../utils/logSanitize');
const permissions = require('../../services/permissions');
const healthAlerts = require('../../services/healthAlerts');
const httpError = require('../../utils/httpError');

const router = express.Router({ mergeParams: true });

const serverIdSchema = z.string().regex(/^srv_[\w-]+$/, 'Invalid server id.');
const crashIdSchema = z.string().regex(/^cr_[\w-]+$/, 'Invalid crash report id.');
// The newest report the page showed: "all" never reaches one the person hasn't seen.
const throughSchema = z.string().datetime({ message: 'Say up to which report, by its date.' });
const deleteSchema = z.union(
  [z.object({ ids: z.array(crashIdSchema).min(1).max(500) }).strict(), z.object({ through: throughSchema }).strict()],
  { message: 'Pick the crash reports to delete.' }
);

/** The two numbers the page shows on its badges, for the person asking. */
function badges(req) {
  return {
    unread: crashes.unreadCount(req.params.id),
    alerts: healthAlerts.counts(req.user, permissions.visibleServerIds(req.user)).total,
  };
}

/** Run a delete, then hide this person's alerts for the reports that went. */
async function deleteAndSettle(req, serverId, run) {
  const alerts = healthAlerts.byReport(req.user, serverId);
  const { ids, ...result } = await run({ actor: req.user.username });
  healthAlerts.settleReports(req.user, alerts, ids);
  return { ok: true, ...result, ...badges(req) };
}

router.get(
  '/',
  asyncHandler(async (req, res, next) => {
    const serverId = serverIdSchema.parse(req.params.id);
    // Opportunistic rescan so a fresh crash shows up without waiting for the watcher.
    await crashes.scanServer(serverId).catch((err) => {
      logger.debug('An opportunistic crash rescan failed.', {
        serverId,
        err: serializeError(err, { includeStack: false }),
      });
    });
    // Newest 200 - an unbounded list would read the whole table on every
    // crash-tab render for a server that's had a long crash-loop.
    res.json({ ok: true, crashes: crashes.listCrashes(serverId, { limit: 200 }) });
  })
);

// Must be declared before /:crashId routes.
router.get(
  '/export.zip',
  asyncHandler(async (req, res, next) => {
    const serverId = serverIdSchema.parse(req.params.id);
    const files = await crashes.reportFiles(serverId);
    if (!files.length) throw httpError(404, 'There are no crash report files to export.');

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="crash-reports-${serverId}.zip"`);

    const archive = new ZipArchive({ zlib: { level: 9 } });
    archive.on('error', (err) => {
      if (!res.headersSent) return next(err);
      res.destroy();
    });
    archive.pipe(res);
    for (const file of files) archive.file(file.abs, { name: file.name });
    archive.finalize();
  })
);

// Bulk delete - everything older than ?olderThanDays=N for this server.
router.delete(
  '/',
  asyncHandler(async (req, res, next) => {
    const serverId = serverIdSchema.parse(req.params.id);
    const days = z.coerce.number().int().min(1).max(3650).parse(req.query.olderThanDays);
    res.json(await deleteAndSettle(req, serverId, (opts) => crashes.deleteOlderThan(serverId, days, opts)));
  })
);

// Delete the picked reports ({ ids }), or all of them up to the newest one the
// page showed ({ through }).
router.post(
  '/delete',
  asyncHandler(async (req, res, next) => {
    const serverId = serverIdSchema.parse(req.params.id);
    const which = deleteSchema.parse(req.body);
    res.json(await deleteAndSettle(req, serverId, (opts) => crashes.deleteReports(serverId, which, opts)));
  })
);

// Mark All Read, up to the newest report the page showed.
router.post(
  '/viewed',
  asyncHandler((req, res, next) => {
    const serverId = serverIdSchema.parse(req.params.id);
    const { through } = z.object({ through: throughSchema }).parse(req.body);
    const alerts = healthAlerts.byReport(req.user, serverId);
    // Every report up to there counts as read by this person, not only the ones
    // a colleague had left unread: their alerts for those crashes go as well.
    const marked = crashes.markAllViewed(serverId, through).length;
    const upTo = [...alerts.keys()].filter((id) => crashes.getCrash(id).file_mtime <= through);
    healthAlerts.settleReports(req.user, alerts, upTo);
    res.json({ ok: true, marked, ...badges(req) });
  })
);

router.get(
  '/:crashId/text',
  asyncHandler(async (req, res, next) => {
    const row = ownedCrash(req);
    const text = await crashes.getCrashText(row.server_id, row.filename);
    // Opening the report counts as reading it, but that is a write to the
    // report's state, so only someone holding `files` here clears the badge.
    if (permissions.can(req.user, row.server_id, 'files')) markRead(req, row);
    res.type('text/plain').send(text);
  })
);

// Share to mclo.gs - PUBLISHES the report text publicly, so it's POST-only
// and only ever fired from an explicit button press.
router.post(
  '/:crashId/share',
  asyncHandler(async (req, res, next) => {
    const row = ownedCrash(req);
    res.json({ ok: true, ...(await crashes.shareCrash(row.id, { actor: req.user.username })) });
  })
);

// mclo.gs automated analysis (shares first when needed - the UI warns).
router.post(
  '/:crashId/insights',
  asyncHandler(async (req, res, next) => {
    const row = ownedCrash(req);
    res.json({ ok: true, insights: await crashes.crashInsights(row.id, { actor: req.user.username }) });
  })
);

router.post(
  '/:crashId/viewed',
  asyncHandler((req, res, next) => {
    markRead(req, ownedCrash(req));
    res.json({ ok: true, ...badges(req) });
  })
);

router.delete(
  '/:crashId',
  asyncHandler(async (req, res, next) => {
    const row = ownedCrash(req);
    res.json(
      await deleteAndSettle(req, row.server_id, (opts) => crashes.deleteReports(row.server_id, { ids: [row.id] }, opts))
    );
  })
);

/** One report was read: its badge goes for everyone, its alert for this person. */
function markRead(req, row) {
  crashes.markViewed(row.id);
  healthAlerts.settleReports(req.user, healthAlerts.byReport(req.user, row.server_id), [row.id]);
}

/** Load the crash row and verify it belongs to the :id server (404 otherwise). */
function ownedCrash(req) {
  const serverId = serverIdSchema.parse(req.params.id);
  const crashId = crashIdSchema.parse(req.params.crashId);
  const row = crashes.getCrash(crashId);
  if (!row || row.server_id !== serverId) throw httpError(404, 'That crash report no longer exists.');
  return row;
}

// JSON error handler, same shape as routes/api.js
router.use(makeJsonErrorHandler('crashes'));

module.exports = router;
