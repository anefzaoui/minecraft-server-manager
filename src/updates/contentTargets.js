// @ts-nocheck - dynamic HTTP-JSON interop with the mod registries (incremental typing).
'use strict';

// Which build of an installed mod is an update. One choice for the update check (the
// badge a person sees) and for automatic updates:
//   - made for the server's Minecraft version and loader, or server software,
//   - published after the installed one (the newest build for a version can be
//     older than a build somebody installed on purpose, or the site took the
//     installed one down),
//   - at least as stable: somebody on releases isn't offered a beta, somebody on
//     betas is.
// An automatic update asks for more, because nobody looks at it first: the registry
// lists the build for the server's exact Minecraft version, the panel may download
// it, and everything it newly requires is on the server already. Anything else stays
// an update a person applies, with the reason.

const modrinth = require('../services/modrinthApi');
const curseforge = require('../services/curseforgeApi');
const modsService = require('../services/mods');
const { newerThan, unlessGone } = require('../utils/published');

const STABILITY = { release: 0, beta: 1, alpha: 2 };
const stability = (type) => STABILITY[type] ?? 0;

/**
 * One registry's builds in one shape, in the registry's order.
 *   exact: listed for the server's Minecraft version, not just not ruled out
 * @typedef {{ id: string, name: string, type: string, at: number, requires: string[], downloadable: boolean, exact: boolean, url?: string }} Build
 */

const fromModrinth = (v) => ({
  id: v.id,
  name: v.version_number,
  type: v.version_type || 'release',
  at: Date.parse(v.date_published || ''),
  requires: (v.dependencies || [])
    .filter((d) => d.dependency_type === 'required' && d.project_id)
    .map((d) => String(d.project_id)),
  downloadable: true,
  exact: true,
});

const fromCurseforge = (f) => ({
  id: String(f.fileId),
  name: f.name,
  type: f.releaseType || 'release',
  at: Date.parse(f.fileDate || ''),
  requires: (f.dependencies || []).filter((d) => d.relation === 3).map((d) => String(d.modId)),
  downloadable: Boolean(f.downloadUrl), // authors can forbid it
  exact: true,
});

const fromHangar = (v) => ({
  id: v.name,
  name: v.name,
  type: v.versionType || 'release',
  at: Date.parse(v.datePublished || ''),
  requires: [], // Hangar's list says nothing a panel could act on
  downloadable: Boolean(v.downloadUrl && !v.external),
  exact: (v.gameVersions || []).length > 0, // the others were ruled out already
});

const fromGithub = (rel) => ({
  id: rel.tag,
  name: rel.tag,
  type: rel.prerelease ? 'beta' : 'release',
  at: Date.parse(rel.publishedAt || ''),
  requires: [],
  downloadable: true,
  exact: false, // GitHub doesn't know about Minecraft versions
  url: rel.htmlUrl,
});

const fromSpiget = (v) => ({
  id: String(v.versionId),
  name: v.name,
  type: 'release',
  at: Date.parse(v.datePublished || ''),
  requires: [],
  downloadable: true,
  exact: false,
});

/**
 * The builds that fit this server, and the installed one (null when the registry no
 * longer has it). Null for a file from somewhere without a list of builds.
 * @param {{ kind: string, version: string | null }} row  the server_content row
 * @param {{ platform: string, project_id: string, file_id: string | null, created_at: string }} lib
 * @param {{ mcVersion?: string, loader: string | null, type: string }} server
 * @returns {Promise<{ builds: Build[], installed: Build | null } | null>}
 */
async function buildsFor(row, lib, { mcVersion, loader, type }) {
  const listedFor = (versions) => !mcVersion || !versions || versions.includes(mcVersion);
  const only = row.kind === 'mod' ? loader || undefined : undefined;
  if (lib.platform === 'modrinth') {
    const all = await modrinth.getVersions(lib.project_id, { loader: only, mcVersion });
    const installed =
      (lib.file_id &&
        (all.find((v) => v.id === lib.file_id) || (await unlessGone(modrinth.getVersion(lib.file_id))))) ||
      all.find((v) => v.version_number === row.version);
    let fits = modsService.buildsForKind(
      all.filter((v) => listedFor(v.game_versions)),
      row.kind,
      type,
      installed
    );
    // A build of a datapack that only ships as a mod jar can't be installed as one.
    if (modsService.isZipOnlyKind(row.kind)) fits = fits.filter((v) => modsService.pickDownloadFile(v, row.kind));
    return { builds: fits.map(fromModrinth), installed: installed ? fromModrinth(installed) : null };
  }
  if (lib.platform === 'curseforge') {
    const all = await curseforge.getFiles(Number(lib.project_id), { mcVersion, loader: only });
    const installed =
      (lib.file_id &&
        (all.find((f) => String(f.fileId) === String(lib.file_id)) ||
          (await unlessGone(curseforge.getFile(Number(lib.project_id), Number(lib.file_id)))))) ||
      all.find((f) => f.name === row.version);
    return {
      builds: all.filter((f) => listedFor(f.gameVersions)).map(fromCurseforge),
      installed: installed ? fromCurseforge(installed) : null,
    };
  }
  let all;
  if (lib.platform === 'hangar') {
    // Asked without the Minecraft version, so that the installed build is in the list.
    const hangar = require('../services/hangarApi');
    const versions = await hangar.getVersions(lib.project_id, {});
    const installed = versions.find((v) => v.name === row.version);
    const fits = versions.filter(
      (v) => !mcVersion || !(v.gameVersions || []).length || hangar.compatibleWith(v.gameVersions, mcVersion)
    );
    return { builds: fits.map(fromHangar), installed: installed ? fromHangar(installed) : null };
  }
  if (lib.platform === 'spiget') {
    all = (await require('../services/spigetApi').getVersions(lib.project_id)).map(fromSpiget);
  } else if (lib.platform === 'github') {
    const releases = await require('../services/githubApi').getReleases(lib.project_id);
    all = releases.filter((r) => r.assets.length).map(fromGithub);
  } else return null;
  return { builds: all, installed: all.find((b) => b.name === row.version) || null };
}

/**
 * The best of these builds that is an update of the installed one, or null.
 * @param {Build[]} builds
 * @param {Build | null} installed
 * @param {string | null} current      the installed build's name
 * @param {string} downloadedAt        when the panel got the installed file
 */
function newestOf(builds, installed, current, downloadedAt) {
  // A build the site no longer has was most likely a release, if there are any.
  const bar = installed ? stability(installed.type) : builds.some((b) => stability(b.type) === 0) ? 0 : 2;
  const since = newerThan(installed && installed.at, downloadedAt);
  return (
    builds
      .filter((b) => stability(b.type) <= bar && b.name !== current && b.at > since)
      .sort((a, b) => b.at - a.at)[0] || null
  );
}

/**
 * The update a person is offered for one installed mod.
 * @returns {Promise<Build | null | undefined>} undefined: its source has no list of builds
 */
async function offerFor(row, lib, server) {
  const found = await buildsFor(row, lib, server);
  return found ? newestOf(found.builds, found.installed, row.version, lib.created_at) : undefined;
}

/**
 * What an automatic update may do with one installed mod.
 * @param {object} row   its server_content row
 * @param {object} lib   its library_files row
 * @param {{ mcVersion: string, loader: string | null, type: string }} server
 * @param {(platform: string, projectIds: string[]) => Promise<string[]>} missingOf  names of the projects that aren't installed
 * @returns {Promise<{ state: 'none' } | { state: 'ready', id: string, name: string }
 *   | { state: 'needs-mod' | 'by-hand' | 'unknown-minecraft' | 'installed-gone', name: string, detail?: string }>}
 */
async function targetFor(row, lib, server, missingOf) {
  const found = await buildsFor(row, lib, server);
  if (!found) return { state: 'none' };
  const { builds, installed } = found;
  const offer = newestOf(builds, installed, row.version, lib.created_at);
  if (!offer) return { state: 'none' };
  const target = newestOf(
    builds.filter((b) => b.exact),
    installed,
    row.version,
    lib.created_at
  );
  if (!target) return { state: 'unknown-minecraft', name: offer.name };
  // Without the installed build there is no telling what the new one asks for on top.
  if (!installed || !Number.isFinite(installed.at)) return { state: 'installed-gone', name: target.name };
  if (!target.downloadable) return { state: 'by-hand', name: target.name };

  // What the installed build already required is there, or the server would not run.
  const added = target.requires.filter((id) => !installed.requires.includes(id));
  if (added.length) {
    const missing = await missingOf(lib.platform, added);
    if (missing.length) return { state: 'needs-mod', name: target.name, detail: missing.join(', ') };
  }
  return { state: 'ready', id: target.id, name: target.name };
}

/** Answers "which of these projects are not on the server", reading what is there once, when first asked. */
function missingFinder(serverId) {
  const collections = require('../services/modCollections');
  let have = null;
  return async (platform, projectIds) => {
    if (!have) {
      const { installed } = await collections.serverTarget(serverId);
      const db = require('../db');
      const curse = db
        .all(
          `SELECT lf.project_id AS id FROM server_content sc JOIN library_files lf ON lf.id = sc.library_id
            WHERE sc.server_id = ? AND lf.platform = 'curseforge' AND lf.project_id IS NOT NULL`,
          serverId
        )
        .map((r) => String(r.id));
      const inPack = [...modsService.packManifestIndex(serverId).values()].map((m) => m.projectId).filter(Boolean);
      have = { modrinth: installed.ids, curseforge: new Set([...curse, ...inPack]), names: installed.names };
    }
    const missing = projectIds.filter((id) => !have[platform]?.has(id));
    const names = await Promise.all(
      missing.map((id) =>
        platform === 'curseforge'
          ? curseforge.getMod(Number(id)).then((m) => m.name)
          : modrinth.getProject(id).then((p) => p.title)
      )
    );
    // The same mod can be here from the other site, or from a pack without ids.
    return names.filter((name) => !have.names.has(collections.plainName(name)));
  };
}

module.exports = { offerFor, targetFor, missingFinder };
