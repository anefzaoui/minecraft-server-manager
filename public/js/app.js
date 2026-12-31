// Minecraft Server Manager client entry. Shared behaviors live in ./lib/* - every page gets
// the same modals, tooltips, toasts, dropdowns, and custom selects.

import { toast } from './lib/toast.js';
import { friendlyError } from './lib/errors.js';
import { openModal } from './lib/modal.js';
import { confirmDialog } from './lib/confirm.js';
import { playingNow, powerQuestion } from './lib/playing.js';
import { enhanceAll } from './lib/select.js';
import { flashDone, setBusy, withBusy } from './lib/loading.js';
import { formatDateTime, timeAgo } from './lib/datetime.js';
import { escapeHtml } from './lib/format.js';
import { fieldError } from './lib/forms.js';
import { focusables, lockScroll, pushLayer } from './lib/overlay.js';
import { onAdded } from './lib/added.js';
import './lib/tooltip.js';
import './lib/dropdown.js';
import './lib/combobox.js';
import './lib/taskTray.js';
import './lib/seg.js';
import './lib/twoFactor.js';
import './lib/avatar.js';

// Expose for inline handlers and future page scripts.
window.CD = { toast, openModal, confirmDialog, setBusy, withBusy };

// ---- Custom selects everywhere ----
enhanceAll();

// ---- Loaded only where a page has them ----
onAdded('table[data-table]', (table) => {
  if (table.dataset.dtState) return;
  table.dataset.dtState = 'loading';
  import('./lib/dataTable.js')
    .then(({ enhanceTable }) => enhanceTable(table))
    .catch((err) => {
      // It stays the full table the server sent, and its own buttons stay in reach.
      table.dataset.dtState = 'plain';
      document.querySelector(`[data-table-tools="${CSS.escape(table.dataset.table)}"]`)?.classList.remove('hidden');
      throw err;
    });
});
document.addEventListener('click', async (e) => {
  const trigger = e.target.closest('[data-lightbox]');
  if (!trigger || e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey) return;
  e.preventDefault();
  const { openLightbox, seriesOf } = await import('./lib/lightbox.js');
  const { items, index } = seriesOf(trigger);
  openLightbox(items, index);
});

// ---- Icon fallback: replaces per-image inline onerror="" attributes (which
// script-src's CSP nonce doesn't cover) with one delegated listener. `error`
// doesn't bubble, so this has to listen on the capture phase. ----
document.addEventListener(
  'error',
  (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement)) return;

    // Layered over a placeholder: just drop the image so the placeholder shows.
    if (img.dataset.removeOnError !== undefined) {
      img.remove();
      return;
    }

    const fallback = img.dataset.fallbackIcon;
    if (fallback && img.src !== new URL(fallback, location.href).href) {
      img.src = fallback;
      return;
    }

    // Mod-list icons have no fallback URL - swap in the server-rendered puzzle
    // placeholder template so a dead /library/icons path never shows a
    // broken-image glyph. Guarded so it can't loop.
    if (img.dataset.modIcon !== undefined && !img.dataset.iconFailed) {
      img.dataset.iconFailed = '1';
      const tpl = document.getElementById('mod-icon-fallback');
      if (tpl && tpl.content.firstElementChild) {
        img.replaceWith(tpl.content.firstElementChild.cloneNode(true));
      } else {
        img.remove();
      }
    }
  },
  true
);

// ---- Timestamps: raw UTC DB strings → the panel's timezone + locale ----
// Views render <span data-ts="…">raw</span> (absolute) or data-ts-ago
// (relative); the raw value stays as the no-JS fallback and the hover title.
for (const el of document.querySelectorAll('[data-ts], [data-ts-ago]')) {
  const raw = el.dataset.ts || el.dataset.tsAgo;
  const pretty = el.dataset.ts ? formatDateTime(raw) : timeAgo(raw);
  if (pretty) {
    el.title = formatDateTime(raw);
    el.textContent = pretty;
  }
}

// ---- Theme toggle (persisted; applied pre-paint by the inline layout script) ----
(() => {
  const btn = document.getElementById('theme-toggle');
  const sync = () => {
    const theme = document.documentElement.dataset.theme;
    document.querySelectorAll('[data-theme-icon]').forEach((el) => {
      el.classList.toggle('hidden', el.dataset.themeIcon !== theme);
    });
  };
  btn?.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem('msm-theme', next);
    } catch {}
    sync();
  });
  sync();
})();

// ---- Tab strips ----
// On a phone a strip is wider than the screen: bring the open page's tab into view,
// so Backups doesn't look like Overview. Sets the position instead of scrollIntoView,
// which would move the page as well.
for (const strip of document.querySelectorAll('[data-tab-strip]')) {
  const open = strip.querySelector('[aria-current]');
  if (!open || strip.scrollWidth <= strip.clientWidth) continue;
  const [s, o] = [strip.getBoundingClientRect(), open.getBoundingClientRect()];
  strip.scrollLeft += o.left - s.left - (s.width - o.width) / 2;
}

// ---- Mobile sidebar ----
// A real drawer: locks body scroll, traps Tab inside the panel, moves focus in
// on open and back to the toggle on close, and force-closes (clearing the
// translate) when the viewport grows past the lg breakpoint where the sidebar
// becomes a static column.
(() => {
  const sidebar = document.getElementById('sidebar');
  const backdrop = document.getElementById('sidebar-backdrop');
  const toggle = document.getElementById('sidebar-toggle');
  if (!sidebar || !toggle) return;

  const desktop = window.matchMedia('(min-width: 1024px)');
  const isOpen = () => !sidebar.classList.contains('-translate-x-full');

  let release = null; // takes the overlay state back: the scroll lock and the focus trap

  function open() {
    sidebar.classList.remove('-translate-x-full');
    backdrop.classList.remove('hidden');
    toggle.setAttribute('aria-expanded', 'true');
    // Only lock scroll / trap focus while it's an overlay (below lg).
    if (!desktop.matches && !release) {
      const unlock = lockScroll();
      const pop = pushLayer({ el: sidebar, trap: true, onEscape: close });
      release = () => {
        unlock();
        pop();
        release = null;
      };
      focusables(sidebar)[0]?.focus();
    }
  }

  function close() {
    if (!isOpen()) return;
    sidebar.classList.add('-translate-x-full');
    backdrop.classList.add('hidden');
    toggle.setAttribute('aria-expanded', 'false');
    release?.();
    toggle.focus();
  }

  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', 'sidebar');
  toggle.addEventListener('click', () => (isOpen() ? close() : open()));
  backdrop.addEventListener('click', close);

  // Crossing into desktop: the panel is a static column again - drop the
  // overlay state so a drawer left "open" doesn't keep the body scroll-locked.
  desktop.addEventListener('change', (e) => {
    if (e.matches) {
      sidebar.classList.remove('-translate-x-full');
      backdrop.classList.add('hidden');
      release?.();
      toggle.setAttribute('aria-expanded', 'false');
    } else {
      sidebar.classList.add('-translate-x-full');
    }
  });
})();

// ---- World-controls rail: static open panel at xl, collapsible below ----
// The <details> ships closed (good on a phone - it's ~70 chips); at xl it must
// always be open and lose its disclosure row so it reads as the sticky rail it
// used to be.
(() => {
  const rail = document.getElementById('wc-rail');
  if (!rail || rail.tagName !== 'DETAILS') return;
  const wide = window.matchMedia('(min-width: 1280px)'); // Tailwind xl
  const sync = () => {
    rail.open = wide.matches;
  };
  sync();
  wide.addEventListener('change', sync);
})();

// ---- Dashboard: live text filter over server cards ----
(() => {
  const input = document.getElementById('server-filter');
  const grid = document.getElementById('server-grid');
  if (!input || !grid) return;
  input.addEventListener('input', () => {
    const words = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    // Match against data-filter (name/flavor/version/tags) - matching the full
    // card text made "cpu" or "memory" match every card via the stat labels.
    grid.querySelectorAll('[data-filter]').forEach((card) => {
      // The status is read off the card: it changes while the page is open.
      const status = card.querySelector('.status-dot')?.parentElement.textContent || '';
      const text = `${card.dataset.filter || ''} ${status}`.toLowerCase();
      const hide = !words.every((w) => text.includes(w));
      card.hidden = hide; // not the class: a row of the list view is `flex`
      if (!hide) shown += 1;
    });
    let empty = grid.querySelector('[data-filter-empty]');
    if (words.length && !shown) {
      if (!empty) {
        empty = document.createElement('p');
        empty.dataset.filterEmpty = '';
        empty.className = 'col-span-full py-6 text-center text-sm text-ink-faint';
        grid.appendChild(empty);
      }
      empty.textContent = `No servers match "${input.value.trim()}".`;
    } else if (empty) {
      empty.remove();
    }
  });
})();

// (Plain form posts can't be sent twice: lib/forms.js sees to it.)
// (Console behavior lives in pages/console.js - no bindings here.)

// ---- Range sliders: live value readout ----
document.querySelectorAll('input[type="range"][data-out]').forEach((range) => {
  const out = document.getElementById(range.dataset.out);
  if (!out) return;
  const unit = range.dataset.unit || '';
  const render = () => {
    out.textContent = range.value === '0' && range.dataset.zero ? range.dataset.zero : `${range.value}${unit}`;
  };
  range.addEventListener('input', render);
  render();
});

// ---- Real server lifecycle actions ----
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-server-action]');
  if (!btn) return;
  const action = btn.dataset.serverAction;
  const id = btn.dataset.serverId;
  const name = btn.dataset.serverName || 'server';

  if (action === 'delete') {
    const ok = await confirmDelete({ name, id });
    if (!ok) return;
    const restore = setBusy(btn, 'Deleting…');
    const params = [
      `deleteFiles=${ok.deleteFiles}`,
      `deleteBackups=${ok.deleteBackups}`,
      `keepPlayerStats=${ok.keepPlayerStats}`,
    ];
    const res = await api(`/api/servers/${id}?${params.join('&')}`, 'DELETE');
    if (res.ok) {
      toast('Server deleted.');
      location.href = '/';
    } else {
      restore();
    }
    return;
  }

  const labels = {
    start: 'Starting…',
    stop: 'Stopping…',
    restart: 'Restarting…',
    kill: 'Force stopping…',
    recreate: 'Rebuilding…',
  };
  // Whoever is playing would be thrown out: ask then, and say how many. An empty server just does it.
  if (action !== 'start') {
    if ('asking' in btn.dataset) return;
    btn.dataset.asking = '';
    const question = powerQuestion(action, name, await playingNow(id));
    const ok = !question || (await confirmDialog(question));
    delete btn.dataset.asking;
    if (!ok) return;
  }
  // Spinner + label on the clicked control; freeze every other lifecycle
  // button for this server so Start/Stop can't be raced.
  const card = btn.closest('[data-server-card]'); // a row of the list, which has room for the spinner only
  const restore = setBusy(btn, card ? '' : labels[action]);
  const siblings = [...document.querySelectorAll(`[data-server-action][data-server-id="${id}"]`)].filter(
    (b) => b !== btn
  );
  siblings.forEach((b) => {
    b.disabled = true;
  });
  if (action === 'stop' && !('serverAsleep' in btn.dataset))
    toast('Stopping. The world saves first…', { kind: 'info' });
  const res = await api(`/api/servers/${id}/${action}`, 'POST');
  if (res.ok) {
    const done = {
      start: 'started',
      stop: 'stopped',
      restart: 'restarted',
      kill: 'force stopped',
      recreate: 'rebuilt',
    };
    toast(`${name} ${done[action] || 'updated'}.`);
    if (!card) return setTimeout(() => location.reload(), 800); // spinner stays until the reload lands
  }
  restore();
  siblings.forEach((b) => {
    b.disabled = false;
  });
  if (card) document.dispatchEvent(new CustomEvent('msm:server-changed', { detail: { btn } }));
});

async function api(url, method = 'GET', body) {
  try {
    const res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      toast(data.error || friendlyError(res), { kind: 'error', timeout: 8000 });
      return { ok: false, data };
    }
    return { ok: true, data };
  } catch {
    toast(friendlyError(), { kind: 'error' });
    return { ok: false };
  }
}
window.CD.api = api;

// ---- Delete confirmation: requires typing the server name. Files and backups
// are KEPT on disk by default; a danger checkbox opts in to permanently
// deleting them. Resolves to falsy when cancelled, or { deleteFiles, deleteBackups, keepPlayerStats }. ----
function confirmDelete({ name }) {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };

    const content = document.createElement('div');
    content.className = 'space-y-3 text-sm';

    const p = document.createElement('p');
    p.textContent =
      'This removes the server from the panel. Its files and backups stay on disk, unless you tick them here.';
    content.appendChild(p);

    const keepWrap = document.createElement('label');
    keepWrap.className = 'flex cursor-pointer items-start gap-2 rounded-md border border-line bg-inset p-2.5';
    const keepInput = document.createElement('input');
    keepInput.type = 'checkbox';
    keepInput.className = 'msm-check mt-0.5 shrink-0';
    keepInput.checked = true;
    const keepText = document.createElement('span');
    const keepTitle = document.createElement('span');
    keepTitle.className = 'block font-semibold';
    keepTitle.textContent = 'Keep Player Stats';
    const keepHelp = document.createElement('span');
    keepHelp.className = 'block text-sm text-ink-soft';
    keepHelp.textContent = 'Play time and player stats stay on the Analytics page after the server is gone.';
    keepText.append(keepTitle, keepHelp);
    keepWrap.append(keepInput, keepText);
    content.appendChild(keepWrap);

    // Two separate choices: keeping the backups of a server whose files go is common.
    const tick = (text) => {
      const box = document.createElement('label');
      box.className = 'flex cursor-pointer items-start gap-2 rounded-md border border-danger/40 bg-red-500/10 p-2.5';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.className = 'msm-check mt-0.5 shrink-0';
      const span = document.createElement('span');
      span.textContent = text;
      box.append(input, span);
      content.appendChild(box);
      return input;
    };
    const delFiles = tick('Also delete its files (world, mods, and configs) for good.');
    const delBackups = tick('Also delete its backups for good.');

    const wrap = document.createElement('div');
    const label = document.createElement('label');
    label.className = 'label';
    label.innerHTML = `Type <b class="font-mono">${escapeHtml(name)}</b> to confirm`;
    const input = document.createElement('input');
    input.className = 'input mt-1 font-mono';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.dataset.noGuard = '';
    label.append(input); // the label names the field
    wrap.append(label);
    const mismatch = () => {
      fieldError(input, "That name doesn't match.");
      input.focus();
    };
    content.appendChild(wrap);

    const modal = openModal({
      title: `Delete ${name}?`,
      content,
      size: 'sm',
      onClose: () => settle(null),
      actions: [
        { label: 'Cancel', kind: 'ghost', onClick: () => settle(null) },
        {
          label: 'Delete Server',
          kind: 'danger',
          onClick: () => {
            if (input.value !== name) {
              mismatch();
              return false;
            }
            settle({
              deleteFiles: delFiles.checked,
              deleteBackups: delBackups.checked,
              keepPlayerStats: keepInput.checked,
            });
          },
        },
      ],
    });

    const confirmBtn = modal.el.querySelector('.btn-danger');
    confirmBtn.disabled = true;
    input.addEventListener('input', () => {
      confirmBtn.disabled = input.value !== name;
    });
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      if (confirmBtn.disabled) {
        mismatch();
        return;
      }
      confirmBtn.click();
    });
  });
}

// ---- Copy-to-clipboard: [data-copy="text"] or [data-copy-from="#selector"] ----
// Robust across contexts: the async Clipboard API only works on HTTPS/localhost,
// so over plain HTTP (LAN/IP) we fall back to execCommand, then to a prompt the
// user can copy from by hand - which also covers a <select> source that can't be
// selected in place. Returns true only when the copy landed programmatically.
async function copyText(value) {
  const text = String(value ?? '').trim();
  if (!text) return false;
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through to the legacy path */
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-1000px;left:0;opacity:0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (ok) return true;
  } catch {
    /* fall through to the manual prompt */
  }
  // Last resort - a small modal with the value selected, ready for Ctrl/Cmd+C
  // (no native browser chrome; the modal core exists to avoid exactly that).
  const input = document.createElement('input');
  input.className = 'input font-mono';
  input.readOnly = true;
  input.value = text;
  input.addEventListener('focus', () => input.select());
  const wrap = document.createElement('div');
  wrap.className = 'space-y-2';
  const help = document.createElement('p');
  help.className = 'text-xs text-ink-faint';
  help.textContent = 'Automatic copy is not available here. Press Ctrl/Cmd+C to copy the selected value.';
  wrap.append(input, help);
  openModal({ title: 'Copy Manually', content: wrap, size: 'sm' });
  input.select();
  return false;
}
window.CD.copyText = copyText;

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-copy], [data-copy-from]');
  if (!el) return;
  let value = el.dataset.copy;
  if (el.dataset.copyFrom) {
    const src = document.querySelector(el.dataset.copyFrom);
    value = src ? (src.value ?? src.textContent) : '';
  }
  if (!value) value = el.value || el.textContent;
  if (!(await copyText(value))) return;
  if (el.querySelector('svg')) flashDone(el);
  toast('Copied to clipboard.');
});

// ---- Boot-phase hydration: keep status-detail chips live on any page ----
// Also broadcasts each fetch as `msm:servers-live` so other page scripts
// (e.g. the dashboard's card stats) can piggyback on this poll instead of
// running their own redundant interval against the same endpoint.
(() => {
  const els = () => document.querySelectorAll('[data-status-detail]');
  if (!els().length) return;
  async function tick() {
    try {
      const res = await fetch('/api/servers/live');
      const data = await res.json();
      if (data.ok) {
        for (const el of els()) {
          const live = data.servers[el.dataset.statusDetail];
          const phase = live && live.phase;
          el.textContent = phase || '';
          el.title = phase || ''; // truncated chips stay readable on hover
          el.classList.toggle('hidden', !phase);
        }
        document.dispatchEvent(new CustomEvent('msm:servers-live', { detail: data }));
      }
    } catch {
      /* transient */
    }
    setTimeout(tick, 8000);
  }
  setTimeout(tick, 8000);
})();
