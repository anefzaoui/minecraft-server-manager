'use strict';

// Bring in a Minecraft server that already runs in Docker (#159). Admins only:
// it reads any folder a container has and stops containers the panel didn't make.
//
//   GET  /              the containers that can be brought in, a running copy, and an original that waits
//   POST /waiting/start  try now to start the original that could not be started again
//   POST /waiting/leave  stop trying: it stays as it is
//   GET  /:id           what a copy would take over, change, and leave behind
//   GET  /:id/size      how large its files are and whether they fit (slow)
//   POST /:id           start the copy; returns {ok, taskId}, poll /api/tasks/:id
//   POST /cancel        end a running copy and undo it

const express = require('express');
const { z } = require('zod');
const asyncHandler = require('../middleware/asyncHandler');
const { makeJsonErrorHandler } = require('../middleware/jsonErrorHandler');
const { requireRole } = require('../middleware/auth');
const dockerImport = require('../../services/dockerImport');

const router = express.Router();
router.use(requireRole('admin'));

const containerId = z.string().regex(/^[0-9a-f]{64}$/, 'That is not a container.');

const startSchema = z.object({
  name: z.string().trim().min(1, 'Give the new server a name.').max(80),
  // The person agreed that the original stops while its files are copied.
  stopOriginal: z.boolean().default(false),
  startAgain: z.boolean().default(false),
  portGame: z.coerce.number().int().min(1024).max(64535).optional(),
  diskQuotaGb: z.coerce.number().min(0).max(16384),
});

router.get(
  '/',
  asyncHandler(async (req, res) => {
    res.json({
      ok: true,
      containers: await dockerImport.list(),
      running: dockerImport.running(),
      waiting: dockerImport.waiting(),
    });
  })
);

router.post(
  '/cancel',
  asyncHandler(async (req, res) => {
    const { taskId } = z.object({ taskId: z.string().max(40) }).parse(req.body);
    dockerImport.cancel(taskId);
    res.json({ ok: true });
  })
);

router.post(
  '/waiting/start',
  asyncHandler(async (req, res) => {
    res.json({ ok: true, ...(await dockerImport.startWaiting()) });
  })
);

router.post(
  '/waiting/leave',
  asyncHandler(async (req, res) => {
    await dockerImport.leaveStopped();
    res.json({ ok: true });
  })
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    res.json({ ok: true, container: await dockerImport.preview(containerId.parse(req.params.id)) });
  })
);

router.get(
  '/:id/size',
  asyncHandler(async (req, res) => {
    res.json({ ok: true, ...(await dockerImport.measure(containerId.parse(req.params.id))) });
  })
);

router.post(
  '/:id',
  asyncHandler(async (req, res) => {
    const input = startSchema.parse(req.body);
    const taskId = await dockerImport.start(containerId.parse(req.params.id), input, { actor: req.user.username });
    res.status(202).json({ ok: true, taskId });
  })
);

router.use(makeJsonErrorHandler('docker-import-api'));

module.exports = router;
