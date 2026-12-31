'use strict';

// Automations API. Mounted at /api/servers/:id/automations behind the console
// permission for writes (mergeParams carries :id down from the mount point).
// What an automation does takes that action's own permission too, which
// src/automations checks for every change and again for every run.

const express = require('express');
const { z } = require('zod');
const asyncHandler = require('../middleware/asyncHandler');
const { makeJsonErrorHandler } = require('../middleware/jsonErrorHandler');
const httpError = require('../../utils/httpError');
const servers = require('../../services/servers');
const tasks = require('../../services/tasks');
const automations = require('../../automations');
const engine = require('../../automations/engine');

const router = express.Router({ mergeParams: true });

const inputSchema = z.object({
  event: z.string().max(40),
  minutes: z.number().int().optional(),
  gb: z.number().int().optional(),
  action: z.string().max(40),
  text: z.string().max(2000).optional(),
  command: z.string().max(2000).optional(),
});

router.use((req, res, next) => {
  next(servers.getServer(req.params.id) ? undefined : httpError(404, 'Server not found.'));
});

router.get('/', (req, res) => {
  res.json({ ok: true, automations: automations.listFor(req.params.id, req.user) });
});

router.post('/', (req, res) => {
  const saved = automations.create(req.params.id, inputSchema.parse(req.body), req.user);
  res.status(201).json({ ok: true, id: saved.id });
});

router.put('/:automationId', (req, res) => {
  automations.update(req.params.id, req.params.automationId, inputSchema.parse(req.body), req.user);
  res.json({ ok: true });
});

router.post('/:automationId/toggle', (req, res) => {
  const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
  automations.setEnabled(req.params.id, req.params.automationId, enabled, req.user);
  res.json({ ok: true });
});

router.delete('/:automationId', (req, res) => {
  automations.remove(req.params.id, req.params.automationId, req.user);
  res.json({ ok: true });
});

// Really does it, once. A backup or a restart takes a while, so those answer with a task.
router.post(
  '/:automationId/test',
  asyncHandler(async (req, res) => {
    const { player } = z.object({ player: z.string().trim().max(20).optional() }).parse(req.body);
    const { id, automationId } = req.params;
    const { user } = req;
    const automation = automations.get(id, automationId);
    automations.assertAllowed(user, id, automation.action);
    if (automation.action !== 'backup' && automation.action !== 'restart') {
      const result = await engine.test(id, automationId, { player }, user);
      return res.json(result); // ok: false and why, when the server refused it
    }
    const name = servers.getServer(id).display_name;
    const title = automation.action === 'backup' ? `Backing up ${name}…` : `Restarting ${name}…`;
    const taskId = tasks.run(title, { serverId: id, actor: user.username }, (task) =>
      engine.test(id, automationId, { player }, user, task)
    );
    res.status(202).json({ ok: true, taskId });
  })
);

router.use(makeJsonErrorHandler('automations-api'));

module.exports = router;
