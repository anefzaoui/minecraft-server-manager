// Updates page: Check-all (task-backed) + per-row upgrades.
//   Pack rows (data-version-id): safe upgrade flow via POST
//   /api/servers/:id/pack/upgrade → {taskId}; a failure that left a rollback
//   path RESOLVES the task with {ok:false, rollbackAvailable:true} so we can
//   offer one-click rollback.
//   Overlay-mod/datapack/resourcepack/plugin rows (data-content-id): POST
//   /api/servers/:id/mods/update.
//   Docker image rows (data-image-upgrade): POST /api/servers/:id/image/upgrade.
//   Standalone MC-version/loader-build rows (data-target-version and/or
//   data-target-build): POST /api/servers/:id/mcversion/upgrade.
//   Ticked mods, plugins and packs of files, on several servers: POST /api/updates/apply.
//   Any row: Ignore / Un-ignore via POST /api/updates/ignore ({subjectType,
//   serverId, contentId?, ignore}) - an ignored row stays visible but greyed.

import { toast } from '../lib/toast.js';
import { confirmDialog } from '../lib/confirm.js';
import { runTask } from '../lib/progress.js';
import { request } from '../lib/request.js';
import { withBusy } from '../lib/loading.js';
import { offerRollback } from '../lib/packVersion.js';
import { enhanceTable } from '../lib/dataTable.js';
import { people, playingNow } from '../lib/playing.js';
import { createSelection } from '../lib/selection.js';
import { boxLabel, elsewhereNote } from '../lib/picks.js';
import { askAboutKeptFiles } from '../lib/keptFiles.js';
import { upgradeServerImage } from '../lib/imageUpgrade.js';
import { askRestartWords } from '../lib/restartWords.js';

document.getElementById('updates-check-all')?.addEventListener('click', async () => {
  try {
    const result = await runTask({
      title: 'Checking for updates…',
      start: async () => (await postJSON('/api/updates/check', {})).taskId,
    });
    const n = result && result.findings ? result.findings.length : 0;
    toast(
      n
        ? `Update check finished: ${n} ${n === 1 ? 'update' : 'updates'} available.`
        : 'Update check finished: everything up to date.'
    );
    setTimeout(() => location.reload(), 900);
  } catch (err) {
    if (err.dismissed) return; // progress hidden - the task tray takes over
    toast(err.message || 'The update check could not be completed. Please try again.', {
      kind: 'error',
      timeout: 9000,
    });
  }
});

document.getElementById('updates-table')?.addEventListener('click', async (e) => {
  const ignoreBtn = e.target.closest('[data-update-ignore], [data-update-unignore]');
  if (ignoreBtn) {
    const row = ignoreBtn.closest('[data-update-row]');
    if (row) await toggleIgnore(row, ignoreBtn, ignoreBtn.hasAttribute('data-update-ignore'));
    return;
  }
  const btn = e.target.closest('[data-update-upgrade]');
  if (!btn) return;
  const row = btn.closest('[data-update-row]');
  if (!row) return;
  const {
    serverId,
    serverName,
    subject,
    current,
    latest,
    versionId,
    contentId,
    imageUpgrade,
    mc,
    targetVersion,
    targetBuild,
    envKey,
  } = row.dataset;

  if (versionId) {
    await upgradePack(row, { serverId, serverName, subject, current, latest, versionId });
  } else if (contentId) {
    await upgradeMod(row, btn, { serverId, serverName, subject, current, latest, contentId });
  } else if (imageUpgrade) {
    await upgradeImage(row, { serverId, serverName, current, latest, mc });
  } else if (targetVersion || targetBuild) {
    await upgradeMcVersion(row, { serverId, serverName, current, latest, targetVersion, targetBuild, envKey });
  }
});

// ---- Several mods at once ----
const tableEl = document.getElementById('updates-table');
const bar = document.getElementById('updates-selection');
const list = bar && enhanceTable(tableEl);
const tickable = (rows) => rows.filter((tr) => tr.isConnected && tr.querySelector('[data-update-select]'));
let elsewhere = 0; // how many of the selected are on other pages of the list
let asking = false; // a second click must not open a second question
const selection =
  bar &&
  createSelection({
    table: tableEl,
    row: '[data-update-row]:has([data-update-select])',
    box: '[data-update-select]',
    all: [...document.querySelectorAll('[data-update-select-all]')],
    listed: () => tickable(list.matching()),
    shown: () => tickable(list.shown()),
    onChange: (count, more) => {
      ({ elsewhere } = more);
      const everything = bar.querySelector('[data-selection="all"]');
      // Focus must not vanish with the bar, or with a button of it that goes.
      const at = document.activeElement;
      if (everything.contains(at) && !more.offer) bar.querySelector('[data-selection="clear"]').focus();
      if (!count && bar.contains(at)) {
        [...document.querySelectorAll('[data-update-select-all]')]
          .find((el) => el.offsetParent && !el.disabled)
          ?.focus();
      }
      bar.hidden = count === 0;
      document.getElementById('updates-selection-count').textContent = count
        ? `${count} selected${elsewhere ? `, ${elsewhere} on other pages` : ''}`
        : '';
      document.querySelector('[data-update-select-words]').textContent = boxLabel(
        tickable(list.matching()).length,
        tickable(list.shown()).length
      );
      everything.hidden = !more.offer;
      everything.textContent = `Select All ${more.offer}`;
    },
  });
if (selection) {
  tableEl.addEventListener('msm:table', () => selection.update());
  bar.addEventListener('click', (e) => {
    const action = e.target.closest('[data-selection]')?.dataset.selection;
    if (action === 'clear') selection.set([]);
    else if (action === 'all') selection.setAll();
    else if (action === 'update') updateSelected(selection.rows());
  });
  document.addEventListener('keydown', (e) => {
    // Esc belongs to an open dialog, menu or field first.
    if (e.key !== 'Escape' || e.defaultPrevented || bar.hidden) return;
    if (document.querySelector('[role="dialog"], [role="menu"]')) return;
    selection.set([]);
  });
}

const some = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The first few by name, and how many more there are. */
const firstOf = (names, most = 6) =>
  names.length > most ? `${names.slice(0, most).join(', ')}, and ${names.length - most} more` : names.join(', ');

async function updateSelected(rows) {
  const byServer = Map.groupBy(rows, (row) => row.dataset.serverId);
  const perServer = [...byServer.values()].map((mine) => `${mine[0].dataset.serverName} (${mine.length})`);
  const { serverName, subject } = rows[0].dataset;
  if (asking) return;
  asking = true;
  const alone = byServer.size === 1;
  const online = alone ? 0 : await playingNow(...byServer.keys());
  const restart = alone && (await askRestartWords(rows[0].dataset.serverId, 'once at the end'));
  asking = false;
  const ok = await confirmDialog({
    title: rows.length === 1 ? `Update ${subject}?` : `Update ${rows.length} at once?`,
    message: alone
      ? `${rows.length === 1 ? 'It is' : 'They are all'} on ${serverName}. ${restart}`.trim()
      : `They are on ${byServer.size} servers, which take turns. Each one that is running restarts once, after its last update.` +
        (online ? ` ${people(online)} They will be disconnected until their server is back.` : ''),
    detail: [byServer.size > 1 ? `${firstOf(perServer)}.` : '', elsewhereNote(elsewhere)].filter(Boolean).join(' '),
    confirmLabel: 'Update Selected',
  });
  if (!ok) return;
  let results;
  try {
    ({ results } = await runTask({
      title: `Updating ${some(rows.length, 'item')} on ${some(byServer.size, 'server')}…`,
      start: async () =>
        (
          await postJSON('/api/updates/apply', {
            servers: [...byServer].map(([serverId, mine]) => ({
              serverId,
              contentIds: mine.map((row) => row.dataset.contentId),
            })),
          })
        ).taskId,
    }));
  } catch (err) {
    if (err.dismissed) return; // progress hidden - the task tray takes over
    toast(err.message || 'The updates could not be completed. Please try again.', { kind: 'error', timeout: 12000 });
    return;
  }
  const updated = results.flatMap((r) => r.updated);
  const restarted = results.filter((r) => r.restarted).length;
  const troubles = results.flatMap((r) => [
    ...r.failed.map((f) => `${f.name} on ${r.server}`),
    ...(r.error ? [`everything on ${r.server}`] : []),
  ]);
  const still = results.filter((r) => r.restartError).map((r) => r.server);
  const done = new Set(updated.map((u) => u.id));
  for (const row of rows) if (done.has(row.dataset.contentId)) dropUpdateRow(row);
  selection.set([]);
  toast(
    `Updated ${some(updated.length, 'item')}${restarted ? ` and restarted ${some(restarted, 'server')}` : ''}.` +
      (troubles.length ? ` Not updated: ${firstOf(troubles)}. Try those one by one to see why.` : '') +
      (still.length ? ` Restart these yourself, because that did not work: ${firstOf(still)}.` : ''),
    troubles.length || still.length ? { kind: 'warn', timeout: 15000 } : { kind: 'success', timeout: 6000 }
  );
}

// Drop a row once its update has been applied - the entry is no longer pending.
// When it was the last one, reload so the "everything up to date" empty state
// renders in place of the now-empty table.
function dropUpdateRow(row) {
  const tbody = row.closest('tbody');
  row.remove();
  selection?.update();
  if (tbody && !tbody.querySelector('[data-update-row]')) setTimeout(() => location.reload(), 900);
}

// Ignore / un-ignore one row. subjectType tells the API which store to use
// (content → per-mod flag, everything else → update_checks.ignored_version).
async function toggleIgnore(row, btn, ignore) {
  const { serverId, subjectType, contentId, subject, latest } = row.dataset;
  try {
    await withBusy(btn, ignore ? 'Ignoring…' : 'Un-ignoring…', () =>
      postJSON('/api/updates/ignore', {
        subjectType: subjectType || (contentId ? 'content' : ''),
        serverId,
        contentId: contentId || undefined,
        ignore,
      })
    );
    toast(
      ignore
        ? `Now ignoring ${latest} for ${subject}. It won't be offered until a newer build appears.`
        : `${subject} updates are offered again.`,
      { kind: 'success' }
    );
    setTimeout(() => location.reload(), 700);
  } catch (err) {
    toast(err.message || 'That could not be changed. Please try again.', { kind: 'error', timeout: 9000 });
  }
}

async function upgradePack(row, { serverId, serverName, subject, current, latest, versionId }) {
  let kept;
  try {
    kept = await askAboutKeptFiles({ serverId, versionId, versionName: latest });
  } catch (err) {
    toast(err.message, { kind: 'error', timeout: 9000 });
    return;
  }
  if (!kept) return;
  const ok = await confirmDialog({
    title: `Update ${subject}?`,
    message: `${serverName} moves from ${current} to ${latest}. The panel takes an automatic backup first, applies the new version, and starts the server back up, watching that it comes back healthy.`,
    detail:
      `Your custom mods are preserved, and you can roll back with one click if it does not come up. The server is briefly offline during the swap. ${kept.note}`.trim(),
    confirmLabel: 'Update Now',
  });
  if (!ok) return;
  try {
    const result = await runTask({
      title: `Updating ${subject} on ${serverName}…`,
      start: async () =>
        (await postJSON(`/api/servers/${serverId}/pack/upgrade`, { versionId, usePackFiles: kept.usePackFiles }))
          .taskId,
    });
    if (result && result.ok === false) {
      await offerRollback(serverId, serverName, result.error);
      return;
    }
    toast(`Updated: ${result.from} → ${result.to}.`);
    dropUpdateRow(row);
  } catch (err) {
    if (err.dismissed) return; // progress hidden - the task tray takes over
    toast(err.message || 'The update could not be completed. Please try again.', { kind: 'error', timeout: 12000 });
  }
}

async function upgradeMod(row, btn, { serverId, serverName, subject, current, latest, contentId }) {
  const restart = await askRestartWords(serverId);
  const ok = await confirmDialog({
    title: `Update ${subject}?`,
    message: `${serverName} moves from ${current} to ${latest}. ${restart || 'The server is off and uses the new file from its next start.'}`,
    detail: 'No backup is taken. The earlier file is kept: Revert, in the list of the server itself, brings it back.',
    confirmLabel: 'Update Now',
  });
  if (!ok) return;
  try {
    await withBusy(btn, 'Updating…', async () => {
      const data = await postJSON(`/api/servers/${serverId}/mods/update`, { contentId });
      toast(
        `${data.installed.name} updated to ${data.installed.version || latest}.${data.restarted ? ' Restarting the server.' : ''}`
      );
      dropUpdateRow(row);
    });
  } catch (err) {
    toast(err.message || 'That update could not be installed. Please try again.', { kind: 'error', timeout: 9000 });
  }
}

async function upgradeImage(row, { serverId, serverName, current, latest, mc }) {
  const done = await upgradeServerImage({
    serverId,
    serverName,
    message: `${serverName} moves from ${current} to ${latest}. The panel rebuilds the container on the newer image.`,
    mc,
  });
  if (done) dropUpdateRow(row);
}

async function upgradeMcVersion(row, { serverId, serverName, current, latest, targetVersion, targetBuild, envKey }) {
  const message = targetVersion
    ? `${targetVersion === 'LATEST' ? `${serverName} is on LATEST and stays on it. It` : serverName} moves from Minecraft ${current} to ${latest}. A backup is taken first, but upgrading the world is permanent.`
    : `${serverName} moves from ${current} to ${latest}. A backup is taken first, then the server is rebuilt with the new build.`;
  const ok = await confirmDialog({
    title: targetVersion ? 'Update the Minecraft version?' : 'Update the loader build?',
    message,
    detail: 'If the server is running, it is briefly offline while it is rebuilt.',
    confirmLabel: 'Update Now',
  });
  if (!ok) return;
  await runMcUpgrade(row, { serverId, serverName, targetVersion, targetBuild, envKey });
}

async function runMcUpgrade(row, { serverId, serverName, targetVersion, targetBuild, envKey, force = false }) {
  try {
    const result = await runTask({
      title: `Updating ${serverName}…`,
      start: async () =>
        (
          await postJSON(`/api/servers/${serverId}/mcversion/upgrade`, {
            targetVersion: targetVersion || undefined,
            targetLoaderBuild: targetBuild || undefined,
            envKey: targetBuild ? envKey : undefined,
            force: force || undefined,
          })
        ).taskId,
    });
    toast(
      `Updated: ${result.from} → ${result.to}.` +
        (result.clearedPin
          ? ` The pinned loader build ${result.clearedPin} was cleared, because it was made for the old Minecraft version.`
          : '') +
        (result.installsOnStart ? ' The server installs it when you start it.' : '')
    );
    dropUpdateRow(row);
  } catch (err) {
    if (err.dismissed) return; // progress hidden - the task tray takes over
    const compat = err.data && err.data.compat;
    if (compat && !force) {
      return offerForce(row, { serverId, serverName, targetVersion, targetBuild, envKey }, compat, err.message);
    }
    toast(err.message || 'The update could not be completed. Please try again.', { kind: 'error', timeout: 12000 });
  }
}

/**
 * The mods can't follow this Minecraft version. Name them, point at the
 * server's own Versions tab, and let the update through only on a second,
 * explicit confirmation.
 */
async function offerForce(row, ctx, compat, message) {
  const names = (compat.missing || []).map((m) => m.name || m.file);
  const shown = names.slice(0, 8).join(', ');
  const rest = names.length > 8 ? ` and ${names.length - 8} more` : '';
  const detail = names.length
    ? `Without a build for ${compat.targetVersion}: ${shown}${rest}.`
    : "Open the server's Versions tab to run a version check.";
  // Two different situations, and calling them both "your mods are not ready"
  // would be wrong: one is a known incompatibility, the other is the panel not
  // knowing yet.
  const known = compat.reason === 'blocked';
  const ok = await confirmDialog({
    title: known ? 'Update without all your mods?' : 'Update without a check?',
    message: known
      ? `${message} Updating anyway will start the server without them.`
      : `${message} Updating anyway means doing it without knowing what would break.`,
    detail,
    confirmLabel: 'Update Anyway',
    danger: true,
  });
  if (!ok) return;
  await runMcUpgrade(row, { ...ctx, force: true });
}

/** A refusal can carry its reasons (a version the mods can't follow): they are on err.data. */
const postJSON = (url, body) => request('POST', url, body, 'start that update');
