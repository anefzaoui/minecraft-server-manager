'use strict';

// Automations across servers, at /api/automations: one for one server, several, or
// all of them. No single server is in the path, so src/automations checks each one
// an automation is for, and answers for a hidden server as for a missing one.

const express = require('express');
const { z } = require('zod');
const asyncHandler = require('../middleware/asyncHandler');
const { makeJsonErrorHandler } = require('../middleware/jsonErrorHandler');
const httpError = require('../../utils/httpError');
const automations = require('../../automations');
const { inputSchema, runTest } = /** @type {any} */ (require('./automations'));

const router = express.Router();

const sharedSchema = inputSchema.extend({
  scope: z.enum(['servers', 'all']),
  serverIds: z.array(z.string().max(40)).max(1000).default([]),
});

router.get('/', (req, res) => {
  res.json({ ok: true, automations: automations.listAll(req.user) });
});

router.post('/', (req, res) => {
  const { scope, serverIds, ...input } = sharedSchema.parse(req.body);
  res.status(201).json({ ok: true, id: automations.create({ scope, serverIds }, input, req.user).id });
});

router.put('/:automationId', (req, res) => {
  const { scope, serverIds, ...input } = sharedSchema.parse(req.body);
  automations.change(req.params.automationId, input, req.user, { scope, serverIds });
  res.json({ ok: true });
});

/** The server named in the body, when this person may know it. */
function named(req, serverId) {
  if (!automations.sees(req.user, serverId)) throw httpError(404, 'Server not found.');
  return serverId;
}

// On one server, or without a name on every server where this person may switch it.
router.post('/:automationId/toggle', (req, res) => {
  const { enabled, serverId } = z
    .object({ enabled: z.boolean(), serverId: z.string().max(40).optional() })
    .parse(req.body);
  const { automationId } = req.params;
  if (serverId === undefined) automations.setEnabledEverywhere(automationId, enabled, req.user);
  else automations.setEnabled(named(req, serverId), automationId, enabled, req.user);
  res.json({ ok: true });
});

router.delete('/:automationId', (req, res) => {
  automations.removeEverywhere(req.params.automationId, req.user);
  res.json({ ok: true });
});

router.post(
  '/:automationId/test',
  asyncHandler(async (req, res) => {
    const { serverId } = z.object({ serverId: z.string().max(40) }).parse(req.body);
    await runTest(req, res, named(req, serverId));
  })
);

router.use(makeJsonErrorHandler('automations-api'));

module.exports = router;
