// @ts-nocheck - dynamic Docker/NBT/HTTP-JSON interop; not yet under checkJs (incremental typing).
'use strict';

// Per-server content management (mods/plugins/datapacks/resourcepacks).
// Two classes of content, handled differently on purpose (see discovery):
//   pack    - installed by the itzg pack installer; deleting the jar triggers
//             re-install, so disable goes through CF_EXCLUDE_MODS /
//             MODRINTH_EXCLUDE_FILES (+ *_FORCE_SYNCHRONIZE) and a recreate.
//   overlay - panel-managed via the shared library; survives pack updates;
//             toggled instantly by renaming to .jar.disabled.

const httpError = require('../utils/httpError');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { nanoid } = require('nanoid');
const db = require('../db');
const { dataPath } = require('../storage/pathGuard');
const { recordEvent } = require('../events');
const library = require('./library');
const modrinth = require('./modrinthApi');
const { effectiveMc } = require('./installedVersion');
const curseforge = require('./curseforgeApi');
const serversService = require('./servers');
const indexer = require('../storage/indexer');
const logger = require('../logger')(path.basename(__filename));
const { serializeError } = require('../utils/logSanitize');

const onRescanFailed = (err) =>
  logger.debug('A background library rescan failed to start.', { err: serializeError(err, { includeStack: false }) });

const PLUGIN_TYPES = new Set(['PAPER', 'PURPUR', 'PUFFERFISH', 'LEAF', 'FOLIA', 'SPIGOT', 'BUKKIT', 'CANYON']);

// --- Orphan adoption (listContent) -------------------------------------------
// Files on disk with no server_content row get matched back to a library_files
// row so they show their real name/version/icon instead of a bare placeholder.
// Caches keep the cost near zero on repeat renders.
const adoptHashCache = new Map(); // abs path -> { stamp: `${mtimeMs}:${size}`, hex: sha256 | null }
const metaRepairInFlight = new Set(); // library ids currently being refreshed

function stripContentExt(name) {
  return name.replace(/\.(jar|zip)$/i, '');
}

/** A library name that is really just the file name carries no display value. */
function nameIsFilenameLike(name, filename) {
  if (!name) return true;
  const n = name.trim().toLowerCase();
  return n === filename.toLowerCase() || n === stripContentExt(filename).toLowerCase();
}

const ADOPT_HASH_CACHE_MAX = 2000;

async function sha256File(abs, stat) {
  // Keyed by path so a changed file overwrites its entry instead of adding one;
  // bounded so a long-lived panel with churning content dirs cannot grow it forever.
  const stamp = `${stat ? stat.mtimeMs : 0}:${stat ? stat.size : 0}`;
  const cached = adoptHashCache.get(abs);
  if (cached && cached.stamp === stamp) return cached.hex;
  let hex;
  try {
    const hash = crypto.createHash('sha256');
    await require('node:stream/promises').pipeline(fs.createReadStream(abs), hash);
    hex = hash.digest('hex');
  } catch {
    hex = null;
  }
  if (adoptHashCache.size >= ADOPT_HASH_CACHE_MAX) {
    adoptHashCache.delete(adoptHashCache.keys().next().value); // oldest insertion
  }
  adoptHashCache.set(abs, { stamp, hex });
  return hex;
}

/** Write the overlay server_content row a confidently-adopted orphan should have
 *  had, so toggle/delete/update-check start keying off it and later renders skip
 *  the on-disk match. Best-effort - a listing never fails because this did. */
function healOverlayRow(serverId, lib, filename, kind) {
  try {
    db.run(
      `INSERT INTO server_content (id, server_id, library_id, kind, managed_by, name, filename, version, icon_url)
       VALUES (?, ?, ?, ?, 'overlay', ?, ?, ?, ?)
       ON CONFLICT(server_id, filename) DO NOTHING`,
      `sc_${nanoid(8)}`,
      serverId,
      lib.id,
      kind,
      lib.name || prettifyJarName(filename),
      filename,
      lib.version || null,
      lib.icon_url || null
    );
  } catch (err) {
    logger.debug('Could not heal an orphaned overlay row.', {
      serverId,
      filename,
      err: String(err && err.message),
    });
  }
}

// Content filenames must be bare names inside the server's content dir. dataPath()
// only guarantees containment within DATA_DIR, so a `file` like "../../../panel.db"
// would still resolve (escaping the server dir to a panel-internal file). Reject any
// separator, NUL, or dot-segment before it reaches a path join.
function assertBareContentName(file) {
  const name = String(file || '');
  if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name)) {
    throw httpError(400, 'Invalid content filename.');
  }
  return name;
}

function contentDir(server, kind) {
  if (kind === 'datapack') return 'world/datapacks';
  if (kind === 'resourcepack') return 'resourcepacks';
  return PLUGIN_TYPES.has(server.type) ? 'plugins' : 'mods';
}

// server_content rows carry `kind`, so toggling/removing normally knows exactly
// which directory a file lives in. But files with no row (dropped in manually,
// or pack-installed content on a non-pack server) have no kind to go on - guessing
// 'mod' silently missed datapacks/resourcepacks (looked in mods/plugins, found
// nothing, reported success without touching the file). Probe every content dir
// instead of guessing, so toggle/remove actually reach the file wherever it is.
function locateContentDir(server, row, file) {
  if (row) return contentDir(server, row.kind);
  for (const kind of ['mod', 'datapack', 'resourcepack']) {
    const dirRel = contentDir(server, kind);
    const base = dataPath('servers', server.id, dirRel, file);
    if (fs.existsSync(base) || fs.existsSync(`${base}.disabled`)) return dirRel;
  }
  return contentDir(server, 'mod'); // not found anywhere - fall back to the old default
}

/** The primary content kind a server runs - the single source for plugin-vs-mod. */
function contentKindOf(server) {
  return PLUGIN_TYPES.has(server.type) ? 'plugin' : 'mod';
}

// Modpack servers don't set CF_MOD_LOADER/MODRINTH_LOADER - the pack itself
// decides the loader. mc-image-helper writes a per-loader manifest into the data
// dir (e.g. .neoforge-manifest.json), so detect from that; otherwise mod installs
// have no loader to match and grab an arbitrary (e.g. Fabric) build.
// loaderOf() is called from serverVM() for every server on essentially every
// page render (sidebar + dashboard/servers list) - cache the directory-listing
// result briefly instead of re-running a sync readdirSync per server per
// request. The manifest file this detects only changes across a pack
// recreate/upgrade (an occasional, deliberate action), so a short TTL bounds
// the sync-call frequency with a practically unnoticeable staleness window.
const loaderCache = new Map(); // serverId -> { loader, expiresAt }
const LOADER_CACHE_TTL_MS = 60 * 1000;

function detectPackLoader(serverId) {
  const cached = loaderCache.get(serverId);
  if (cached && cached.expiresAt > Date.now()) return cached.loader;
  let names;
  try {
    names = fs.readdirSync(dataPath('servers', serverId));
  } catch {
    return null;
  }
  let loader = null;
  for (const candidate of ['neoforge', 'forge', 'fabric', 'quilt']) {
    if (names.includes(`.${candidate}-manifest.json`)) {
      loader = candidate;
      break;
    }
  }
  loaderCache.set(serverId, { loader, expiresAt: Date.now() + LOADER_CACHE_TTL_MS });
  return loader;
}

function loaderOf(server) {
  // Cleanroom runs Forge 1.12.2 mods, and no mod site has a tag for it.
  const map = { FABRIC: 'fabric', QUILT: 'quilt', FORGE: 'forge', NEOFORGE: 'neoforge', CLEANROOM: 'forge' };
  if (map[server.type]) return map[server.type];
  if (PLUGIN_TYPES.has(server.type)) return 'paper';
  if (server.type === 'AUTO_CURSEFORGE' || server.type === 'MODRINTH' || server.type === 'FTBA') {
    const envLoader = (server.env.MODRINTH_LOADER || server.env.CF_MOD_LOADER || '').toLowerCase();
    return envLoader || detectPackLoader(server.id) || null;
  }
  return null;
}

/** List installed content: DB overlay rows + on-disk scan for pack/unknown files. */
async function listContent(serverId) {
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  const primaryKind = contentKindOf(server);

  const rows = db.all('SELECT * FROM server_content WHERE server_id = ?', serverId);
  const byFile = new Map(rows.map((r) => [r.filename.replace(/\.disabled$/, ''), r]));
  const seen = new Set();
  const items = [];

  // Batch the per-row lookups that used to run once per item (library file,
  // usage count, update check) - a modpack with a few hundred mods turned
  // into a few hundred extra round trips each for something a single
  // IN (...) query covers.
  const libraryIds = [...new Set(rows.map((r) => r.library_id).filter(Boolean))];
  const libById = new Map();
  const usageCounts = new Map();
  if (libraryIds.length) {
    const idList = JSON.stringify(libraryIds);
    for (const lib of db.all('SELECT * FROM library_files WHERE id IN (SELECT value FROM json_each(?))', idList)) {
      libById.set(lib.id, lib);
    }
    for (const u of db.all(
      `SELECT library_id, COUNT(*) AS n FROM server_content
        WHERE library_id IN (SELECT value FROM json_each(?)) GROUP BY library_id`,
      idList
    )) {
      usageCounts.set(u.library_id, u.n);
    }
  }
  // Revert is only real when the earlier build is still in the library - rows
  // can point at a library entry a cleanup has since removed, and offering a
  // button that can only fail is worse than not offering it.
  const previousIds = [...new Set(rows.map((r) => r.previous_library_id).filter(Boolean))];
  const revertableIds = new Set();
  if (previousIds.length) {
    for (const lib of db.all(
      'SELECT id, rel_path FROM library_files WHERE id IN (SELECT value FROM json_each(?))',
      JSON.stringify(previousIds)
    )) {
      if (fs.existsSync(dataPath(lib.rel_path))) revertableIds.add(lib.id);
    }
  }
  const rowIds = rows.map((r) => r.id);
  const updateChecks = new Map();
  if (rowIds.length) {
    for (const c of db.all(
      "SELECT * FROM update_checks WHERE subject_type = 'content' AND subject_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(rowIds)
    )) {
      updateChecks.set(c.subject_id, c);
    }
  }
  // latest_name is only set when the checker saw a genuinely newer build;
  // compare name-to-name (latest_version holds the platform id, not a name).
  // A row whose ignored_update_version matches the pending build is treated as
  // up to date here (no badge, no bulk apply) but still reported via
  // updateIgnoredFor so the UI can show it and offer "un-ignore".
  const pendingUpdateFor = (row) => {
    if (!row) return null;
    const check = updateChecks.get(row.id);
    return check && check.latest_name && check.latest_name !== row.version ? check.latest_name : null;
  };
  const updateAvailableFor = (row) => {
    const pending = pendingUpdateFor(row);
    return pending && pending !== row.ignored_update_version ? pending : null;
  };
  const updateIgnoredFor = (row) => {
    const pending = pendingUpdateFor(row);
    return pending && pending === row.ignored_update_version ? pending : null;
  };

  // Orphan adoption index. On a pack server a row-less file *is* pack-managed, so
  // only non-pack servers adopt. Built lazily and once - a listing with no
  // orphans never touches library_files here.
  const canAdopt = !isPackServer(server) && !server.pack;
  let adoptIndex = null;
  const buildAdoptIndex = () => {
    if (adoptIndex) return adoptIndex;
    // Name indexes keep EVERY row for a name - the library dedups by hash, so
    // two different projects uploaded under the same generic file name
    // ("mod.jar") legitimately coexist - and matching filters them by a
    // category compatible with the directory the file sits in (see
    // adoptableCategories), so a world/datapacks/foo.zip never adopts a
    // resource-pack row just because the names collide.
    const byExactName = new Map(); // filename -> row[]
    const byLowerName = new Map(); // filename.toLowerCase() -> row[]
    const bySha = new Map(); // sha256 -> row (the library dedups on it)
    const byStem = new Map(); // stem -> row[]
    const push = (map, key, row) => {
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(row);
    };
    for (const r of db.all(
      `SELECT id, name, filename, version, icon_url, icon_rel_path, platform, project_id, file_id,
              mc_versions_json, loaders_json, sha256, category, meta_checked_at
       FROM library_files WHERE category IN ('mod','plugin','datapack','resourcepack')`
    )) {
      push(byExactName, r.filename, r);
      push(byLowerName, r.filename.toLowerCase(), r);
      if (r.sha256 && !bySha.has(r.sha256)) bySha.set(r.sha256, r);
      push(byStem, stripContentExt(r.filename).toLowerCase(), r);
    }
    adoptIndex = { byExactName, byLowerName, bySha, byStem };
    return adoptIndex;
  };

  // Library categories a file in the `kind` directory may adopt. Registries
  // type some datapacks / resource packs as "mod" (Modrinth's project type),
  // so those rows are fair game for the pack dirs; a mod or plugin jar only
  // ever matches its own category.
  const adoptableCategories = (kind) =>
    kind === 'datapack' || kind === 'resourcepack' ? new Set([kind, 'mod']) : new Set([kind]);

  // Match a row-less on-disk file to a library row. `confident` gates DB healing
  // (writing the missing server_content row, which later drives update checks
  // and "update" replacements of the file) - so only a content-hash match, or an
  // exact file name that is UNIQUE within the category, is certain enough. A
  // name shared by several library rows, a case-only match, or a stem-only
  // match drives display but nothing more.
  const matchOrphanLib = async (baseName, kind, absPath, stat) => {
    if (!canAdopt) return { lib: null, confident: false };
    const { byExactName, byLowerName, bySha, byStem } = buildAdoptIndex();
    const ok = adoptableCategories(kind);
    const fit = (rows) => (rows || []).filter((r) => ok.has(r.category));
    const exact = fit(byExactName.get(baseName));
    const sha = await sha256File(absPath, stat);
    const shaHit = sha && bySha.get(sha);
    // A content-hash match is certain whatever the file is called.
    if (shaHit && ok.has(shaHit.category)) return { lib: shaHit, confident: true };
    // An exact file name is certain only when ONE compatible row carries it
    // (the bytes may differ: a manual replacement by another build of what is
    // presumably the same project). Several rows with the same name is a
    // coin toss, so it only drives display.
    if (exact.length === 1) return { lib: exact[0], confident: true };
    if (exact.length > 1) return { lib: exact[0], confident: false };
    const lower = fit(byLowerName.get(baseName.toLowerCase()));
    if (lower.length) return { lib: lower[0], confident: false };
    const stemHits = fit(byStem.get(stripContentExt(baseName).toLowerCase()));
    if (stemHits.length === 1) return { lib: stemHits[0], confident: false };
    return { lib: null, confident: false };
  };

  // Datapacks and resource packs work on every server type (vanilla included),
  // unlike mods/plugins which are loader/platform-specific - always scan all
  // three dirs, not just the one matching this server's type.
  for (const kind of [primaryKind, 'datapack', 'resourcepack']) {
    const dirAbs = dataPath('servers', serverId, contentDir(server, kind));
    let entries;
    try {
      entries = await fsp.readdir(dirAbs, { withFileTypes: true });
    } catch {
      continue; // dir doesn't exist yet
    }

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const isDisabled = entry.name.endsWith('.disabled');
      const baseName = entry.name.replace(/\.disabled$/, '');
      if (!baseName.endsWith('.jar') && !baseName.endsWith('.zip')) continue;
      seen.add(baseName);
      const row = byFile.get(baseName);
      const absPath = path.join(dirAbs, entry.name);
      const stat = await fsp.stat(absPath).catch(() => null);

      // A file with no server_content row is an orphaned custom install - the row
      // was dropped (e.g. migration 016) or never written while the file stayed
      // on disk. Match it back to a library_files row so it shows its real
      // name/version/icon instead of a bare placeholder, and heal the missing
      // row when the match is certain.
      let adoptedLib = null;
      if (!row) {
        const m = await matchOrphanLib(baseName, kind, absPath, stat);
        adoptedLib = m.lib;
        if (adoptedLib && m.confident) healOverlayRow(serverId, adoptedLib, baseName, kind);
      }

      const lib = (row && row.library_id ? libById.get(row.library_id) : null) || adoptedLib;

      // If the backing library row knows its platform project but is missing a
      // usable icon or its display name/version, refresh it in the background so
      // the next render is complete. Deduped per library id, never awaited.
      if (lib && lib.platform && lib.project_id && !metaRepairInFlight.has(lib.id)) {
        const iconMissing = !lib.icon_rel_path && !lib.icon_url;
        const metaMissing = !lib.version || nameIsFilenameLike(lib.name, lib.filename || baseName);
        // A row the registry could not complete (project gone, no icon
        // published) is not re-fetched on every render: meta_checked_at is
        // stamped after each attempt and the nightly backfill retries later.
        if ((iconMissing || metaMissing) && !library.metaCheckedRecently(lib)) {
          metaRepairInFlight.add(lib.id);
          library
            .ensureContentMeta(lib)
            .catch(() => {})
            .finally(() => metaRepairInFlight.delete(lib.id));
        }
      }

      const adoptedName = adoptedLib && !nameIsFilenameLike(adoptedLib.name, baseName) ? adoptedLib.name : null;

      items.push({
        id: row ? row.id : null,
        name: row ? row.name : adoptedName || prettifyJarName(baseName),
        file: baseName,
        kind: row ? row.kind : kind,
        source: row
          ? row.managed_by
          : adoptedLib
            ? 'overlay'
            : server.pack || isPackServer(server)
              ? 'pack'
              : 'unknown',
        version: row ? row.version : (adoptedLib && adoptedLib.version) || null,
        size: stat ? stat.size : 0,
        enabled: !isDisabled,
        sharedWith: lib ? usageCounts.get(lib.id) || 0 : null,
        iconUrl:
          lib && lib.icon_rel_path ? `/${lib.icon_rel_path}` : (lib && lib.icon_url) || (row && row.icon_url) || null,
        updateAvailable: updateAvailableFor(row),
        updateIgnored: updateIgnoredFor(row),
        // Automatic updates leave a pinned mod alone. A note says why a newer
        // build was not installed by itself (updates/contentUpgrade.js).
        updatePinned: Boolean(row && row.update_pinned),
        autoNote:
          row && row.auto_state && row.auto_version !== row.version && updateAvailableFor(row)
            ? { state: row.auto_state, version: row.auto_version, detail: row.auto_detail }
            : null,
        // The build this mod was updated FROM, when the panel did the update -
        // what a one-click revert would put back, and only while that build is
        // still on disk.
        revertTo:
          row && row.previous_library_id && revertableIds.has(row.previous_library_id) ? row.previous_version : null,
        // Provenance, when known - lets search UIs badge already-installed hits.
        platform: (lib && lib.platform) || null,
        projectId: (lib && lib.project_id) || null,
      });
    }
  }
  // Overlay rows whose files vanished (user deleted manually) - surface them.
  for (const row of rows) {
    const base = row.filename.replace(/\.disabled$/, '');
    if (!seen.has(base)) {
      items.push({
        id: row.id,
        name: row.name,
        file: base,
        kind: row.kind,
        source: row.managed_by,
        version: row.version,
        size: 0,
        enabled: false,
        missing: true,
        sharedWith: null,
        iconUrl: row.icon_url,
      });
    }
  }

  // Which pack mods can be left out, and which are being left out but still on
  // disk until the server starts the next time.
  const variable = excludeVariable(server);
  const tokens = new Set(excludedTokens(server));
  const index = tokens.size ? packManifestIndex(serverId) : new Map();
  for (const item of items) {
    if (item.source !== 'pack') continue;
    item.fixed = !variable;
    if (tokens.has(excludeTokenFor(item.file, byFile.get(item.file), index))) item.leavingOut = true;
  }
  return items.sort((a, b) => a.name.localeCompare(b.name));
}

/** The setting that keeps single mods of this server's pack out, or null when its installer has none. */
function excludeVariable(server) {
  if (server.type === 'AUTO_CURSEFORGE') return 'CF_EXCLUDE_MODS';
  if (server.type === 'MODRINTH') return 'MODRINTH_EXCLUDE_FILES';
  return null;
}

/** What is being kept out of this server's pack, as the installer reads it. */
function excludedTokens(server) {
  const variable = excludeVariable(server);
  if (!variable) return [];
  return String((server.env || {})[variable] || '')
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * How a pack mod is named in that setting. The real CurseForge slug or id from the
 * pack's manifest comes first: one made from the name misses renamed and unofficial
 * mods (shown as "cc tweaked", known as "unofficial-cc-tweaked-…").
 */
function excludeTokenFor(file, row, index) {
  const known = index.get(file.replace(/\.disabled$/, ''));
  if (known && (known.slug || known.projectId)) return known.slug || known.projectId;
  if (row && row.icon_url && row.name) return row.name.toLowerCase().replace(/\s+/g, '-');
  return file.replace(/(-[\d.]+.*)?\.jar$/, '');
}

/** Mods kept out of the pack that have no file any more, so no row to switch them back on from. */
function leftOutOfPack(serverId) {
  const server = serversService.getServer(serverId);
  const tokens = server ? excludedTokens(server) : [];
  if (!tokens.length) return [];
  let files = [];
  try {
    files = fs.readdirSync(dataPath('servers', serverId, contentDir(server, contentKindOf(server))));
  } catch {
    /* nothing installed yet */
  }
  const index = packManifestIndex(serverId);
  const rows = new Map(
    db.all('SELECT * FROM server_content WHERE server_id = ?', serverId).map((row) => [row.filename, row])
  );
  const present = new Set(files.map((f) => excludeTokenFor(f, rows.get(f), index)));
  return tokens.filter((t) => !present.has(t));
}

/** Put a mod that was kept out of the pack back in. It returns when the server starts the next time. */
function includePackMod(serverId, token, { actor = 'system' } = {}) {
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  const tokens = excludedTokens(server);
  if (!tokens.includes(token)) throw httpError(404, 'That mod is not being left out of the pack.');
  setExcludedTokens(
    server,
    tokens.filter((t) => t !== token),
    { actor }
  );
  recordEvent({
    serverId,
    actor,
    type: 'mod-enabled',
    summary: `${token} is part of the pack again. Applies on the next restart.`,
  });
  return { included: token };
}

function setExcludedTokens(server, tokens, { actor }) {
  const env = { ...server.env, [excludeVariable(server)]: [...new Set(tokens)].join('\n') };
  env[server.type === 'AUTO_CURSEFORGE' ? 'CF_FORCE_SYNCHRONIZE' : 'MODRINTH_FORCE_SYNCHRONIZE'] = 'true';
  serversService.updateServer(server.id, { env }, { actor });
}

function isPackServer(server) {
  return ['AUTO_CURSEFORGE', 'MODRINTH', 'FTBA', 'CURSEFORGE', 'GTNH'].includes(server.type);
}

/**
 * Classify an install reference. Pure routing decision, no network.
 * Returns { kind: 'modrinth' | 'curseforge' | 'hangar' | 'spiget' | 'github'
 *           | 'direct' | 'invalid', ref }.
 *  - modrinth:  modrinth.com page URLs and bare project slugs
 *  - curseforge: curseforge.com page URLs
 *  - hangar:    hangar.papermc.io project/version page URLs
 *  - spiget:    spigotmc.org resource page URLs
 *  - github:    github.com repo/release URLs and bare "owner/repo" refs
 *  - direct:    any other URL, INCLUDING cdn.modrinth.com file links -
 *               those are downloads, not project pages
 */
function classifyModSource(input) {
  const ref = String(input || '').trim();
  if (/^https?:\/\//i.test(ref)) {
    let url;
    try {
      url = new URL(ref);
    } catch {
      return { kind: 'invalid', ref };
    }
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'modrinth.com') return { kind: 'modrinth', ref };
    if (host === 'curseforge.com') return { kind: 'curseforge', ref };
    if (host === 'hangar.papermc.io') return { kind: 'hangar', ref };
    if (host === 'spigotmc.org') return { kind: 'spiget', ref };
    if (host === 'github.com' && require('./githubApi').parseRepoRef(ref)) return { kind: 'github', ref };
    return { kind: 'direct', ref };
  }
  // A slash can never appear in a Modrinth slug, so "owner/repo" is
  // unambiguously a GitHub ref.
  if (/^[\w.-]+\/[\w.-]+$/.test(ref) && !ref.includes('..')) return { kind: 'github', ref };
  // Modrinth slug charset (their documented rule): [\w!@$()`.+,"\-'] ×3–64.
  // \w keeps underscores valid - sodium_extra style slugs used to 500.
  if (/^[\w!@$()`.+,"\-']{3,64}$/.test(ref)) return { kind: 'modrinth', ref };
  return { kind: 'invalid', ref };
}

/** Datapacks and resource packs are only ever .zip archives. */
function isZipOnlyKind(kind) {
  return kind === 'datapack' || kind === 'resourcepack';
}

// Pick the file to download from a resolved registry version. For a mod/plugin
// that's just the registry's "primary" file. For a datapack/resource pack it
// MUST be the .zip: several Modrinth projects also publish a Fabric/Quilt
// "mod-wrapped" build as its own version whose only file is a .jar (version
// number like "1.5.2+mod"). A .jar dropped into world/datapacks/ or
// resourcepacks/ is silently ignored by the game and then lingers forever as a
// phantom "Missing" overlay row next to the real .zip. Returns null when a
// zip-only kind has no .zip to offer, so the caller can fail with a clear message.
function pickDownloadFile(version, kind) {
  const files = Array.isArray(version.files) ? version.files : [];
  if (isZipOnlyKind(kind)) {
    const zip = files.find((f) => /\.zip(\?|#|$)/i.test(f.filename || f.url || ''));
    if (zip) return zip;
    // Empty/stubbed file lists (odd API states, tests) carry no signal either
    // way - defer to the registry's own primary pick rather than hard-failing.
    return files.length ? null : modrinth.primaryFile(version);
  }
  return modrinth.primaryFile(version);
}

// What each server software runs, by the tags of the registries. Folia only loads
// plugins made for it, and a build made for Folia alone doesn't run on the others.
const PLUGIN_TAGS = {
  FOLIA: ['folia'],
  PURPUR: ['purpur', 'paper', 'spigot', 'bukkit'],
  SPIGOT: ['spigot', 'bukkit'],
  BUKKIT: ['bukkit'],
};
const tagsOf = (v) => (v.loaders || []).map((l) => String(l).toLowerCase());

/**
 * The builds of a Modrinth version list that really are this kind of content.
 * plugin: an unfiltered plugin query returns every build of a hybrid project
 *   (WorldEdit-style plugin+mod releases), and newest-first could hand a Paper
 *   server a Fabric jar. Builds tagged for other loaders only are dropped; untagged
 *   builds stay, because many pure plugins carry no loader tag at all.
 *   With the server's type, only builds for that software count.
 * datapack/resourcepack: some projects publish a "+mod" version (jar-only, often
 *   newest) alongside the real one, so only versions that ship a .zip count. When
 *   the API returned no file lists at all (stubs/edge states), the list is left be.
 */
function buildsForKind(versions, kind, type, installed) {
  if (kind === 'plugin') {
    const { PLUGIN_LOADERS } = require('./modIdentify');
    const runs = PLUGIN_TAGS[type] || ['paper', 'spigot', 'bukkit'];
    const had = installed ? tagsOf(installed) : [];
    // An installed build that isn't tagged for this software runs all the same: its
    // author tags differently, so its own tags count as well.
    const wanted = new Set(had.length && !had.some((l) => runs.includes(l)) ? [...runs, ...had] : runs);
    return versions.filter(
      (v) => !tagsOf(v).length || tagsOf(v).some((l) => PLUGIN_LOADERS.has(l) && (!type || wanted.has(l)))
    );
  }
  if (isZipOnlyKind(kind)) {
    const withZip = versions.filter((v) =>
      (v.files || []).some((f) => /\.zip(\?|#|$)/i.test(f.filename || f.url || ''))
    );
    if (withZip.length) return withZip;
  }
  return versions;
}

/**
 * Install content from any source reference: direct URL, Modrinth URL/slug,
 * or CurseForge URL. Downloads into the library, links into the server dir,
 * and records an overlay row. onProgress passes through to the download.
 */
async function installFromUrl(serverId, input, { actor = 'system', kind, onProgress, ignoreVersion = false } = {}) {
  const found = await resolveDownload(serverId, input, { kind, ignoreVersion });
  return installResolved(serverId, found, { actor, onProgress, ignoreVersion });
}

/**
 * Turn a source reference into the one file to download for this server and
 * what is known about it, without downloading or changing anything.
 * @returns {Promise<{downloadUrl: string, meta: object, kind: string}>}
 */
async function resolveDownload(serverId, input, { kind, ignoreVersion = false } = {}) {
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  let targetKind = kind || contentKindOf(server);
  // ignoreVersion: the user explicitly asked to install a build that isn't
  // listed as compatible with this server - accepting the risk waives BOTH
  // the exact MC version match (e.g. the newest Fabric build only lists
  // 1.21.1 and the server runs 1.21.2) and the loader/platform match, since
  // either can be the thing a build simply isn't tagged for.
  // On LATEST the installed version counts: the newest build may be for a newer one.
  const mcVersion = ignoreVersion ? undefined : effectiveMc(server) || undefined;
  // loader is the server's actual loader (used by the override note below to
  // report "not built for <loader>"). effectiveLoader is the one used to filter
  // builds: only a meaningful version filter for mods, since Modrinth tags
  // plugin builds paper/spigot/bukkit (a strict facet would hide spigot-only
  // plugins) and datapack/resourcepack builds by content type, so filtering
  // those by the server's loader over-filters to zero. The override waives it.
  const loader = loaderOf(server);
  const effectiveLoader = ignoreVersion || targetKind !== 'mod' ? undefined : loader;

  const source = classifyModSource(input);
  if (source.kind === 'invalid') {
    throw httpError(
      400,
      'Enter a Modrinth/CurseForge/Hangar/SpigotMC/GitHub URL, a direct download URL, a Modrinth slug, or a GitHub owner/repo.'
    );
  }

  let downloadUrl = source.ref;
  const meta = { category: targetKind, platform: 'url' };

  if (source.kind === 'modrinth') {
    const resolved = await modrinth.resolveUrl(source.ref);
    // Datapacks/resourcepacks aren't loader-specific, and search already sends
    // kind explicitly - this only fires for "Add by URL"/slug installs where
    // the caller couldn't have known the project type in advance.
    if (!kind) {
      if (resolved.projectType === 'datapack' || resolved.projectType === 'resourcepack') {
        targetKind = resolved.projectType;
      } else if (resolved.urlKind === 'datapack' || resolved.urlKind === 'resourcepack') {
        // Modrinth types some datapack projects as `mod` (they also ship a
        // Fabric wrapper); the /datapack//resourcepack/ segment in the pasted
        // URL is authoritative when project_type hides it. This must land before
        // the plugin-loader filter below, which would otherwise drop every
        // datapack-tagged build and 404 on a plugin-type server.
        targetKind = resolved.urlKind;
      }
    }
    const versionLoader = targetKind === 'datapack' || targetKind === 'resourcepack' ? undefined : effectiveLoader;
    let versions = resolved.versionId
      ? [await modrinth.getVersion(resolved.versionId)]
      : await modrinth.getVersions(resolved.projectId, { loader: versionLoader, mcVersion });
    if (!resolved.versionId) {
      const fits = buildsForKind(versions, targetKind, server.type);
      // "Install anyway" also takes a plugin for other server software, if there is no other.
      versions = ignoreVersion && !fits.length ? buildsForKind(versions, targetKind) : fits;
    }
    // ignoreVersion widens the query to every loader; that must not hand a
    // Fabric server the newest NeoForge jar when a Fabric build exists at all.
    // Stable-sort so builds for the server's loader family come first, newest
    // first within each group.
    if (ignoreVersion && targetKind === 'mod' && loader && !resolved.versionId) {
      const wanted = new Set(
        require('../utils/loaderCompat')
          .compatibleLoaders(loader)
          .map((l) => String(l).toLowerCase())
      );
      const fits = (v) => (v.loaders || []).some((l) => wanted.has(String(l).toLowerCase()));
      versions = [...versions.filter(fits), ...versions.filter((v) => !fits(v))];
    }
    if (!versions.length)
      throw httpError(
        404,
        targetKind === 'plugin'
          ? `No ${resolved.title} plugin build matches this server${mcVersion ? ` (Minecraft ${mcVersion})` : ''}.`
          : isZipOnlyKind(targetKind)
            ? `No ${resolved.title} ${targetKind === 'datapack' ? 'datapack' : 'resource pack'} build matches Minecraft ${mcVersion || 'this version'}.`
            : `No ${resolved.title} build matches ${versionLoader || 'this loader'}${mcVersion ? ` on Minecraft ${mcVersion}` : ''}.`
      );
    const version = versions[0];
    // Modrinth types some datapack projects as `mod` (they also ship a Fabric
    // wrapper). When "Add by URL" left the kind unset and the build we picked is
    // a .zip tagged `datapack`, treat it as a datapack so it lands in
    // world/datapacks/ and is stored with category 'datapack' - otherwise it
    // installs as a mod and later renders as an unlabelled "file" row.
    if (
      !kind &&
      targetKind === 'mod' &&
      (version.loaders || []).map((l) => String(l).toLowerCase()).includes('datapack')
    ) {
      const zip = (version.files || []).find((f) => /\.zip(\?|#|$)/i.test(f.filename || f.url || ''));
      if (zip) targetKind = 'datapack';
    }
    const file = pickDownloadFile(version, targetKind);
    if (!file)
      throw httpError(
        409,
        `That ${resolved.title} version has no ${targetKind === 'resourcepack' ? 'resource pack' : 'datapack'} (.zip) file. It's only published as a mod jar. Install the datapack version, or add it as a mod instead.`
      );
    downloadUrl = file.url;
    Object.assign(meta, {
      platform: 'modrinth',
      projectId: resolved.projectId,
      fileId: version.id,
      name: resolved.title,
      filename: file.filename,
      version: version.version_number,
      iconUrl: resolved.iconUrl,
      mcVersions: version.game_versions,
      loaders: version.loaders,
      expectedHashes: file.hashes || {},
    });
  } else if (source.kind === 'curseforge') {
    const resolved = await curseforge.resolveUrl(source.ref);
    let file;
    if (resolved.fileId) {
      file = await curseforge.getFile(resolved.modId, resolved.fileId);
    } else {
      let files = await curseforge.getFiles(resolved.modId, { mcVersion, loader: effectiveLoader });
      // Same loader preference as the Modrinth path when the filter was waived.
      if (ignoreVersion && targetKind === 'mod' && loader) {
        const want = String(loader).toLowerCase();
        const fits = (f) => (f.gameVersions || []).some((g) => String(g).toLowerCase() === want);
        files = [...files.filter(fits), ...files.filter((f) => !fits(f))];
      }
      file = files[0];
    }
    if (!file)
      throw httpError(
        404,
        `No ${resolved.name} file matches ${effectiveLoader || 'this loader'}${mcVersion ? ` on Minecraft ${mcVersion}` : ''}.`
      );
    if (!file.downloadUrl)
      throw httpError(
        409,
        `${resolved.name} does not allow automated downloads. Download it in a browser and upload the jar instead.`
      );
    downloadUrl = file.downloadUrl;
    Object.assign(meta, {
      platform: 'curseforge',
      projectId: String(resolved.modId),
      fileId: String(file.fileId),
      name: resolved.name,
      filename: file.fileName,
      version: file.name,
      iconUrl: resolved.iconUrl,
      mcVersions: file.gameVersions,
      expectedHashes: require('../utils/contentHashes').fromCurseforge(file.hashes),
    });
  } else if (source.kind === 'hangar') {
    const hangar = require('./hangarApi');
    const resolved = await hangar.resolveUrl(source.ref);
    const versions = await hangar.getVersions(resolved.slug, { mcVersion });
    let version = resolved.versionName
      ? versions.find((v) => v.name === resolved.versionName) ||
        (await hangar.getVersions(resolved.slug, {})).find((v) => v.name === resolved.versionName)
      : versions[0];
    if (!version) {
      throw httpError(
        404,
        `No ${resolved.name} build matches this server${mcVersion ? ` (Minecraft ${mcVersion})` : ''}.`
      );
    }
    if (!version.downloadUrl)
      throw httpError(409, `${resolved.name} publishes no downloadable Paper file for this version.`);
    downloadUrl = version.downloadUrl;
    Object.assign(meta, {
      platform: 'hangar',
      projectId: resolved.slug,
      fileId: version.name,
      name: resolved.name,
      filename: version.filename,
      version: version.name,
      iconUrl: resolved.iconUrl,
      mcVersions: version.gameVersions,
      expectedHashes: version.sha256 ? { sha256: version.sha256 } : {},
    });
  } else if (source.kind === 'spiget') {
    const spiget = require('./spigetApi');
    const ref = spiget.parseResourceRef(source.ref);
    if (!ref) throw httpError(400, 'Could not read a SpigotMC resource id from that URL.');
    const resource = await spiget.getResource(ref.resourceId);
    if (resource.external) {
      throw httpError(
        409,
        `${resource.name} is hosted outside SpigotMC and can't be downloaded automatically. Download it in a browser (${resource.pageUrl}) and upload the jar instead.`
      );
    }
    const versions = await spiget.getVersions(ref.resourceId);
    const version = ref.versionId ? versions.find((v) => v.versionId === ref.versionId) : versions[0];
    if (!version) throw httpError(404, `No downloadable version of ${resource.name} was found.`);
    downloadUrl = spiget.downloadUrl(ref.resourceId, version.versionId);
    Object.assign(meta, {
      platform: 'spiget',
      projectId: String(ref.resourceId),
      fileId: version.versionId,
      name: resource.name,
      filename: `${resource.name.replace(/[^\w.-]+/g, '-')}-${version.name}.jar`,
      version: version.name,
      iconUrl: resource.iconUrl,
      mcVersions: resource.testedVersions, // resource-level "tested" majors; Spiget has no per-version tags
    });
  } else if (source.kind === 'github') {
    const github = require('./githubApi');
    const ref = github.parseRepoRef(source.ref);
    const repoInfo = await github.getRepo(ref.repo);
    const releases = await github.getReleases(ref.repo);
    const withJars = releases.filter((r) => r.assets.length);
    const release = ref.tag
      ? releases.find((r) => r.tag === ref.tag)
      : withJars.find((r) => !r.prerelease) || withJars[0];
    if (!release) {
      throw httpError(
        404,
        ref.tag ? `No release tagged ${ref.tag} in ${ref.repo}.` : `No release with jar assets in ${ref.repo}.`
      );
    }
    const asset = github.pickAsset(release.assets, ref.asset);
    if (!asset) throw httpError(404, `Release ${release.tag} of ${ref.repo} has no jar assets.`);
    downloadUrl = asset.downloadUrl;
    Object.assign(meta, {
      platform: 'github',
      projectId: ref.repo,
      fileId: release.tag,
      name: repoInfo.name || ref.repo,
      filename: asset.name,
      version: release.tag,
      iconUrl: repoInfo.iconUrl,
    });
  }
  // source.kind === 'direct' → plain download of the URL as-is.
  // A datapack/resource pack must be a .zip; a .jar here is a mod-wrapped build
  // that the game ignores in world/datapacks/ or resourcepacks/ (and then shows
  // up as a phantom "Missing" overlay row). Registry sources already pick the
  // right file above - this only catches a pasted direct .jar URL.
  if (isZipOnlyKind(targetKind) && /\.jar(\?|#|$)/i.test(meta.filename || downloadUrl)) {
    throw httpError(
      409,
      `A ${targetKind === 'resourcepack' ? 'resource pack' : 'datapack'} must be a .zip. This download is a .jar (a mod-wrapped build). Install the .zip, or add it as a mod instead.`
    );
  }
  meta.category = targetKind; // may have changed above (Modrinth datapack/resourcepack auto-detect)

  return { downloadUrl, meta, kind: targetKind };
}

/**
 * Install an already-resolved download (URL + metadata) as an overlay.
 * The shared tail of every install path: library download → quota check →
 * link into the server dir → server_content row → event. Used directly by
 * bulk installers (modpack zip import) that resolved files via bulk API calls
 * and must not re-resolve one mod at a time.
 */
async function installResolved(
  serverId,
  { downloadUrl, meta, kind = 'mod' },
  { actor = 'system', onProgress, ignoreVersion = false } = {}
) {
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  const lib = await library.downloadToLibrary(downloadUrl, meta, { onProgress, actor, serverId });
  // Post-download check with the real size: catches servers that omit content-length.
  indexer.assertUnderQuota(server, lib.size_bytes);
  const { filename } = await library.installToServer(lib.id, serverId, contentDir(server, kind));

  const id = `sc_${nanoid(8)}`;
  db.run(
    `INSERT INTO server_content (id, server_id, library_id, kind, managed_by, name, filename, version, icon_url)
     VALUES (?, ?, ?, ?, 'overlay', ?, ?, ?, ?)
     ON CONFLICT(server_id, filename) DO UPDATE SET library_id = excluded.library_id, version = excluded.version,
       previous_library_id = NULL, previous_version = NULL, previous_at = NULL`,
    id,
    serverId,
    lib.id,
    kind,
    lib.name,
    filename,
    lib.version,
    lib.icon_url
  );
  // ignoreVersion is only ever set by the single-URL install path; bulk zip
  // imports call this without it, so their override flags stay false.
  // meta.mcVersions/meta.loaders are only set for modrinth sources (curseforge
  // has no meta.loaders at all) - a direct-URL install has nothing to compare
  // against either way, so neither flag ever fires for one.
  const overrideLoader = kind === 'mod' ? loaderOf(server) : null;
  const mc = effectiveMc(server);
  const versionOverridden = ignoreVersion && mc && Array.isArray(meta.mcVersions) && !meta.mcVersions.includes(mc);
  // Only meaningful for plain mods: plugin loader categories are already
  // known-unreliable, and datapacks/resourcepacks have no loader concept.
  const loaderOverridden =
    ignoreVersion &&
    kind === 'mod' &&
    overrideLoader &&
    Array.isArray(meta.loaders) &&
    !require('../utils/loaderCompat').loaderAccepts(overrideLoader, meta.loaders);
  const overrideBits = [
    versionOverridden ? `not listed for ${mc}` : null,
    loaderOverridden ? `not built for ${overrideLoader}` : null,
  ].filter(Boolean);
  recordEvent({
    serverId,
    actor,
    type: 'mod-installed',
    summary:
      `Custom ${kind} installed: ${lib.name}${lib.version ? ` ${lib.version}` : ''}` +
      (overrideBits.length ? `. Compatibility check overridden: ${overrideBits.join(', ')}, installed anyway.` : '.'),
    details: { libraryId: lib.id, filename, versionOverridden, loaderOverridden },
  });
  logger.info('Installed custom content on a server.', { serverId, actor, kind, filename });
  indexer.scan().catch(onRescanFailed);
  return { library: lib, filename, versionOverridden, loaderOverridden };
}

/** Toggle content. Overlay: rename instantly. Pack: exclusion env + recreate flag. */
async function setEnabled(serverId, file, enabled, { actor = 'system' } = {}) {
  assertBareContentName(file);
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  const row = db.get('SELECT * FROM server_content WHERE server_id = ? AND filename = ?', serverId, file);
  const managedBy = row ? row.managed_by : isPackServer(server) ? 'pack' : 'overlay';

  if (managedBy === 'overlay' || !isPackServer(server)) {
    const dirRel = locateContentDir(server, row, file);
    const base = dataPath('servers', serverId, dirRel, file);
    const disabled = `${base}.disabled`;
    if (enabled && fs.existsSync(disabled)) await fsp.rename(disabled, base);
    else if (!enabled && fs.existsSync(base)) await fsp.rename(base, disabled);
    if (row) db.run('UPDATE server_content SET enabled = ? WHERE id = ?', enabled ? 1 : 0, row.id);
    recordEvent({
      serverId,
      actor,
      type: enabled ? 'mod-enabled' : 'mod-disabled',
      summary: `${file} ${enabled ? 'enabled' : 'disabled'} (instant).`,
    });
    return { applied: 'instant' };
  }

  // Pack-managed: the pack's installer has to leave it out, and puts it back otherwise.
  if (!excludeVariable(server)) {
    throw httpError(
      409,
      'This kind of modpack is installed as a whole, so single mods of it cannot be turned off here.'
    );
  }
  const token = excludeTokenFor(file, row, packManifestIndex(serverId));
  const list = excludedTokens(server);
  setExcludedTokens(server, enabled ? list.filter((t) => t !== token) : [...list, token], { actor });
  recordEvent({
    serverId,
    actor,
    type: enabled ? 'mod-enabled' : 'mod-disabled',
    summary: `${file} ${enabled ? 're-included' : 'excluded'}. Applies on the next restart.`,
  });
  return { applied: 'on-restart' };
}

/** Remove overlay content (file + row); pack content is excluded, not removed. */
async function removeContent(serverId, file, { actor = 'system' } = {}) {
  assertBareContentName(file);
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  const row = db.get('SELECT * FROM server_content WHERE server_id = ? AND filename = ?', serverId, file);
  // Pack-installed files have no server_content row at all (only overlay
  // installs get one), so `row && row.managed_by === 'pack'` never caught
  // them - a row-less file on a pack server slipped past this guard, got
  // deleted from disk with nothing recorded to keep it excluded, and came
  // back the moment the pack next recreated. Mirror listContent()'s own
  // "pack" classification (row-less + pack server ⇒ pack-managed) instead.
  const managedByPack = row ? row.managed_by === 'pack' : isPackServer(server);
  if (managedByPack) throw httpError(409, 'Pack-managed content is excluded, not deleted. Use Disable instead.');
  const dirRel = locateContentDir(server, row, file);
  let freed = 0;
  let found = false;
  for (const candidate of [file, `${file}.disabled`]) {
    const abs = dataPath('servers', serverId, dirRel, candidate);
    if (fs.existsSync(abs)) {
      found = true;
      freed = (await fsp.stat(abs)).size;
      await fsp.rm(abs);
    }
  }
  if (!row && !found) throw httpError(404, "That file isn't on this server any more.");
  if (row) db.run('DELETE FROM server_content WHERE id = ?', row.id);
  recordEvent({
    serverId,
    actor,
    type: 'mod-removed',
    summary: `Removed ${file} (${(freed / 1024 / 1024).toFixed(1)} MB freed).`,
  });
  logger.info('Removed content from a server.', { serverId, actor, file, freedBytes: freed });
  return { freedBytes: freed };
}

/** Resolve an overlay content row by row id or installed filename. */
function overlayRow(serverId, { file, contentId }) {
  const row = contentId
    ? db.get('SELECT * FROM server_content WHERE id = ? AND server_id = ?', contentId, serverId)
    : db.get('SELECT * FROM server_content WHERE server_id = ? AND filename = ?', serverId, file);
  if (!row) throw httpError(404, 'This file is not panel-managed. Reinstall it from a URL instead.');
  if (row.managed_by === 'pack') {
    throw httpError(409, 'Pack-managed content updates with the pack. Upgrade the modpack instead.');
  }
  return row;
}

/**
 * Ignore (or un-ignore) the currently-offered update for one overlay mod.
 * Ignoring pins the pending version name so it stops surfacing on the mods
 * tab, the Updates page, and the sidebar count; a later, genuinely newer
 * build re-surfaces on its own. `ignore: false` clears it.
 */
function setIgnoredUpdate(serverId, { file, contentId }, { ignore, actor = 'system' } = {}) {
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  const row = overlayRow(serverId, { file, contentId });

  if (ignore) {
    const check = db.get("SELECT * FROM update_checks WHERE subject_type = 'content' AND subject_id = ?", row.id);
    if (!check || !check.latest_name || check.latest_name === row.version) {
      throw httpError(409, 'No pending update to ignore. Run an update check first.');
    }
    db.run('UPDATE server_content SET ignored_update_version = ? WHERE id = ?', check.latest_name, row.id);
    recordEvent({
      serverId,
      actor,
      type: 'mod-update-ignored',
      summary: `Update ignored for ${row.name}: ${check.latest_name} will not be offered.`,
    });
    return { ignored: check.latest_name };
  }

  db.run('UPDATE server_content SET ignored_update_version = NULL WHERE id = ?', row.id);
  recordEvent({
    serverId,
    actor,
    type: 'mod-update-unignored',
    summary: `Update no longer ignored for ${row.name}.`,
  });
  return { ignored: null };
}

/** The page of one build of a library file's project, as resolveDownload reads it. */
function buildRef(lib, versionId) {
  switch (lib.platform) {
    case 'modrinth':
      return `https://modrinth.com/mod/${lib.project_id}/version/${versionId}`;
    case 'curseforge':
      return `https://www.curseforge.com/minecraft/mc-mods/${lib.project_id}/files/${versionId}`;
    case 'hangar':
      // The owner segment is decorative - Hangar's version endpoints address by slug.
      return `https://hangar.papermc.io/p/${lib.project_id}/versions/${encodeURIComponent(versionId)}`;
    case 'spiget':
      return `https://www.spigotmc.org/resources/${lib.project_id}?version=${versionId}`;
    case 'github':
      return `https://github.com/${lib.project_id}/releases/tag/${encodeURIComponent(versionId)}`;
    default:
      throw httpError(409, `Cannot auto-update content from platform "${lib.platform}".`);
  }
}

/**
 * Put another build from the library in the place of an installed one, and
 * point the row at it. It stays off if it was off. This neither checks nor
 * restarts anything, and leaves the history to the caller.
 * @param {string} serverId
 * @param {object} row  the server_content row
 * @param {object} lib  the library_files row to install
 */
async function swapOverlayBuild(serverId, row, lib) {
  const server = serversService.getServer(serverId);
  const dirRel = contentDir(server, row.kind);
  const old = dataPath('servers', serverId, dirRel, assertBareContentName(row.filename));
  const twin = db.get(
    'SELECT name FROM server_content WHERE server_id = ? AND filename = ? AND id != ?',
    serverId,
    lib.filename,
    row.id
  );
  if (twin) throw httpError(409, `${twin.name} is installed from that same file already. Remove one of the two first.`);
  // The new file first: if it can't be written, the old one is still there.
  const { filename } = await library.installToServer(lib.id, serverId, dirRel);
  const target = dataPath('servers', serverId, dirRel, filename);
  if (filename !== row.filename) await fsp.rm(old, { force: true });
  await fsp.rm(`${old}.disabled`, { force: true });
  if (!row.enabled) await fsp.rename(target, `${target}.disabled`);
  db.run(
    `UPDATE server_content SET library_id = ?, filename = ?, version = ?, icon_url = COALESCE(?, icon_url),
       previous_library_id = ?, previous_version = ?, previous_at = datetime('now'),
       auto_state = NULL, auto_version = NULL, auto_detail = NULL
      WHERE id = ?`,
    lib.id,
    filename,
    lib.version,
    lib.icon_url,
    row.library_id,
    row.version,
    row.id
  );
  return { filename };
}

/**
 * After a restore: a mod updated since that backup has its old jar back, while
 * its row still names the newer one. Point the row at the jar that is there.
 * Otherwise the next pack update would put the newer jar beside it, and a
 * loader refuses to start with the same mod twice.
 * @param {string} serverId
 * @returns {number} how many rows changed
 */
function followRestoredFiles(serverId) {
  const server = serversService.getServer(serverId);
  if (!server) return 0;
  const fileOf = (kind, name) => {
    const abs = dataPath('servers', serverId, contentDir(server, kind), name);
    if (fs.existsSync(abs)) return 'on';
    return fs.existsSync(`${abs}.disabled`) ? 'off' : null;
  };
  const rows = db.all(
    `SELECT sc.id, sc.kind, sc.filename, lf.platform, lf.project_id
       FROM server_content sc JOIN library_files lf ON lf.id = sc.library_id
      WHERE sc.server_id = ? AND sc.managed_by = 'overlay' AND lf.project_id IS NOT NULL`,
    serverId
  );
  const taken = new Set(rows.map((r) => r.filename));
  let changed = 0;
  for (const row of rows) {
    if (fileOf(row.kind, row.filename)) continue;
    const there = db
      .all(
        'SELECT * FROM library_files WHERE platform = ? AND project_id = ? ORDER BY created_at DESC',
        row.platform,
        row.project_id
      )
      .find((lib) => !taken.has(lib.filename) && fileOf(row.kind, lib.filename));
    if (!there) continue;
    db.run(
      `UPDATE server_content SET library_id = ?, filename = ?, version = ?, enabled = ?,
         previous_library_id = NULL, previous_version = NULL, previous_at = NULL,
         auto_state = NULL, auto_version = NULL, auto_detail = NULL
        WHERE id = ?`,
      there.id,
      there.filename,
      there.version,
      fileOf(row.kind, there.filename) === 'on' ? 1 : 0,
      row.id
    );
    taken.add(there.filename);
    changed += 1;
  }
  return changed;
}

/** Tell automatic updates to leave one overlay mod alone, or to include it again. */
function setUpdatePinned(serverId, { file, contentId }, { pinned, actor = 'system' }) {
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  const row = overlayRow(serverId, { file, contentId });
  db.run('UPDATE server_content SET update_pinned = ? WHERE id = ?', pinned ? 1 : 0, row.id);
  recordEvent({
    serverId,
    actor,
    type: pinned ? 'mod-pinned' : 'mod-unpinned',
    summary: pinned
      ? `Pinned ${row.name}${row.version ? ` on ${row.version}` : ''}. Automatic updates leave it alone.`
      : `Unpinned ${row.name}. Automatic updates include it again.`,
  });
  return { pinned };
}

/**
 * Apply the latest checked update to one overlay mod: re-download the pinned
 * build through its platform, swap the old file, keep the enabled/disabled
 * state. Shared by the single-mod update route and the bulk "Update all" task.
 * Does NOT restart the server - the caller decides that.
 */
async function applyOverlayUpdate(serverId, { file, contentId }, { actor = 'system' } = {}) {
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  const row = overlayRow(serverId, { file, contentId });

  const lib = row.library_id ? db.get('SELECT * FROM library_files WHERE id = ?', row.library_id) : null;
  if (!lib || !lib.project_id) {
    throw httpError(409, 'No update source is known for this mod (installed from a direct URL or upload).');
  }
  const check = db.get("SELECT * FROM update_checks WHERE subject_type = 'content' AND subject_id = ?", row.id);
  if (!check || !check.latest_version) {
    throw httpError(409, 'No newer version is known. Run an update check first.');
  }

  // Downloaded before anything is touched: when that fails, the mod stays as it is.
  const found = await resolveDownload(serverId, buildRef(lib, check.latest_version), { kind: row.kind });
  const build = await library.downloadToLibrary(found.downloadUrl, found.meta, { actor, serverId });
  indexer.assertUnderQuota(server, build.size_bytes);
  const now = db.get('SELECT * FROM server_content WHERE id = ?', row.id);
  if (!now || now.library_id !== row.library_id) {
    throw httpError(409, 'This mod was changed or removed while its update was downloading. Nothing was replaced.');
  }

  // The build we leave stays in the library, which is all a revert needs when the
  // new one turns out to break the server.
  const fromVersion = row.version || lib.version;
  const { filename } = await swapOverlayBuild(serverId, { ...now, version: fromVersion }, build);
  recordEvent({
    serverId,
    actor,
    type: 'mod-installed',
    summary: `Updated ${row.name}${fromVersion ? ` from ${fromVersion}` : ''} to ${build.version || 'a newer build'}.`,
    details: { libraryId: build.id, filename },
  });
  logger.info('Updated content on a server.', { serverId, actor, kind: row.kind, filename });
  indexer.scan().catch(onRescanFailed);
  return {
    name: build.name,
    filename,
    version: build.version,
    wasEnabled: Boolean(now.enabled),
    revertTo: fromVersion,
  };
}

/**
 * Put a mod back on the build it was updated from - the other half of an
 * update, for when the new build breaks something (#52).
 *
 * The file itself never left: the library keeps every build it has downloaded,
 * so this reinstalls from the library rather than re-downloading, and works
 * offline and even when the project has been pulled from its registry. The
 * build being reverted away from is then marked ignored, so the daily check
 * does not offer the same broken build again the next morning; a genuinely
 * newer build lapses that on its own, exactly like a manual ignore.
 */
async function revertOverlayUpdate(serverId, { file, contentId }, { actor = 'system' } = {}) {
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  const row = overlayRow(serverId, { file, contentId });
  if (!row.previous_library_id) {
    throw httpError(409, 'There is no earlier build of this mod on record.');
  }
  const prev = db.get('SELECT * FROM library_files WHERE id = ?', row.previous_library_id);
  if (!prev) {
    throw httpError(409, 'The earlier build is no longer in the mod library, so it cannot be restored.');
  }
  const prevAbs = dataPath(prev.rel_path);
  if (!fs.existsSync(prevAbs)) {
    throw httpError(409, 'The earlier build is no longer in the mod library, so it cannot be restored.');
  }

  const wasEnabled = Boolean(row.enabled);
  const revertedFrom = row.version;
  indexer.assertUnderQuota(server, prev.size_bytes || 0);

  const dirRel = contentDir(server, row.kind);
  await removeContent(serverId, row.filename, { actor });
  const { filename } = await library.installToServer(prev.id, serverId, dirRel, { filename: prev.filename });

  const id = `sc_${nanoid(8)}`;
  db.run(
    `INSERT INTO server_content (id, server_id, library_id, kind, managed_by, name, filename, version, icon_url, ignored_update_version, update_pinned)
     VALUES (?, ?, ?, ?, 'overlay', ?, ?, ?, ?, ?, ?)
     ON CONFLICT(server_id, filename) DO UPDATE SET library_id = excluded.library_id, version = excluded.version,
       ignored_update_version = excluded.ignored_update_version, update_pinned = excluded.update_pinned,
       previous_library_id = NULL, previous_version = NULL, previous_at = NULL`,
    id,
    serverId,
    prev.id,
    row.kind,
    prev.name || row.name,
    filename,
    prev.version,
    prev.icon_url,
    revertedFrom || null,
    row.update_pinned
  );
  if (!wasEnabled) await setEnabled(serverId, filename, false, { actor });

  recordEvent({
    serverId,
    actor,
    type: 'mod-reverted',
    summary: `Reverted ${prev.name || row.name} to ${prev.version || 'the earlier build'}${
      revertedFrom ? ` from ${revertedFrom}` : ''
    }.`,
    details: { libraryId: prev.id, filename, revertedFrom },
  });
  logger.info('Reverted content to its previous build.', { serverId, actor, filename, revertedFrom });
  indexer.scan().catch(onRescanFailed);
  return { name: prev.name || row.name, filename, version: prev.version, revertedFrom, wasEnabled };
}

/** Re-apply the overlay after a pack install/update (belt-and-braces). */
async function reapplyOverlay(serverId, { actor = 'system' } = {}) {
  const server = serversService.getServer(serverId);
  const rows = db.all(
    "SELECT * FROM server_content WHERE server_id = ? AND managed_by = 'overlay' AND library_id IS NOT NULL",
    serverId
  );
  let restored = 0;
  for (const row of rows) {
    const dirRel = contentDir(server, row.kind);
    const target = dataPath('servers', serverId, dirRel, row.enabled ? row.filename : `${row.filename}.disabled`);
    if (!fs.existsSync(target) && !fs.existsSync(`${target}.disabled`)) {
      await library.installToServer(row.library_id, serverId, dirRel, { filename: row.filename });
      if (!row.enabled) await fsp.rename(dataPath('servers', serverId, dirRel, row.filename), target);
      restored += 1;
    }
  }
  if (restored > 0) {
    recordEvent({
      serverId,
      actor,
      type: 'overlay-reapplied',
      summary: `Custom mods re-applied: ${restored} file(s) restored after pack operation.`,
    });
  }
  return { restored };
}

function prettifyJarName(file) {
  return (
    file
      .replace(/\.(jar|zip)$/, '')
      .replace(/[-_](\d+\.[\d.]+.*|mc[\d.]+.*|v\d.*)$/i, '')
      .replace(/[-_]+/g, ' ')
      .trim() || file
  );
}

// ---------------------------------------------------------------------------
// Manual-download handling. A CurseForge pack can pin mods whose authors disallow
// automated download (or that were pulled from CF). mc-image-helper then writes
// MODS_NEED_DOWNLOAD.txt and the pack install FAILS until each is excluded or
// supplied by hand - this turns that dead-end into guided actions.

/** Best-effort filename -> {slug, projectId} map from the pack's CF manifest. */
function packManifestIndex(serverId) {
  const map = new Map();
  let data;
  try {
    data = JSON.parse(fs.readFileSync(dataPath('servers', serverId, '.curseforge-manifest.json'), 'utf8'));
  } catch {
    return map;
  }
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    const fname = node.fileName || node.filename;
    const slug = node.slug || node.projectSlug;
    const pid = node.projectID ?? node.projectId ?? node.modId;
    if (typeof fname === 'string' && /\.jar$/i.test(fname) && (slug || pid != null)) {
      map.set(fname, { slug: slug || null, projectId: pid != null ? String(pid) : null });
    }
    for (const v of Object.values(node)) visit(v);
  };
  visit(data);
  return map;
}

/** Parse MODS_NEED_DOWNLOAD.txt text → [{ name, versionName, filename, url, slug, fileId }]. */
function parseModsNeedDownload(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /(https?:\/\/\S*curseforge\.com\/\S+)/i.exec(line); // only data rows carry a URL
    if (!m) continue;
    const cols = line
      .slice(0, m.index)
      .split(/\s{2,}/)
      .map((s) => s.trim())
      .filter(Boolean);
    const filename = cols[cols.length - 1] || '';
    const versionName = cols.length > 1 ? cols[cols.length - 2] : '';
    const name = cols.length > 2 ? cols.slice(0, -2).join(' ') : cols[0] || filename;
    const slug = (/curseforge\.com\/minecraft\/mc-mods\/([^/]+)/i.exec(m[1]) || [])[1] || null;
    const fileId = (/\/download\/(\d+)/.exec(m[1]) || [])[1] || null;
    out.push({ name, versionName, filename, url: m[1], slug, fileId });
  }
  return out;
}

/** Mods a CF pack needs supplied by hand, parsed from the server's MODS_NEED_DOWNLOAD.txt. */
function pendingDownloads(serverId) {
  try {
    return parseModsNeedDownload(fs.readFileSync(dataPath('servers', serverId, 'MODS_NEED_DOWNLOAD.txt'), 'utf8'));
  } catch {
    return [];
  }
}

/** The exclusion token (slug preferred) for a pending mod identified by filename. */
function pendingExcludeToken(serverId, filename) {
  const entry = pendingDownloads(serverId).find((p) => p.filename === filename);
  return (entry && entry.slug) || String(filename).replace(/(-[\d.]+.*)?\.jar$/, '');
}

/** Drop a resolved mod's line from MODS_NEED_DOWNLOAD.txt (best-effort). */
function clearPendingLine(serverId, filename) {
  const file = dataPath('servers', serverId, 'MODS_NEED_DOWNLOAD.txt');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  const kept = text.split(/\r?\n/).filter((l) => !filename || !l.includes(filename));
  try {
    if (kept.some((l) => /curseforge\.com/i.test(l))) fs.writeFileSync(file, kept.join('\n'));
    else fs.rmSync(file, { force: true });
  } catch {
    /* ownership not aligned yet - the banner clears on the next successful start */
  }
}

/** Add a project slug/ID to the pack's exclusion env var (applies on recreate). */
function excludePackMod(serverId, token, { actor = 'system' } = {}) {
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  if (!token) throw httpError(400, 'Nothing to exclude.');
  if (!excludeVariable(server)) throw httpError(409, 'Single mods cannot be left out of this kind of modpack.');
  setExcludedTokens(server, [...excludedTokens(server), token], { actor });
  recordEvent({
    serverId,
    actor,
    type: 'mod-excluded',
    summary: `Excluded pack mod "${token}". Applies after a rebuild.`,
  });
  return { excluded: token };
}

/**
 * Install a manually-uploaded jar as an overlay (optionally excluding the
 * pack's copy). The jar is identified first (Modrinth hash → CF fingerprint →
 * embedded metadata) so uploads keep real provenance — name, version, icon,
 * and the platform/project ids that make them update-checkable later.
 */
async function importUploadedMod(serverId, tmpPath, origName, { excludeToken, actor = 'system' } = {}) {
  const filename = origName || 'mod.jar';
  let identity = null;
  try {
    const buffer = await fsp.readFile(tmpPath);
    const [identified] = await require('./modIdentify').identifyJars([{ name: filename, buffer }]);
    identity = identified.identity;
  } catch {
    /* identification is best-effort — an unreadable jar still imports as-is */
  }
  return installLocalContent(serverId, tmpPath, filename, { identity, excludeToken, actor });
}

/**
 * Shared tail of every local-file install: library import (with whatever
 * identity is known) → quota → link into the server dir → overlay row.
 * Bulk importers (mod-zip digester) identify in one batch and call this per
 * jar; the single-upload path identifies one jar then lands here.
 */
async function installLocalContent(
  serverId,
  tmpPath,
  filename,
  { identity = null, excludeToken, actor = 'system' } = {}
) {
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found.');
  if (!/\.(jar|zip)$/i.test(filename)) throw httpError(400, 'Only .jar or .zip files can be uploaded.');
  const targetKind = contentKindOf(server);

  const fromRegistry = identity && (identity.platform === 'modrinth' || identity.platform === 'curseforge');
  // Quota check with the staged upload's real size BEFORE it is written into
  // the shared library path - the post-check below stays as the accurate gate.
  const uploadSize = (await fsp.stat(tmpPath).catch(() => null))?.size;
  if (uploadSize) indexer.assertUnderQuota(server, uploadSize);
  const lib = await library.importFile(
    tmpPath,
    {
      name: (identity && identity.name) || prettifyJarName(filename),
      filename,
      category: targetKind,
      version: (identity && identity.version) || null,
      platform: fromRegistry ? identity.platform : 'upload',
      projectId: fromRegistry ? identity.projectId : null,
      fileId: fromRegistry ? identity.versionId : null,
      iconUrl: (identity && identity.iconUrl) || null,
      mcVersions: (identity && identity.mcVersions) || [],
      loaders: (identity && identity.loaders) || [],
    },
    { actor }
  );
  indexer.assertUnderQuota(server, lib.size_bytes);
  const { filename: installed } = await library.installToServer(lib.id, serverId, contentDir(server, targetKind));
  db.run(
    `INSERT INTO server_content (id, server_id, library_id, kind, managed_by, name, filename, version, icon_url)
     VALUES (?, ?, ?, ?, 'overlay', ?, ?, ?, ?)
     ON CONFLICT(server_id, filename) DO UPDATE SET library_id = excluded.library_id`,
    `sc_${nanoid(8)}`,
    serverId,
    lib.id,
    targetKind,
    lib.name,
    installed,
    lib.version,
    lib.icon_url
  );
  if (excludeToken) excludePackMod(serverId, excludeToken, { actor });
  recordEvent({
    serverId,
    actor,
    type: 'mod-installed',
    summary: `Uploaded ${targetKind} installed: ${lib.name}.`,
    details: { filename: installed },
  });
  indexer.scan().catch(onRescanFailed);
  return { filename: installed, name: lib.name, version: lib.version, excluded: excludeToken || null };
}

module.exports = {
  listContent,
  isZipOnlyKind,
  pickDownloadFile,
  buildsForKind,
  installFromUrl,
  installResolved,
  classifyModSource,
  setEnabled,
  removeContent,
  setIgnoredUpdate,
  setUpdatePinned,
  applyOverlayUpdate,
  resolveDownload,
  buildRef,
  swapOverlayBuild,
  revertOverlayUpdate,
  reapplyOverlay,
  followRestoredFiles,
  packManifestIndex,
  contentDir,
  contentKindOf,
  loaderOf,
  isPackServer,
  parseModsNeedDownload,
  pendingDownloads,
  pendingExcludeToken,
  excludePackMod,
  includePackMod,
  leftOutOfPack,
  clearPendingLine,
  importUploadedMod,
  installLocalContent,
};
