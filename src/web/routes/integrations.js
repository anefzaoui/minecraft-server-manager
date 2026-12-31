'use strict';

// Integrations API. Mounted at /api/servers/:id/integrations (mergeParams
// gives this router access to :id).

const asyncHandler = require('../middleware/asyncHandler');
const { makeJsonErrorHandler } = require('../middleware/jsonErrorHandler');
const express = require('express');
const fs = require('node:fs');
const { z } = require('zod');
const discord = require('../../integrations/discord');
const invites = require('../../integrations/invites');
const statusPage = require('../../integrations/statusPage');
const publicMap = require('../../integrations/publicMap');
const mapService = require('../../services/map');
const serversService = require('../../services/servers');
const { rejectCrossSiteGet } = require('../middleware/auth');
const { recordEvent } = require('../../events');
const httpError = require('../../utils/httpError');

const router = express.Router({ mergeParams: true });

const serverIdSchema = z.string().regex(/^srv_[\w-]+$/, 'Invalid server id.');

function mustGet(req) {
  const serverId = serverIdSchema.parse(req.params.id);
  const server = serversService.getServer(serverId);
  if (!server) {
    const err = new Error('Server not found');
    err.status = 404;
    throw err;
  }
  return server;
}

router.get(
  '/',
  asyncHandler(async (req, res, next) => {
    const server = mustGet(req);
    res.json({
      ok: true,
      discord: discord.getConfig(server.id, { canEdit: res.locals.perms.settings }),
      statusPage: statusPage.getStatusPage(server.id),
      publicMap: publicMap.getPublicMap(server.id),
      invite: await invites.inviteInfo(server.id, { seenAs: req.hostname }),
    });
  })
);

const discordSchema = z.object({
  enabled: z.boolean(),
  webhookUrl: z
    .string()
    .trim()
    .max(400)
    .regex(
      /^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//,
      'The webhook URL must start with https://discord.com/api/webhooks/.'
    )
    .or(z.literal(''))
    .optional(),
  events: z
    .object({
      lifecycle: z.boolean().optional(),
      crashes: z.boolean().optional(),
      backups: z.boolean().optional(),
      updates: z.boolean().optional(),
      players: z.boolean().optional(),
      alerts: z.boolean().optional(),
    })
    .optional(),
});

router.post(
  '/discord',
  asyncHandler((req, res, next) => {
    const server = mustGet(req);
    const input = discordSchema.parse(req.body);
    const config = discord.setConfig(server.id, input);
    recordEvent({
      serverId: server.id,
      actor: req.user ? req.user.username : 'admin',
      type: 'integration-changed',
      summary: `Discord webhook ${config.enabled ? 'enabled' : 'disabled'}${input.webhookUrl !== undefined ? ' (URL updated)' : ''}.`,
    });
    res.json({ ok: true, discord: config });
  })
);

router.post(
  '/discord/test',
  asyncHandler(async (req, res, next) => {
    const server = mustGet(req);
    res.json(await discord.testWebhook(server.id));
  })
);

router.get(
  '/invite',
  asyncHandler(async (req, res, next) => {
    const server = mustGet(req);
    res.json({ ok: true, invite: await invites.inviteInfo(server.id, { seenAs: req.hostname }) });
  })
);

// Regenerates the .mrpack (mod-list walk + zip in data/tmp) on every hit - keep
// it off the viewer role even though it's a GET.
router.get(
  '/invite/modpack.mrpack',
  require('../middleware/serverAccess').requireCap('content'),
  rejectCrossSiteGet,
  asyncHandler(async (req, res, next) => {
    const server = mustGet(req);
    const host = req.query.host ? z.string().trim().max(260).parse(req.query.host) : undefined;
    const pack = await invites.generateMrpack(server.id, { host });
    // Streamed from data/tmp, then deleted - generated fresh per download so
    // it always reflects the current mod list.
    res.download(pack.absPath, pack.filename, () => {
      fs.unlink(pack.absPath, () => {});
    });
  })
);

router.post(
  '/status-page',
  asyncHandler((req, res, next) => {
    const server = mustGet(req);
    const { enabled, slug } = z
      .object({
        enabled: z.boolean(),
        // Slug required only when enabling - a page that never had one must
        // still be switch-off-able.
        slug: z
          .string()
          .trim()
          .regex(/^[a-z0-9-]{3,40}$/, 'Slug must be 3 to 40 characters: lowercase letters, digits, or dashes.')
          .optional(),
      })
      .refine((v) => !v.enabled || v.slug, { message: 'A slug is required to enable the status page.' })
      .parse(req.body);
    const config = statusPage.setStatusPage(server.id, { enabled, slug: slug || null });
    recordEvent({
      serverId: server.id,
      actor: req.user ? req.user.username : 'admin',
      type: 'integration-changed',
      summary: `Public status page ${config.enabled ? `enabled at /status/${config.slug}` : 'disabled'}.`,
    });
    res.json({ ok: true, statusPage: config });
  })
);

router.post(
  '/public-map',
  asyncHandler((req, res, next) => {
    const server = mustGet(req);
    const { enabled, slug } = z
      .object({
        enabled: z.boolean(),
        // Needed only to switch it on: switching off keeps the stored address.
        slug: z
          .string()
          .trim()
          .regex(publicMap.SLUG_RE, 'The map address must be 3 to 40 lowercase letters, numbers, or dashes.')
          .optional(),
      })
      .refine((v) => !v.enabled || v.slug, { message: 'Enter an address for the public map first.' })
      .parse(req.body);
    if (enabled && !mapService.getMapConfig(server.id).enabled) {
      throw httpError(409, 'Turn on the live map first. The public link shows the same map.');
    }
    const before = publicMap.getPublicMap(server.id);
    const config = publicMap.setPublicMap(server.id, { enabled, slug: slug || null });
    if (before.enabled !== config.enabled || (config.enabled && before.slug !== config.slug)) {
      recordEvent({
        serverId: server.id,
        actor: req.user ? req.user.username : 'admin',
        type: 'integration-changed',
        summary: `Public map link ${config.enabled ? `turned on at ${config.path}` : 'turned off'}.`,
      });
    }
    res.json({ ok: true, publicMap: config });
  })
);

// JSON error handler, same shape as routes/api.js
router.use(makeJsonErrorHandler('integrations'));

module.exports = router;
