// Modpacks page (U2): CurseForge + Modrinth pack browser, installed section
// with working Check/Upgrade, and the shared pack-details modal. The details
// modal (showPackDetails) is also imported by the wizard's From-modpack tab.
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { confirmDialog } from '../lib/confirm.js';
import { runTask } from '../lib/progress.js';
import { askAboutKeptFiles } from '../lib/keptFiles.js';
import { enhanceCards } from '../lib/cardList.js';
import { setBusy } from '../lib/loading.js';
import { openModal } from '../lib/modal.js';
import { escapeHtml } from '../lib/format.js';
import { changePackVersion } from '../lib/packVersion.js';

const PUZZLE_SVG =
  '<svg class="icon size-1/2" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15.39 4.39a1 1 0 0 0 1.68-.474 2.5 2.5 0 1 1 3.014 3.015 1 1 0 0 0-.474 1.68l1.683 1.682a2.414 2.414 0 0 1 0 3.414L19.61 15.39a1 1 0 0 1-1.68-.474 2.5 2.5 0 1 0-3.014 3.015 1 1 0 0 1 .474 1.68l-1.683 1.682a2.414 2.414 0 0 1-3.414 0L8.61 19.61a1 1 0 0 0-1.68.474 2.5 2.5 0 1 1-3.014-3.015 1 1 0 0 0 .474-1.68l-1.683-1.682a2.414 2.414 0 0 1 0-3.414L4.39 8.61a1 1 0 0 1 1.68.474 2.5 2.5 0 1 0 3.014-3.015 1 1 0 0 1-.474-1.68l1.683-1.682a2.414 2.414 0 0 1 3.414 0z"/></svg>';

/** The Modpacks page is open to viewers, who can't create servers. The wizard isn't. */
const mayCreate = () => document.getElementById('modpacks-page')?.dataset.canCreate !== undefined;

/** External pack icon with a puzzle-piece fallback (icons are third-party URLs). */
export function packIconHtml(iconUrl, size = 'size-10') {
  const shell = `class="relative grid ${size} shrink-0 place-items-center overflow-hidden rounded-md bg-inset text-ink-faint"`;
  if (!iconUrl) return `<span ${shell}>${PUZZLE_SVG}</span>`;
  return `<span ${shell}>${PUZZLE_SVG}<img src="${escapeHtml(iconUrl)}" alt="" loading="lazy" class="absolute inset-0 h-full w-full object-cover" data-remove-on-error></span>`;
}

export function formatDownloads(n) {
  if (!Number.isFinite(n)) return '';
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}k`;
  return String(n);
}

// ---- Shared pack-details modal ---------------------------------------------

/**
 * showPackDetails({ platform, ref }) for browsed packs, or
 * showPackDetails({ installedServerId }) for a server's pinned pack (adds the
 * pack-managed mod list + a link to the server). With `button`, that button shows
 * the wait; without one a small dialog does.
 */
export async function showPackDetails({ platform, ref, installedServerId, button = null } = {}) {
  const qs = installedServerId
    ? `serverId=${encodeURIComponent(installedServerId)}`
    : `platform=${encodeURIComponent(platform)}&ref=${encodeURIComponent(ref)}`;
  if (button?.disabled) return;
  const loading = button
    ? { close: setBusy(button) }
    : openModal({
        title: 'Loading pack details…',
        size: 'sm',
        content: '<p class="text-sm text-ink-faint">Asking the platform…</p>',
      });
  let pack;
  try {
    const res = await fetch(`/api/packs/details?${qs}`);
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'load the pack details' }));
    pack = data.pack;
  } catch (err) {
    loading.close();
    toast(err.message, { kind: 'error', timeout: 9000 });
    return;
  }
  loading.close();
  renderPackDetails(pack);
}

function renderPackDetails(pack) {
  const content = document.createElement('div');
  content.className = 'space-y-4 text-sm';

  const meta = [];
  if (pack.author) meta.push(`by ${escapeHtml(pack.author)}`);
  if (Number.isFinite(pack.downloads)) meta.push(`${formatDownloads(pack.downloads)} downloads`);
  if (pack.mcVersion) meta.push(`Minecraft ${escapeHtml(pack.mcVersion)}`);
  if (pack.loaders && pack.loaders.length) meta.push(escapeHtml(pack.loaders.join(', ')));

  content.innerHTML = `
    <div class="flex items-center gap-3">
      ${packIconHtml(pack.iconUrl, 'size-14')}
      <div class="min-w-0 flex-1">
        <div class="truncate text-base font-semibold">${escapeHtml(pack.name)}</div>
        <div class="text-xs text-ink-faint">
          <span class="badge">${pack.platform === 'curseforge' ? 'CurseForge' : 'Modrinth'}</span>
          ${meta.length ? `<span class="ml-1">${meta.join(' · ')}</span>` : ''}
        </div>
        ${pack.installed ? `<div class="mt-1 text-xs text-ok">Installed on ${escapeHtml(pack.installed.serverName)}, pinned to ${escapeHtml(pack.installed.versionName)}</div>` : ''}
      </div>
    </div>
    <div data-desc class="max-h-72 overflow-y-auto rounded-md border border-line bg-inset p-4 text-sm leading-relaxed"></div>
    <div>
      <label class="label" for="pd-version">Version to pin</label>
      <select class="input" id="pd-version" data-label="Pack version"></select>
      <p class="help">Installs are always pinned to this exact version, so a restart can never silently upgrade the pack.</p>
    </div>
    <div data-mods class="hidden">
      <div class="label" data-mods-title>Pack contents</div>
      <div data-mods-list class="max-h-56 overflow-y-auto rounded-md border border-line"></div>
    </div>`;

  // Description arrives sanitized server-side (sanitize-html); constrain images.
  const descEl = content.querySelector('[data-desc]');
  descEl.innerHTML = pack.description || '<span class="text-ink-faint">No description provided.</span>';
  descEl.querySelectorAll('img').forEach((img) => {
    img.loading = 'lazy';
    img.style.maxWidth = '100%';
    img.style.height = 'auto';
    img.style.borderRadius = '4px';
  });
  descEl.querySelectorAll('a').forEach((a) => {
    a.className = 'text-link hover:underline';
  });
  descEl.querySelectorAll('p, ul, ol, pre, blockquote, h1, h2, h3, h4').forEach((el) => {
    el.style.margin = '0 0 .6em';
  });

  const versionSel = content.querySelector('#pd-version');
  for (const v of pack.versions || []) {
    const opt = document.createElement('option');
    opt.value = v.id;
    opt.textContent = `${v.name}${v.type && v.type !== 'release' ? ` (${v.type})` : ''}`;
    if (v.date) opt.dataset.desc = String(v.date).slice(0, 10);
    versionSel.appendChild(opt);
  }
  versionSel.value =
    (pack.installed && pack.installed.versionId) ||
    pack.defaultVersionId ||
    ((pack.versions || [])[0] && pack.versions[0].id) ||
    '';

  const actions = [
    mayCreate() && {
      label: 'Create Server with This Pack',
      kind: 'primary',
      onClick: () => {
        const v = versionSel.value ? `&version=${encodeURIComponent(versionSel.value)}` : '';
        location.href = `/servers/new?pack=${encodeURIComponent(`${pack.platform}:${pack.ref}`)}${v}`;
      },
    },
  ];
  if (pack.installed) {
    actions.unshift({
      label: 'Open Server',
      kind: 'default',
      onClick: () => {
        location.href = `/servers/${pack.installed.serverId}`;
      },
    });
    if (pack.installed.canChangeVersion) {
      // Same dropdown, applied to the server that runs this pack: the shared
      // picker confirms (and refuses older-Minecraft versions) from here on.
      actions.splice(1, 0, {
        label: 'Switch to This Version',
        kind: 'default',
        onClick: () => {
          if (versionSel.value === String(pack.installed.versionId)) {
            toast(`${pack.installed.serverName} already runs this version.`, { kind: 'warn' });
            return false;
          }
          const { serverId, serverName } = pack.installed;
          const versionId = versionSel.value;
          // After this modal closes, so the picker's dialogs stack cleanly.
          setTimeout(() => changePackVersion({ serverId, serverName, versionId }), 0);
        },
      });
    }
  }

  openModal({ title: pack.name, size: 'lg', content, actions: actions.filter(Boolean) });

  if (pack.installed) loadInstalledMods(content, pack.installed.serverId);
}

async function loadInstalledMods(content, serverId) {
  const wrap = content.querySelector('[data-mods]');
  const list = content.querySelector('[data-mods-list]');
  const title = content.querySelector('[data-mods-title]');
  wrap.classList.remove('hidden');
  list.innerHTML = '<div class="p-3 text-center text-xs text-ink-faint">Reading installed pack content…</div>';
  try {
    const res = await fetch(`/api/servers/${serverId}/pack/mods`);
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'list the pack contents' }));
    if (!data.mods.length) {
      list.innerHTML =
        '<div class="p-3 text-center text-xs text-ink-faint">No pack-managed files on disk yet. They appear after the first start finishes installing the pack.</div>';
      return;
    }
    title.textContent = `Pack contents (${data.mods.length} pack-managed file${data.mods.length === 1 ? '' : 's'})`;
    list.innerHTML = data.mods
      .map(
        (m) => `
      <div class="flex items-center gap-2.5 border-b border-line px-2.5 py-1.5 text-sm last:border-b-0">
        <span class="min-w-0 flex-1">
          <span class="block truncate font-medium">${escapeHtml(m.name)}</span>
          <span class="block truncate font-mono text-[11px] text-ink-faint">${escapeHtml(m.file)}</span>
        </span>
        ${m.version ? `<span class="shrink-0 font-mono text-xs text-ink-faint">${escapeHtml(m.version)}</span>` : ''}
        ${m.enabled ? '' : '<span class="badge shrink-0">disabled</span>'}
      </div>`
      )
      .join('');
  } catch (err) {
    list.innerHTML = `<div class="p-3 text-center text-xs text-danger">${escapeHtml(err.message)}</div>`;
  }
}

// ---- Page wiring (only on /modpacks) ----------------------------------------

const page = document.getElementById('modpacks-page');
if (page) initPage();

function initPage() {
  const q = document.getElementById('packs-q');
  const platformsEl = document.getElementById('packs-platforms');
  const resultsWrap = document.getElementById('packs-results-wrap');
  const resultsEl = document.getElementById('packs-results');
  let platform = 'modrinth';
  const popularWrap = document.getElementById('packs-popular-wrap');
  const popularEl = document.getElementById('packs-popular');
  let lastResults = [];
  let popularShown = [];
  const popularLists = new Map(); // platform -> packs, for this visit

  enhanceCards(page.querySelector('[data-cards]'));

  platformsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-platform]');
    if (!btn) return;
    platform = btn.dataset.platform;
    for (const b of platformsEl.querySelectorAll('[data-platform]')) {
      b.setAttribute('aria-pressed', String(b === btn));
    }
    if (q.value.trim()) search();
    else showPopular();
  });

  let timer;
  q.addEventListener('input', () => {
    clearTimeout(timer);
    if (!q.value.trim()) {
      resultsWrap.classList.add('hidden');
      resultsEl.innerHTML = '';
      searchSeq += 1; // an answer still on its way is for a search that is gone
      showPopular();
      return;
    }
    timer = setTimeout(search, 350);
  });
  q.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !q.value.trim()) return;
    clearTimeout(timer);
    search();
  });

  let searchSeq = 0; // slow earlier responses must not repaint over newer ones

  /** Nothing typed: the platform's most downloaded packs. Without an answer the page stays as it is. */
  async function showPopular() {
    const from = platform;
    const stillWanted = () => from === platform && !q.value.trim();
    if (!popularLists.has(from)) {
      popularWrap.classList.add('hidden');
      try {
        const data = await fetch(`/api/packs/popular?platform=${from}`).then((r) => r.json());
        if (data.ok && data.results.length) popularLists.set(from, data.results);
      } catch {
        /* the panel is out of reach: searching will say so */
      }
    }
    if (!stillWanted()) return;
    popularShown = popularLists.get(from) || [];
    popularWrap.classList.toggle('hidden', !popularShown.length);
    document.getElementById('packs-popular-title').textContent =
      `Popular on ${from === 'curseforge' ? 'CurseForge' : 'Modrinth'}`;
    popularEl.innerHTML = popularShown.map(packCard).join('');
  }

  async function search() {
    const term = q.value.trim();
    if (!term) return;
    const seq = ++searchSeq;
    popularWrap.classList.add('hidden');
    resultsWrap.classList.remove('hidden');
    // Skeleton cards matching the grid, not a lone text card.
    resultsEl.innerHTML = Array.from(
      { length: 3 },
      () =>
        `<div class="card animate-pulse p-4" aria-hidden="true">
          <div class="flex items-center gap-3"><div class="size-10 rounded-md bg-inset"></div>
          <div class="flex-1 space-y-2"><div class="h-3 w-2/3 rounded bg-inset"></div><div class="h-2.5 w-1/2 rounded bg-inset"></div></div></div>
        </div>`
    ).join('');
    try {
      const res = await fetch(`/api/packs/search?q=${encodeURIComponent(term)}&platform=${platform}`);
      const data = await res.json();
      if (seq !== searchSeq) return;
      if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'search for modpacks' }));
      lastResults = data.results;
      renderResults();
    } catch (err) {
      if (seq !== searchSeq) return;
      resultsEl.innerHTML = `<div class="card p-4 text-sm text-danger">${escapeHtml(err.message)}${platform === 'curseforge' ? ' <a href="/settings" class="text-link hover:underline">Check your API keys.</a>' : ''}</div>`;
    }
  }

  function renderResults() {
    if (!lastResults.length) {
      resultsEl.innerHTML =
        '<div class="card p-4 text-sm text-ink-faint md:col-span-full">No modpacks found. Try another name, or the other platform.</div>';
      return;
    }
    // Both platforms return a capped page - say what's shown, never imply "all".
    const heading = resultsWrap.querySelector('h3');
    if (heading) heading.textContent = `Search Results (${lastResults.length})`;
    resultsEl.innerHTML = lastResults.map(packCard).join('');
  }

  function packCard(p, i) {
    return `
      <div class="card flex flex-col p-4">
        <div class="flex items-center gap-3">
          ${packIconHtml(p.iconUrl, 'size-10')}
          <div class="min-w-0 flex-1">
            <div class="truncate font-semibold" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</div>
            <div class="text-xs text-ink-faint">${formatDownloads(p.downloads)} downloads</div>
          </div>
        </div>
        <p class="mt-2 line-clamp-2 flex-1 text-xs text-ink-faint">${escapeHtml(p.description || '')}</p>
        <div class="mt-3 flex gap-2 border-t border-line pt-3">
          <button type="button" class="btn btn-ghost btn-sm" data-details="${i}" aria-label="Details of ${escapeHtml(p.name)}">Details</button>
          ${mayCreate() ? `<button type="button" class="btn btn-sm ml-auto" data-create="${i}" aria-label="Create a server with ${escapeHtml(p.name)}">Create a Server</button>` : ''}
        </div>
      </div>`;
  }

  const onCardClick = (list) => (e) => {
    const detailsBtn = e.target.closest('[data-details]');
    if (detailsBtn) {
      const p = list()[Number(detailsBtn.dataset.details)];
      if (p) showPackDetails({ platform: p.platform, ref: p.ref, button: detailsBtn });
      return;
    }
    const createBtn = e.target.closest('[data-create]');
    if (createBtn) {
      const p = list()[Number(createBtn.dataset.create)];
      if (p) location.href = `/servers/new?pack=${encodeURIComponent(`${p.platform}:${p.ref}`)}`;
    }
  };
  resultsEl.addEventListener(
    'click',
    onCardClick(() => lastResults)
  );
  popularEl.addEventListener(
    'click',
    onCardClick(() => popularShown)
  );
  showPopular();

  // Installed cards: card click → details modal; Check/Upgrade buttons are real.
  document.getElementById('packs-installed')?.addEventListener('click', async (e) => {
    const card = e.target.closest('[data-pack-card]');
    if (!card) return;
    const { serverId, serverName, packName, current, latest, versionId } = card.dataset;

    if (e.target.closest('[data-pack-versions]')) {
      changePackVersion({ serverId, serverName });
      return;
    }

    if (e.target.closest('[data-pack-check]')) {
      try {
        const result = await runTask({
          title: `Checking ${packName} for updates…`,
          start: async () => (await postJSON(`/api/servers/${serverId}/updates/check`, {})).taskId,
        });
        const n = result && result.findings ? result.findings.length : 0;
        toast(n ? `${n} ${n === 1 ? 'update' : 'updates'} available for ${serverName}.` : `${packName} is up to date.`);
        if (n) setTimeout(() => location.reload(), 900);
      } catch (err) {
        if (err.dismissed) return; // progress hidden - the task tray takes over
        toast(err.message || 'The update check could not be completed. Please try again.', {
          kind: 'error',
          timeout: 9000,
        });
      }
      return;
    }

    if (e.target.closest('[data-pack-upgrade]')) {
      let kept = { usePackFiles: [], note: '' };
      if (versionId) {
        try {
          kept = await askAboutKeptFiles({ serverId, versionId, versionName: latest });
        } catch (err) {
          toast(err.message, { kind: 'error', timeout: 9000 });
          return;
        }
        if (!kept) return;
      }
      const ok = await confirmDialog({
        title: `Upgrade ${packName}?`,
        message: `${serverName} moves from ${current} to ${latest}. The panel takes an automatic backup first, applies the new version, and starts the server back up, watching that it comes back healthy.`,
        detail:
          `Your custom mods are preserved, and you can roll back with one click from the Updates page if it does not come up. The server is briefly offline during the swap. ${kept.note}`.trim(),
        confirmLabel: 'Upgrade Now',
      });
      if (!ok) return;
      try {
        const result = await runTask({
          title: `Upgrading ${packName} on ${serverName}…`,
          // Post the exact version the card showed as "latest" (belt and braces -
          // the server independently re-resolves and honours the pin's channel;
          // this just makes the request name what the user actually confirmed).
          start: async () =>
            (
              await postJSON(
                `/api/servers/${serverId}/pack/upgrade`,
                versionId ? { versionId, usePackFiles: kept.usePackFiles } : {}
              )
            ).taskId,
        });
        if (result && result.ok === false) {
          toast(
            `The upgrade failed: ${result.error || 'the server did not come back healthy'}. You can roll back from the Updates page.`,
            { kind: 'error', timeout: 12000 }
          );
          return;
        }
        toast(`Upgraded: ${result.from} → ${result.to}.`);
        setTimeout(() => location.reload(), 900);
      } catch (err) {
        if (err.dismissed) return; // progress hidden - the task tray takes over
        toast(err.message || 'The upgrade could not be completed. Please try again.', {
          kind: 'error',
          timeout: 12000,
        });
      }
      return;
    }

    // Anywhere else on the card (but not a link) → details modal.
    if (e.target.closest('a')) return;
    showPackDetails({ installedServerId: serverId, button: card.querySelector('[data-pack-details]') });
  });
}

async function postJSON(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || friendlyError(res, { action: 'start that task' }));
  return data;
}
