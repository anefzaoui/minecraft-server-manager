'use strict';

// World management API.
//   module.exports          → mount at /api/worlds        (global world library)
//   module.exports.serverWorlds → mount at /api/servers/:id/worlds (mergeParams)

const asyncHandler = require('../middleware/asyncHandler');
const { makeJsonErrorHandler } = require('../middleware/jsonErrorHandler');
const fsp = require('node:fs/promises');
const express = require('express');
const multer = require('multer');
const { z } = require('zod');
const worlds = require('../../services/worlds');
const tasks = require('../../services/tasks');
const { dataPath } = require('../../storage/pathGuard');
const logger = require('../../logger')('worlds');
const { serializeError } = require('../../utils/logSanitize');

const onTempCleanupFailed = (err) =>
  logger.debug('Could not remove a temporary file.', { err: serializeError(err, { includeStack: false }) });
const { rejectCrossSiteGet } = require('../middleware/auth');
const permissions = require('../../services/permissions');
const httpError = require('../../utils/httpError');

/** Writing a world into a server needs `content` there; a hidden server reads as missing. */
function requireContentOn(req, serverId) {
  const perms = permissions.effective(req.user, serverId);
  if (!perms.includes('view')) throw httpError(404, 'Server not found.');
  if (!perms.includes('content')) throw httpError(403, "You don't have the content permission on this server.");
}

/** What to confirm before a world is installed: its warnings and, when the caller asks, the world it would replace. */
async function questionBefore(serverId, { mode, ask, warnings }) {
  const replaces = ask && mode === 'replace' ? await worlds.worldToReplace(serverId) : null;
  return warnings.length || replaces ? { ok: true, requiresConfirm: true, warnings, replaces } : null;
}
const db = require('../../db');

// requireAuth guarantees req.user on every /api request.
const actorOf = (req) => req.user.username;

const upload = multer({
  dest: dataPath('tmp'),
  limits: { fileSize: 20 * 1024 ** 3 }, // worlds get big
});

const files = require('../../services/files');
const MAX_WORLD_UPLOAD_BYTES = 20 * 1024 ** 3;

// Reject on the declared Content-Length before multer streams the whole world
// archive into data/tmp (which would otherwise fill the disk regardless of quota).
async function worldUploadPreflight(req, res, next) {
  try {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_WORLD_UPLOAD_BYTES) {
      return res.status(413).json({
        ok: false,
        error: `World archive too large (limit ${Math.round(MAX_WORLD_UPLOAD_BYTES / 1024 ** 3)} GB).`,
      });
    }
    // A world archive is extracted after upload, so it needs headroom for both the
    // upload and the (larger) extracted copy - check disk against ~3× the upload.
    if (declared > 0) await files.assertDiskFree(declared * 3);
    next();
  } catch (err) {
    next(err);
  }
}

const worldNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^\\/\0]+$/, 'World names cannot contain path separators.')
  .refine((v) => !v.startsWith('.'), { message: 'World names cannot start with a dot.' });
const modeSchema = z.enum(['replace', 'alongside']);

// ---------------------------------------------------------------------------
// Global library router (/api/worlds)

const router = express.Router();

router.get(
  '/',
  asyncHandler((req, res, next) => {
    res.json({ ok: true, worlds: worlds.libraryWorlds({ visibleServerIds: permissions.visibleServerIds(req.user) }) });
  })
);

router.post('/upload', worldUploadPreflight, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw badRequest('Attach a world archive (zip, .mcworld, tar, or tar.gz).');
    const { name } = z.object({ name: z.string().trim().max(120).optional() }).parse(req.body || {});
    const actor = actorOf(req);
    const row = await tasks.track(`Importing ${req.file.originalname}…`, { actor }, () =>
      worlds.importArchive(req.file.path, { name, originalName: req.file.originalname, actor })
    );
    res.status(201).json({ ok: true, world: libVM(row), leftOut: row.leftOut });
  } catch (err) {
    if (req.file) await fsp.rm(req.file.path, { force: true }).catch(onTempCleanupFailed);
    next(err);
  }
});

router.post(
  '/extract',
  asyncHandler(async (req, res, next) => {
    const { serverId, name } = z
      .object({
        serverId: z.string().trim().min(1).max(40),
        name: z.string().trim().max(120).optional(),
      })
      .parse(req.body);
    requireContentOn(req, serverId);
    const actor = actorOf(req);
    const row = await tasks.track('Saving a world to the library…', { serverId, actor }, () =>
      worlds.extractFromServer(serverId, { name, actor })
    );
    res.status(201).json({ ok: true, world: libVM(row), leftOut: row.leftOut });
  })
);

router.post(
  '/:id/install',
  asyncHandler(async (req, res, next) => {
    const { serverId, mode, newName, ask, confirm } = z
      .object({
        serverId: z.string().trim().min(1).max(40),
        mode: modeSchema.default('replace'),
        newName: worldNameSchema.optional(),
        ask: z.boolean().optional(), // answer what would be replaced, before doing it
        confirm: z.coerce.boolean().optional(),
      })
      .parse(req.body);

    // Compat check first: warnings block the install until confirmed.
    requireContentOn(req, serverId);
    const warnings = worlds.installWarnings(req.params.id, serverId);
    const question = confirm ? null : await questionBefore(serverId, { mode, ask, warnings });
    if (question) return res.json(question);
    const actor = actorOf(req);
    const result = await tasks.track('Installing a world…', { serverId, actor, changesFiles: true }, () =>
      worlds.installToServer(req.params.id, serverId, { mode, newName, actor })
    );
    res.json({ ok: true, ...result });
  })
);

router.get(
  '/:id/download',
  asyncHandler((req, res, next) => {
    const lib = db.get("SELECT * FROM library_files WHERE id = ? AND category = 'world'", req.params.id);
    if (!lib) throw notFound('World not found in the library.');
    res.download(dataPath(lib.rel_path), lib.filename.endsWith('.zip') ? lib.filename : `${lib.filename}.zip`);
  })
);

// Rename a library world (display name only - the archive is untouched).
router.patch(
  '/:id',
  asyncHandler((req, res, next) => {
    const { name } = z.object({ name: z.string().trim().min(1).max(120) }).parse(req.body);
    const lib = db.get("SELECT * FROM library_files WHERE id = ? AND category = 'world'", req.params.id);
    if (!lib) throw notFound('World not found in the library.');
    db.run('UPDATE library_files SET name = ? WHERE id = ?', name, lib.id);
    require('../../events').recordEvent({
      actor: actorOf(req),
      type: 'world-renamed',
      summary: `Library world renamed: "${lib.name}" → "${name}".`,
      details: { libraryId: lib.id },
    });
    res.json({ ok: true, world: { id: lib.id, name } });
  })
);

router.delete(
  '/:id',
  asyncHandler(async (req, res, next) => {
    res.json({ ok: true, ...(await worlds.deleteLibraryWorld(req.params.id, { actor: actorOf(req) })) });
  })
);

// ---------------------------------------------------------------------------
// Per-server router (/api/servers/:id/worlds)

const serverWorlds = express.Router({ mergeParams: true });

serverWorlds.get(
  '/',
  asyncHandler(async (req, res, next) => {
    res.json({ ok: true, worlds: await worlds.listServerWorlds(req.params.id) });
  })
);

serverWorlds.post(
  '/copy-to',
  asyncHandler(async (req, res, next) => {
    const { world, targetServerId, mode, newName, ask, confirm } = z
      .object({
        world: worldNameSchema.optional(), // the active one without it
        targetServerId: z.string().trim().min(1).max(40),
        mode: modeSchema.default('replace'),
        newName: worldNameSchema.optional(),
        ask: z.boolean().optional(), // answer what would be replaced, before doing it
        confirm: z.coerce.boolean().optional(),
      })
      .parse(req.body);

    requireContentOn(req, targetServerId);
    if (world) await worlds.mustServerWorld(req.params.id, world);
    const warnings = worlds.copyWarnings(req.params.id, targetServerId, world);
    const question = confirm ? null : await questionBefore(targetServerId, { mode, ask, warnings });
    if (question) return res.json(question);
    const result = await worlds.copyBetweenServers(req.params.id, targetServerId, {
      world,
      mode,
      newName,
      actor: actorOf(req),
    });
    res.json({
      ok: true,
      installedAs: result.installedAs,
      mode: result.mode,
      sizeBytes: result.sizeBytes,
      warnings: result.warnings,
      leftOut: result.leftOut,
    });
  })
);

serverWorlds.post(
  '/duplicate',
  asyncHandler(async (req, res, next) => {
    const { world } = z.object({ world: worldNameSchema }).parse(req.body);
    res.json({ ok: true, ...(await worlds.duplicateWorld(req.params.id, world, { actor: actorOf(req) })) });
  })
);

serverWorlds.post(
  '/rename',
  asyncHandler(async (req, res, next) => {
    const { world, newName } = z.object({ world: worldNameSchema, newName: worldNameSchema }).parse(req.body);
    res.json({ ok: true, ...(await worlds.renameWorld(req.params.id, world, newName, { actor: actorOf(req) })) });
  })
);

serverWorlds.post(
  '/reset',
  asyncHandler(async (req, res, next) => {
    const opts = z
      .object({
        seedMode: z.enum(['keep', 'random', 'custom']).default('random'),
        seed: z.string().trim().max(200).optional(),
        levelType: z.enum(['DEFAULT', 'FLAT', 'LARGEBIOMES', 'AMPLIFIED']).optional(),
        backup: z.coerce.boolean().default(true),
      })
      .parse(req.body);
    const actor = actorOf(req);
    res.json({
      ok: true,
      ...(await tasks.track('Resetting the world…', { serverId: req.params.id, actor, changesFiles: true }, () =>
        worlds.resetWorld(req.params.id, { ...opts, actor })
      )),
    });
  })
);

serverWorlds.post(
  '/activate',
  asyncHandler(async (req, res, next) => {
    const { world } = z.object({ world: worldNameSchema }).parse(req.body);
    res.json({ ok: true, ...(await worlds.activateWorld(req.params.id, world, { actor: actorOf(req) })) });
  })
);

// Staging a consistent world snapshot (save-off / copy / save-on, then a zip in
// data/tmp) is real work - keep it off the viewer role even though it's a GET.
serverWorlds.get(
  '/:world/download',
  require('../middleware/serverAccess').requireCap('content'),
  rejectCrossSiteGet,
  asyncHandler(async (req, res, next) => {
    const world = worldNameSchema.parse(req.params.world);
    const staged = await worlds.prepareWorldDownload(req.params.id, world, { actor: actorOf(req) });
    res.download(staged.absPath, staged.filename, () => {
      fsp.rm(staged.absPath, { force: true }).catch(onTempCleanupFailed);
    });
  })
);

serverWorlds.delete(
  '/:world',
  asyncHandler(async (req, res, next) => {
    const world = worldNameSchema.parse(req.params.world);
    const actor = actorOf(req);
    res.json({
      ok: true,
      ...(await tasks.track('Deleting a world…', { serverId: req.params.id, actor, changesFiles: true }, () =>
        worlds.deleteServerWorld(req.params.id, world, { actor })
      )),
    });
  })
);

// ---------------------------------------------------------------------------

function libVM(row) {
  return {
    id: row.id,
    name: row.name,
    filename: row.filename,
    size: row.size_bytes,
    flavor: row.world_flavor,
    mcVersion: row.version,
    source: row.world_source,
    created: row.created_at,
  };
}

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

function notFound(message) {
  const err = new Error(message);
  err.status = 404;
  return err;
}

// JSON error handlers (same contract as /api): friendly zod messages + status.
for (const r of [router, serverWorlds]) {
  r.use(makeJsonErrorHandler('worlds', { fileTooLarge: 'That archive is too large (20 GB limit).' }));
}

router.serverWorlds = serverWorlds;
module.exports = router;
