// @ts-nocheck - dynamic Docker/NBT/HTTP-JSON interop; not yet under checkJs (incremental typing).
'use strict';

// Update checker: compares pinned packs, overlay mods, and the itzg image
// against the latest available, caching results in update_checks. Scheduled
// daily + on-demand; API-friendly (all lookups go through cached clients).

const path = require('node:path');
const db = require('../db');
const httpError = require('../utils/httpError');
const { recordEvent } = require('../events');
const serversService = require('../services/servers');
const logger = require('../logger')(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');
const packsService = require('../services/packs');
const modrinth = require('../services/modrinthApi');
const curseforge = require('../services/curseforgeApi');
const modsService = require('../services/mods');
const containers = require('../docker/containers');
const images = require('../docker/images');
const javaAdvisory = require('../config/javaAdvisory');
const mojang = require('../services/mojang');
const loaderVersions = require('../services/loaderVersions');
const {
  installedMc,
  effectiveMc,
  followsNewest,
  compareMc,
  atLeast,
  FIXED_MC,
} = require('../services/installedVersion');

const CONTENT_KIND_LABEL = {
  mod: 'Custom Mod',
  datapack: 'Datapack',
  resourcepack: 'Resource Pack',
  plugin: 'Plugin',
};

// itzg env var that pins a build for a server NOT tracking latest - only these
// are the panel's business (empty/unset means the image resolves latest itself
// on every recreate, same as an unpinned modpack "latest" would - see checker.js
// module comment).
const LOADER_BUILD_ENV_KEY = {
  fabric: 'FABRIC_LOADER_VERSION',
  quilt: 'QUILT_LOADER_VERSION',
  forge: 'FORGE_VERSION',
  neoforge: 'NEOFORGE_VERSION',
  paper: 'PAPER_BUILD',
  cleanroom: 'CLEANROOM_LOADER_VERSION',
};
// The loader whose builds a server pins. Cleanroom runs Forge mods, so it counts
// as Forge everywhere else, but its builds are its own.
const buildLoaderOf = (server) => (server.type === 'CLEANROOM' ? 'cleanroom' : modsService.loaderOf(server));

async function checkAll({ actor = 'scheduler' } = {}) {
  const startedAt = Date.now();
  logger.info('Started an update check.', { actor });
  const findings = [];
  // Many servers often resolve to the same image ref (e.g. all java21) - pull
  // and resolve each DISTINCT ref once per run rather than once per server.
  const imageIdCache = new Map();
  for (const server of serversService.listServers()) {
    // 'manual' means "leave me alone": the check rows are still refreshed (so
    // flipping the policy later shows current state instantly), but nothing
    // lands in findings - no badge, no "updates available" event, no bridge
    // notification (#24).
    const quiet = server.update_policy === 'manual';
    // Pack updates
    try {
      const result = await packsService.latestFor(server.id);
      if (result) {
        // GTNH's latestFor already surfaces a real per-version diff link off the
        // index entry itself - prefer that over the platform-derived fallback
        // (which, for GTNH, is only the generic changelogs directory).
        const changelog = result.updateAvailable
          ? result.changelogUrl || packChangelogUrl(result.platform, result.projectRef)
          : null;
        upsertCheck('pack', server.id, result.current.name, {
          isNew: result.updateAvailable,
          latestId: result.latest.id,
          latestName: result.latest.name,
          changelogUrl: changelog,
        });
        if (result.updateAvailable && !quiet && !isUpdateIgnored('pack', server.id, result.latest.id))
          findings.push({
            server: server.display_name,
            kind: 'pack',
            subject: result.projectName,
            current: result.current.name,
            latest: result.latest.name,
          });
      }
    } catch (err) {
      logger.debug('A pack update lookup failed; keeping the cached result.', {
        serverId: server.id,
        err: serializeError(err, { includeStack: false }),
      });
    }

    // Overlay mod updates
    const rows = db.all(
      `SELECT sc.*, lf.platform, lf.project_id, lf.version AS lib_version
       FROM server_content sc JOIN library_files lf ON lf.id = sc.library_id
       WHERE sc.server_id = ? AND sc.managed_by = 'overlay' AND lf.project_id IS NOT NULL`,
      server.id
    );
    // On LATEST that is the version it has installed: what is newer than that may not run on it.
    const mcVersion = effectiveMc(server) || undefined;
    const loader = modsService.loaderOf(server);
    for (const row of rows) {
      try {
        let latest = null;
        let changelogUrl = null;
        if (row.platform === 'modrinth') {
          // Datapacks / resource packs are installed as real .zip files (never
          // the `+mod` jar build a dual-published datapack also ships), so the
          // loader filter does not apply and the newest version that actually
          // carries a .zip is the one on offer - otherwise a jar-only build
          // would surface as a phantom update that can never be applied.
          const zipOnly = modsService.isZipOnlyKind(row.kind);
          const versions = await modrinth.getVersions(row.project_id, {
            loader: zipOnly ? undefined : loader,
            mcVersion,
          });
          const pick = zipOnly ? versions.find((v) => modsService.pickDownloadFile(v, row.kind)) : versions[0];
          if (pick) latest = { id: pick.id, name: pick.version_number };
          changelogUrl = `https://modrinth.com/project/${row.project_id}/changelog`;
        } else if (row.platform === 'curseforge') {
          const files = await curseforge.getFiles(Number(row.project_id), { mcVersion, loader });
          if (files.length) latest = { id: String(files[0].fileId), name: files[0].name };
          changelogUrl = `https://www.curseforge.com/projects/${row.project_id}`;
        } else if (row.platform === 'hangar') {
          const versions = await require('../services/hangarApi').getVersions(row.project_id, { mcVersion });
          if (versions.length) latest = { id: versions[0].name, name: versions[0].name };
          changelogUrl = `https://hangar.papermc.io/${row.project_id}/versions`;
        } else if (row.platform === 'spiget') {
          const versions = await require('../services/spigetApi').getVersions(row.project_id, { limit: 1 });
          if (versions.length) latest = { id: versions[0].versionId, name: versions[0].name };
          changelogUrl = `https://www.spigotmc.org/resources/${row.project_id}/updates`;
        } else if (row.platform === 'github') {
          const releases = await require('../services/githubApi').getReleases(row.project_id);
          const withJars = releases.filter((r) => r.assets.length);
          const rel = withJars.find((r) => !r.prerelease) || withJars[0];
          if (rel) {
            latest = { id: rel.tag, name: rel.tag };
            changelogUrl = rel.htmlUrl;
          }
        }
        if (latest) {
          // Name-to-name comparison - mods.updateFor and listOutdated use the
          // same rule, so a check can never invent a phantom update.
          const isNew = latest.name !== row.lib_version;
          upsertCheck('content', row.id, row.lib_version || '?', {
            isNew,
            latestId: latest.id,
            latestName: latest.name,
            changelogUrl: isNew ? changelogUrl : null,
          });
          // Cache stays accurate above so "un-ignore" needs no re-check; only
          // keep an ignored build out of the findings notification.
          if (isNew && !quiet && latest.name !== row.ignored_update_version)
            findings.push({
              server: server.display_name,
              kind: 'mod',
              subject: row.name,
              current: row.lib_version,
              latest: latest.name,
            });
        }
      } catch (err) {
        logger.debug('An overlay mod update lookup failed; skipping this mod.', {
          serverId: server.id,
          mod: row.name,
          platform: row.platform,
          err: serializeError(err, { includeStack: false }),
        });
      }
    }

    // Docker image updates - any server with a container, pack or standalone.
    try {
      const status = await containers.inspectStatus(server.id);
      if (status.exists && status.imageId) {
        const ref = serversService.resolveImage(server);
        if (!imageIdCache.has(ref)) {
          await images.pullImage(ref).catch((err) =>
            logger.debug('Pulling an image during the update check failed.', {
              ref,
              err: serializeError(err, { includeStack: false }),
            })
          );
          imageIdCache.set(ref, await images.imageId(ref));
        }
        const latestId = imageIdCache.get(ref);
        const isNew = Boolean(latestId) && latestId !== status.imageId;
        // A Java security fix is worth a word even on 'manual'.
        const security = isNew && (await bringsJavaFix(status.imageId, latestId));
        upsertCheck('image', server.id, status.imageId, {
          isNew,
          latestId,
          latestName: ref,
          changelogUrl: null,
          security,
        });
        if (isNew && (!quiet || security) && !isUpdateIgnored('image', server.id, latestId))
          findings.push({
            server: server.display_name,
            kind: 'image',
            subject: ref,
            current: shortId(status.imageId),
            latest: shortId(latestId),
          });
      }
    } catch (err) {
      logger.debug('An image update check failed; keeping the cached result.', {
        serverId: server.id,
        err: serializeError(err, { includeStack: false }),
      });
    }

    // Standalone (non-pack) Minecraft version / loader build updates. An empty
    // loader-build variable already resolves to the newest build whenever the
    // server starts, so there is nothing to check for it.
    if (!packsService.getPack(server.id)) {
      try {
        await checkStandaloneVersion(server, quiet ? [] : findings);
      } catch (err) {
        logger.debug('A standalone version update check failed; keeping the cached result.', {
          serverId: server.id,
          err: serializeError(err, { includeStack: false }),
        });
      }
    }
  }

  db.run(
    `INSERT INTO api_cache (key, value_json, fetched_at) VALUES ('last-update-check', ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, fetched_at = excluded.fetched_at`,
    JSON.stringify({ findings: findings.length })
  );
  recordEvent({
    actor,
    type: 'update-check',
    summary: findings.length
      ? `Update check: ${findings.length} update(s) available.`
      : 'Update check: everything up to date.',
    details: { findings },
  });
  logger.info('Finished an update check.', {
    actor,
    updatesAvailable: findings.length,
    durationMs: Date.now() - startedAt,
  });
  return findings;
}

/** The container's image is from before the Java security fix, and the one on offer has it. */
async function bringsJavaFix(currentId, latestId) {
  const fixed = Date.parse(javaAdvisory.fixedSince);
  return (await images.imageBuiltAt(currentId)) < fixed && (await images.imageBuiltAt(latestId)) >= fixed;
}

function shortId(id) {
  return id ? id.replace(/^sha256:/, '').slice(0, 12) : '?';
}

/**
 * True when the user chose to ignore exactly the update currently on offer for
 * this subject (update_checks.ignored_version === the pending latest_version).
 * A newer build changes latest_version, so the ignore lapses on its own.
 * Content rows keep their own ignore on server_content.ignored_update_version -
 * this is only for the pack / image / mc_version / loader_build kinds.
 */
function isUpdateIgnored(subjectType, subjectId, latestId) {
  if (latestId == null) return false;
  const row = db.get(
    'SELECT ignored_version FROM update_checks WHERE subject_type = ? AND subject_id = ?',
    subjectType,
    subjectId
  );
  return Boolean(row && row.ignored_version != null && String(row.ignored_version) === String(latestId));
}

/**
 * Ignore (or un-ignore) the update currently offered for a pack / image /
 * mc_version / loader_build subject. Pins update_checks.ignored_version to the
 * pending latest_version; `ignore: false` clears it. (Overlay content uses
 * mods.setIgnoredUpdate instead - different table, same behaviour.)
 */
function setUpdateIgnored(subjectType, subjectId, { ignore = true, actor = 'system' } = {}) {
  if (subjectType === 'content') {
    // Callers should route content through mods.setIgnoredUpdate; guard anyway.
    throw httpError(400, 'Use the per-mod ignore for overlay content.');
  }
  const check = db.get('SELECT * FROM update_checks WHERE subject_type = ? AND subject_id = ?', subjectType, subjectId);
  if (!check || !check.latest_version) {
    throw httpError(409, 'No pending update to ignore. Run an update check first.');
  }
  db.run(
    'UPDATE update_checks SET ignored_version = ? WHERE subject_type = ? AND subject_id = ?',
    ignore ? check.latest_version : null,
    subjectType,
    subjectId
  );
  // Every non-content subject here is keyed by server id.
  recordEvent({
    serverId: subjectId,
    actor,
    type: ignore ? 'update-ignored' : 'update-unignored',
    summary: `${ignore ? 'Ignoring' : 'No longer ignoring'} ${check.latest_name || check.latest_version} (${subjectType.replace('_', ' ')}).`,
  });
  return { ignored: ignore ? check.latest_version : null };
}

/**
 * A server on LATEST moves to the newest version whenever it starts, so one that
 * keeps running (or is stopped for long) stays behind without anybody being told
 * (#132). It is offered what LATEST installs now, when that is newer than what it
 * has: an early build only on a server that was set to take those.
 */
async function checkFollowingVersion(server, findings) {
  const installed = installedMc(server);
  const { hasPinnedBuild } = require('../services/versionChange');
  let target = null;
  if (installed && loaderVersions.listsVersions(server.type) && !hasPinnedBuild(server)) {
    const latest = await loaderVersions.latestMcFor(server.type, server.env);
    const manifest = await mojang.getVersionManifest();
    if (latest && (compareMc(latest, installed, manifest.versions) || 0) > 0) target = latest;
  }
  // Purpur's LATEST takes early builds without being asked to. The Overview names
  // that version, but it is not an update to recommend.
  if (target && server.type === 'PURPUR' && (await loaderVersions.mcBuildState('PURPUR', target)).state === 'early')
    target = null;
  // The same rule as below: a modded server is only offered what every mod can follow.
  if (target && !require('../services/compat').upgradeVerdict(server.id, target).allowed) target = null;
  upsertCheck('mc_version', server.id, server.mc_version, {
    isNew: Boolean(target),
    latestId: target,
    latestName: target,
    changelogUrl: null,
  });
  if (target && !isUpdateIgnored('mc_version', server.id, target))
    findings.push({
      server: server.display_name,
      kind: 'mc_version',
      subject: 'Minecraft version',
      current: installed,
      latest: target,
    });
}

/** Take back the offer above once the server has installed that version, by itself or not. */
function settleFollowingVersion(serverId) {
  const server = serversService.getServer(serverId);
  if (!server || server.mc_version !== 'LATEST') return;
  const row = db.get(
    "SELECT latest_version FROM update_checks WHERE subject_type = 'mc_version' AND subject_id = ? AND latest_version IS NOT NULL",
    serverId
  );
  const installed = row && installedMc(server);
  if (installed && atLeast(installed, row.latest_version))
    db.run("DELETE FROM update_checks WHERE subject_type = 'mc_version' AND subject_id = ?", serverId);
}

// These publish a build per Minecraft version, some time after Mojang does.
const LOADER_TYPES = new Set(['FORGE', 'NEOFORGE', 'FABRIC', 'QUILT']);

/** MC version + loader/Paper build checks for a server with no managed modpack. */
async function checkStandaloneVersion(server, findings) {
  const loader = modsService.loaderOf(server);
  if (server.mc_version === 'LATEST') await checkFollowingVersion(server, findings);
  if (server.mc_version && !followsNewest(server.mc_version) && !FIXED_MC[server.type]) {
    const manifest = await mojang.getVersionManifest();
    const latestRelease = manifest.latest && manifest.latest.release;
    // What to OFFER is not simply "the newest release". On a modded server a
    // Minecraft version only counts as an upgrade when every installed mod has
    // a build for it, so the offer is capped at the compatibility ceiling from
    // the server's last version scan - and when that ceiling cannot be
    // established (no scan, a stale one, an unidentifiable jar), nothing is
    // offered at all (#52). An unmodded server keeps the plain newest-release
    // behaviour, because for it there is nothing to be incompatible with -
    // except the plugin family (#53): Paper (and forks) publish per-MC builds
    // and lag Mojang's releases, so a default-channel Paper server must never
    // be offered a Minecraft version Paper has not built. The loader's build
    // probe is authoritative here (a PaperMC outage is treated as supported).
    const compat = require('../services/compat');
    const modded = compat.appliesTo(server.id) && compat.modCount(server.id) > 0;
    const ceiling = modded ? compat.compatCeiling(server.id) : null;
    const target = modded
      ? ceiling.ceiling
      : LOADER_TYPES.has(server.type)
        ? await loaderVersions.newestReadyMc(server.type, manifest.versions, server.mc_version)
        : latestRelease;
    if (target && target !== server.mc_version) {
      const ids = manifest.versions.map((v) => v.id);
      const curIdx = ids.indexOf(server.mc_version);
      const targetIdx = ids.indexOf(target);
      // Manifest is newest-first - only offer a version strictly newer than the
      // pin. An unrecognized pin (curIdx === -1) can't be verified as older, so
      // it's treated as "offer it" rather than silently never surfacing.
      const isNew = curIdx === -1 || (targetIdx !== -1 && targetIdx < curIdx);
      // Plugin-family gate (#53): a default-channel Paper server must never be
      // offered a Minecraft version the loader has not built. The probe is
      // authoritative only when it HEARD back from the registry - an outage is
      // treated as supported so it can never invent a hold.
      let gateHeld = false;
      if (!modded && loader === 'paper' && isNew) {
        const channel = server.env.PAPER_CHANNEL || 'default';
        const gate = await loaderVersions.mcAvailableOnServerType(server.type, target, { channel });
        const early =
          server.type === 'PURPUR' && (await loaderVersions.mcBuildState('PURPUR', target)).state === 'early';
        if (!gate.supported || early) {
          gateHeld = true;
          // Write the row exactly like the held-back branch below, so a
          // previously cached phantom 26.3 badge is cleared in the same pass.
          upsertCheck('mc_version', server.id, server.mc_version, {
            isNew: false,
            latestId: null,
            latestName: null,
            changelogUrl: null,
          });
          logger.debug('Holding back a Minecraft version offer; the loader has no build for it on this channel.', {
            serverId: server.id,
            target,
            channel,
            type: server.type,
          });
        }
      }
      if (!gateHeld) {
        upsertCheck('mc_version', server.id, server.mc_version, {
          isNew,
          latestId: target,
          latestName: target,
          changelogUrl: null,
        });
        if (isNew && !isUpdateIgnored('mc_version', server.id, target))
          findings.push({
            server: server.display_name,
            kind: 'mc_version',
            subject: 'Minecraft version',
            current: server.mc_version,
            latest: target,
          });
      }
    } else {
      // Held back (or already current): clear any offer a previous run cached,
      // so a scan that discovers an incompatibility retires yesterday's badge.
      upsertCheck('mc_version', server.id, server.mc_version, {
        isNew: false,
        latestId: null,
        latestName: null,
        changelogUrl: null,
      });
      if (modded && ceiling.reason !== 'ok' && ceiling.reason !== 'no-compatible-version') {
        logger.debug('Holding back a Minecraft version offer; compatibility is not established.', {
          serverId: server.id,
          reason: ceiling.reason,
          unknownMods: ceiling.unknownCount,
        });
      }
    }
  }

  const buildLoader = buildLoaderOf(server);
  const envKey = buildLoader && LOADER_BUILD_ENV_KEY[buildLoader];
  const pinned = envKey && server.env[envKey];
  if (pinned) {
    const channel = loader === 'paper' ? server.env.PAPER_CHANNEL || 'default' : undefined;
    const { builds } = await loaderVersions.getBuilds(buildLoader, effectiveMc(server) || server.mc_version, {
      channel,
    });
    // Forge marks a recommended build, and that is what gets offered; elsewhere
    // the newest. Skip the "Latest (recommended)" no-pin sentinel either way.
    // A pre-release ("-beta.4") is only offered to a server already on one: a
    // server pinned to a release is never pushed onto a beta.
    // Cleanroom calls every build an alpha, so there it means nothing.
    const onPreRelease = String(pinned).includes('-') || buildLoader === 'cleanroom';
    const newest =
      builds.find((b) => b.recommended) ||
      builds.find((b) => b.version && (onPreRelease || !String(b.version).includes('-')));
    // Only ever an upgrade: a server pinned past the recommended build (the
    // Versions tab allows any build) must not be offered a step back.
    const isNew = Boolean(newest) && loaderVersions.compareBuilds(newest.version, pinned) > 0;
    upsertCheck('loader_build', server.id, pinned, {
      isNew,
      latestId: newest ? newest.version : null,
      latestName: newest ? newest.label : null,
      changelogUrl: null,
    });
    if (isNew && !isUpdateIgnored('loader_build', server.id, newest.version))
      findings.push({
        server: server.display_name,
        kind: 'loader_build',
        subject: `${buildLoader} build`,
        current: pinned,
        latest: newest.version,
      });
  }
}

/**
 * Cache one check result. The latest_* columns are only populated when the
 * subject is ACTUALLY outdated (isNew) - latest_version holds the platform id,
 * latest_name the human-readable version name. Up-to-date subjects get NULLs,
 * so `latest_version IS NOT NULL` cleanly means "update available".
 */
function upsertCheck(subjectType, subjectId, current, { isNew, latestId, latestName, changelogUrl, security = false }) {
  db.run(
    `INSERT INTO update_checks (subject_type, subject_id, current_version, latest_version, latest_name, changelog_url, security, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(subject_type, subject_id) DO UPDATE SET
       current_version = excluded.current_version, latest_version = excluded.latest_version,
       latest_name = excluded.latest_name, changelog_url = excluded.changelog_url,
       security = excluded.security, checked_at = excluded.checked_at`,
    subjectType,
    subjectId,
    current,
    isNew ? latestId : null,
    isNew ? latestName : null,
    isNew ? changelogUrl : null,
    security ? 1 : 0
  );
}

function packChangelogUrl(platform, projectRef) {
  if (platform === 'modrinth') return `https://modrinth.com/project/${projectRef}/changelog`;
  if (platform === 'curseforge') return `https://www.curseforge.com/minecraft/modpacks/${projectRef}/files`;
  // Fallback only: latestFor's gtnh branch normally supplies a real per-version
  // link straight from the index entry (see checkAll above). This is the "all
  // files" equivalent for the rare case a version's changelog href didn't pass
  // safeChangelogUrl's github.com/https check.
  if (platform === 'gtnh') return 'https://github.com/GTNewHorizons/DreamAssemblerXXL/tree/master/releases/changelogs';
  return null;
}

/** Everything outdated, joined for the Updates page. */
function listOutdated() {
  const rows = [];
  // ignored rows stay in the list (greyed, with an "un-ignore" action) so the
  // Updates page is the one place to manage them; countOutdated() and the
  // digest exclude them instead.
  const ignoredByVersion = (c) => c.ignored_version != null && String(c.ignored_version) === String(c.latest_version);
  const checks = db.all('SELECT * FROM update_checks WHERE latest_version IS NOT NULL');

  // One pair of batched reads feeds every pack row (instead of a per-row get
  // for the server + pack each), and the content rows' server join is batched
  // by content id. Bound by the handful of outdated rows, but keeps the page
  // at ~3 queries regardless of how many servers it lists.
  const packIds = [...new Set(checks.filter((c) => c.subject_type === 'pack').map((c) => c.subject_id))];
  const packsById = new Map();
  const packServerById = new Map();
  if (packIds.length) {
    const ids = JSON.stringify(packIds);
    for (const r of db.all(`SELECT * FROM server_packs WHERE server_id IN (SELECT value FROM json_each(?))`, ids))
      packsById.set(r.server_id, r);
    for (const r of db.all(
      `SELECT id, display_name FROM servers WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL AND update_policy != 'manual'`,
      ids
    ))
      packServerById.set(r.id, r);
  }
  const contentIds = [...new Set(checks.filter((c) => c.subject_type === 'content').map((c) => c.subject_id))];
  const contentById = new Map();
  if (contentIds.length) {
    const ids = JSON.stringify(contentIds);
    for (const r of db.all(
      `SELECT sc.*, s.display_name, s.id AS sid FROM server_content sc
         JOIN servers s ON s.id = sc.server_id AND s.deleted_at IS NULL AND s.update_policy != 'manual'
        WHERE sc.id IN (SELECT value FROM json_each(?))`,
      ids
    ))
      contentById.set(r.id, r);
  }

  for (const c of checks) {
    if (c.subject_type === 'pack') {
      const server = packServerById.get(c.subject_id);
      const pack = packsById.get(c.subject_id);
      if (server && pack && pack.pinned_version_id !== c.latest_version) {
        rows.push({
          serverId: server.id,
          server: server.display_name,
          kind: 'Modpack',
          subjectType: 'pack',
          subject: pack.project_name,
          current: pack.pinned_version_name,
          latest: c.latest_name,
          versionId: c.latest_version,
          changelogUrl: c.changelog_url || null,
          ignored: ignoredByVersion(c),
        });
      }
    } else if (c.subject_type === 'content') {
      const row = contentById.get(c.subject_id);
      // Name-to-name: skip only rows the user already updated since the last
      // check. An ignored row still shows (greyed) so it can be un-ignored here.
      if (row && c.latest_name && c.latest_name !== row.version) {
        rows.push({
          serverId: row.sid,
          server: row.display_name,
          kind: CONTENT_KIND_LABEL[row.kind] || 'Custom Mod',
          subjectType: 'content',
          subject: row.name,
          current: c.current_version,
          latest: c.latest_name,
          contentId: row.id,
          changelogUrl: c.changelog_url || null,
          ignored: c.latest_name === row.ignored_update_version,
        });
      }
    } else if (c.subject_type === 'image') {
      const server = serversService.getServer(c.subject_id);
      if (server && server.update_policy === 'manual' && !c.security) continue;
      // No durable local field records "the image this container was built
      // from" - a stale row simply self-corrects on the next checkAll() run
      // (re-pull + re-compare), same eventual-consistency window as everything
      // else here. Still-existing container is the only cheap guard available.
      if (server && server.container_id) {
        rows.push({
          serverId: server.id,
          server: server.display_name,
          kind: 'Docker image',
          subjectType: 'image',
          subject: c.latest_name,
          current: shortId(c.current_version),
          latest: shortId(c.latest_version),
          imageUpgrade: true,
          mcSetting: server.mc_version,
          security: c.security ? javaAdvisory.id : null,
          changelogUrl: null,
          ignored: ignoredByVersion(c),
        });
      }
    } else if (c.subject_type === 'mc_version') {
      const server = serversService.getServer(c.subject_id);
      if (server && server.update_policy === 'manual') continue;
      const following = server && server.mc_version === 'LATEST';
      const installed = following ? installedMc(server) : null;
      // Started since the check, so LATEST has moved it on already.
      if (following && (!installed || atLeast(installed, c.latest_version))) continue;
      if (server && server.mc_version === c.current_version) {
        rows.push({
          serverId: server.id,
          server: server.display_name,
          kind: 'Minecraft version',
          subjectType: 'mc_version',
          subject: 'Minecraft version',
          current: following ? installed : c.current_version,
          latest: c.latest_name,
          targetVersion: following ? 'LATEST' : c.latest_version,
          changelogUrl: c.changelog_url || null,
          ignored: ignoredByVersion(c),
        });
      }
    } else if (c.subject_type === 'loader_build') {
      const server = serversService.getServer(c.subject_id);
      if (server && server.update_policy === 'manual') continue;
      if (server) {
        const loader = buildLoaderOf(server);
        const envKey = loader && LOADER_BUILD_ENV_KEY[loader];
        if (envKey && server.env[envKey] === c.current_version) {
          rows.push({
            serverId: server.id,
            server: server.display_name,
            kind: 'Loader build',
            subjectType: 'loader_build',
            subject: `${loader} build`,
            current: c.current_version,
            latest: c.latest_name || c.latest_version,
            targetLoaderBuild: c.latest_version,
            envKey,
            changelogUrl: null,
            ignored: ignoredByVersion(c),
          });
        }
      }
    }
  }
  return rows;
}

/**
 * Just the count from listOutdated()'s same filter logic, as one aggregate
 * query instead of N+1 row-by-row lookups - used for the sidebar badge that's
 * computed on every single page render (see web/routes/index.js), where the
 * full per-row join-and-materialize listOutdated() does is pure waste when
 * only a number is needed.
 */
// Every page asks for these numbers for its badge, and the dashboard asks twice.
// They only change when something is written, so an answer is kept until SQLite
// has changed a row: any row, since a server's update policy, a mod's version
// and a finished check all count, and no writer has to remember to say so.
let outdated = { key: '', changes: -1, counts: { all: 0, mods: 0, server: 0 } };

/**
 * @param {{ serverIds?: Iterable<string> | null }} [opts] restrict to these
 *   servers (per-user visibility); omitted = every server
 */
function countOutdatedByKind({ serverIds = null } = {}) {
  const key = serverIds ? [...serverIds].sort().join('|') : '*';
  const changes = db.get('SELECT total_changes() AS n').n;
  if (outdated.key === key && outdated.changes === changes) return { ...outdated.counts };
  // Same predicate for everyone; the visibility scope is one extra clause.
  const scope = serverIds ? ' AND s.id IN (SELECT value FROM json_each(?))' : '';
  const scopeParams = serverIds ? [JSON.stringify([...serverIds])] : [];
  const row = db.get(
    `
    SELECT
      (SELECT COUNT(*) FROM update_checks c
         JOIN server_packs p ON p.server_id = c.subject_id
         JOIN servers s ON s.id = c.subject_id AND s.deleted_at IS NULL AND s.update_policy != 'manual'${scope}
         WHERE c.subject_type = 'pack' AND c.latest_version IS NOT NULL
           AND p.pinned_version_id != c.latest_version
           AND (c.ignored_version IS NULL OR c.ignored_version != c.latest_version))
      AS packs,
      (SELECT COUNT(*) FROM update_checks c
         JOIN server_content sc ON sc.id = c.subject_id
         JOIN servers s ON s.id = sc.server_id AND s.deleted_at IS NULL AND s.update_policy != 'manual'${scope}
         WHERE c.subject_type = 'content' AND c.latest_version IS NOT NULL
           AND c.latest_name IS NOT NULL AND c.latest_name != sc.version
           AND (sc.ignored_update_version IS NULL OR sc.ignored_update_version != c.latest_name))
      AS content,
      (SELECT COUNT(*) FROM update_checks c
         JOIN servers s ON s.id = c.subject_id AND s.deleted_at IS NULL AND (s.update_policy != 'manual' OR c.security = 1)${scope}
         WHERE c.subject_type = 'image' AND c.latest_version IS NOT NULL AND s.container_id IS NOT NULL
           AND (c.ignored_version IS NULL OR c.ignored_version != c.latest_version))
      AS images,
      (SELECT COUNT(*) FROM update_checks c
         JOIN servers s ON s.id = c.subject_id AND s.deleted_at IS NULL AND s.update_policy != 'manual'${scope}
         WHERE c.subject_type = 'mc_version' AND c.latest_version IS NOT NULL AND s.mc_version = c.current_version
           AND (c.ignored_version IS NULL OR c.ignored_version != c.latest_version))
      AS mc,
      (SELECT COUNT(*) FROM update_checks c
         JOIN servers s ON s.id = c.subject_id AND s.deleted_at IS NULL AND s.update_policy != 'manual'${scope}
         WHERE c.subject_type = 'loader_build' AND c.latest_version IS NOT NULL
           AND (c.ignored_version IS NULL OR c.ignored_version != c.latest_version))
      AS loader
  `,
    ...scopeParams,
    ...scopeParams,
    ...scopeParams,
    ...scopeParams,
    ...scopeParams
  );
  const packs = row?.packs || 0;
  const content = row?.content || 0;
  const images = row?.images || 0;
  const mc = row?.mc || 0;
  const loader = row?.loader || 0;
  const counts = {
    all: packs + content + images + mc + loader,
    // Mods/plugins/datapacks/resource packs the user installed as content.
    mods: packs + content,
    // Server-level rebuilds: the container image or the Minecraft/loader version.
    server: images + mc + loader,
  };
  outdated = { key, changes, counts };
  return { ...counts };
}

/** @param {{ serverIds?: Iterable<string> | null }} [opts] see countOutdatedByKind */
function countOutdated(opts) {
  return countOutdatedByKind(opts).all;
}

/** The Java security fix a server's image update carries, unless that update was ignored: `{id}` or null. */
function pendingJavaFix(serverId) {
  const row = db.get(
    `SELECT 1 AS found FROM update_checks c JOIN servers s ON s.id = c.subject_id AND s.container_id IS NOT NULL
      WHERE c.subject_type = 'image' AND c.subject_id = ? AND c.security = 1 AND c.latest_version IS NOT NULL
        AND (c.ignored_version IS NULL OR c.ignored_version != c.latest_version)`,
    serverId
  );
  return row ? { id: javaAdvisory.id } : null;
}

function lastCheckedAt() {
  const row = db.get("SELECT fetched_at FROM api_cache WHERE key = 'last-update-check'");
  return row ? row.fetched_at : null;
}

module.exports = {
  checkAll,
  listOutdated,
  countOutdated,
  countOutdatedByKind,
  lastCheckedAt,
  setUpdateIgnored,
  settleFollowingVersion,
  pendingJavaFix,
};
