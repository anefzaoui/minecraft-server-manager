// Mods from a public Modrinth collection: paste its link, see what is in it and
// what of that fits, untick what isn't wanted, install the rest in one task.
// Used by a server's Mods tab (installs) and by the wizard's From Mods tab
// (adds to its selection).

import { toast } from './toast.js';
import { openModal } from './modal.js';
import { fieldError } from './forms.js';
import { withBusy } from './loading.js';
import { friendlyError } from './errors.js';
import { runTask } from './progress.js';
import { escapeHtml, fmtBytes } from './format.js';

/** What a server's collection is made of: `kind` is 'plugin' for one that runs plugins. */
const words = (kind) => (kind === 'plugin' ? ['plugin', 'Plugin'] : ['mod', 'Mod']);
const counted = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Does this pasted text point at a collection? */
export function isCollectionLink(text) {
  return /^(https?:\/\/)?(www\.)?modrinth\.com\/collection\//i.test(String(text || '').trim());
}

/**
 * Ask for the link, then show the collection. Options, passed on to showCollection:
 *   serverId            - install on this server
 *   kind                - what that server runs: 'mod' (as if left out) or 'plugin'
 *   target + onPick     - or judge for {loader, mc} and hand over the picked ones
 *                         ({items, deps}; returning false keeps the list open)
 */
export function openCollection(options) {
  const content = document.createElement('div');
  content.innerHTML = `
    <label class="label" for="mc-link">Collection link</label>
    <input class="input font-mono" id="mc-link" placeholder="https://modrinth.com/collection/…" autocomplete="off">
    <p class="help">Paste the link of a public Modrinth collection. You see what's in it first, and choose what to ${options.serverId ? 'install' : 'add'}.</p>`;
  const input = content.querySelector('input');
  const wrong = (message) => {
    fieldError(input, message);
    input.focus();
    return false;
  };
  const modal = openModal({
    title: 'Add Collection',
    content,
    submitOnEnter: true,
    actions: [
      { label: 'Cancel', kind: 'ghost' },
      {
        label: `Show ${words(options.kind)[1]}s`,
        kind: 'primary',
        busyLabel: 'Reading…',
        onClick: async () => {
          const collection = input.value.trim();
          if (!collection) return wrong('Paste the link of a collection first.');
          fieldError(input);
          return showCollection({ ...options, collection, replaces: () => modal.close(), onError: wrong });
        },
      },
    ],
  });
}

/**
 * Fetch one page of a collection and show it. Resolves false when that failed, after
 * saying why in a toast or through onError(message). replaces() closes the dialog this one takes over from, once there is
 * something to show, so the keyboard focus ends up in the new one.
 */
export async function showCollection(request) {
  const { replaces, onError, ...options } = request;
  const { serverId, target, collection, offset = 0 } = options;
  let preview;
  try {
    const res = await fetch(
      serverId ? `/api/servers/${serverId}/mods/collection/preview` : '/api/mods/collection/preview',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection, offset, ...(serverId ? {} : target) }),
      }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'read that collection' }));
    preview = data.preview;
  } catch (err) {
    const message = err instanceof TypeError ? friendlyError(err, { action: 'read that collection' }) : err.message;
    if (onError) onError(message);
    else toast(message, { kind: 'error', timeout: 9000 });
    return false;
  }
  replaces?.();
  renderCollection(options, preview);
  return true;
}

function icon(url) {
  return url
    ? `<img src="${escapeHtml(url)}" alt="" loading="lazy" class="size-9 shrink-0 rounded bg-inset object-cover" data-remove-on-error>`
    : '<span class="grid size-9 shrink-0 place-items-center rounded bg-inset text-ink-faint" aria-hidden="true">?</span>';
}

function rowHtml(item, { lead = '', sub = '', trail = '', tag = 'div' } = {}) {
  return `
    <${tag} class="flex items-center gap-2.5 rounded-md border border-line bg-raised p-2 text-sm">
      ${lead}${icon(item.iconUrl)}
      <span class="min-w-0 flex-1">
        <span class="block truncate font-medium" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
        ${sub ? `<span class="block text-xs text-ink-faint">${sub}</span>` : ''}
      </span>
      ${trail}
    </${tag}>`;
}

function section(title, rows, extra = '') {
  return `
    <section>
      <div class="mb-2 flex items-center gap-2"><h4 class="text-sm font-semibold">${title}</h4>${extra}</div>
      <div class="space-y-1.5">${rows.join('')}</div>
    </section>`;
}

/** Projects that can't be had, one box per reason: a big collection has dozens for the same one. */
function reasonsHtml(items) {
  const byReason = new Map();
  for (const i of items) byReason.set(i.reason, [...(byReason.get(i.reason) || []), i.name]);
  return [...byReason]
    .sort((a, b) => a[1].length - b[1].length)
    .map(
      ([reason, names]) => `
        <div class="rounded-md border border-line bg-raised p-2.5 text-sm">
          <div class="text-xs text-ink-soft">${escapeHtml(reason)}</div>
          <ul class="mt-1.5 flex flex-wrap gap-1.5">
            ${names.map((n) => `<li class="max-w-full truncate rounded-sm border border-line bg-inset px-2 py-0.5 text-xs" title="${escapeHtml(n)}">${escapeHtml(n)}</li>`).join('')}
          </ul>
        </div>`
    );
}

function renderCollection(options, preview) {
  const { serverId, onPick } = options;
  const [word, Word] = words(options.kind);
  const { items, deps, collection, offset, pageSize, label } = preview;
  const byState = (...states) => items.filter((i) => states.includes(i.state));
  const ready = byState('ready');
  const installed = byState('installed');
  /** What isn't coming along. One left out by itself does come when a picked one needs it. */
  const left = () => {
    const coming = new Set(needed().map((n) => n.item.projectId));
    return byState('blocked', 'unchecked').filter((i) => !coming.has(i.projectId));
  };
  // A needed one wins over the same project listed as "only for the player's game".
  const known = new Map([...items.map((i) => [i.projectId, i]), ...deps.map((d) => [d.projectId, d])]);
  const paged = collection.total > pageSize;
  const last = Math.min(offset + pageSize, collection.total);

  const content = document.createElement('div');
  content.className = 'space-y-5';
  content.innerHTML = `
    <div class="flex items-center gap-3">
      ${icon(collection.iconUrl)}
      <div class="min-w-0 flex-1 text-sm">
        <div class="font-semibold">${collection.total} ${collection.total === 1 ? 'project' : 'projects'}</div>
        <div class="text-xs text-ink-faint">Checked against ${escapeHtml(label)}.</div>
      </div>
    </div>
    ${
      paged
        ? `<div class="notice notice-info flex-wrap items-center gap-2 text-xs">
             <span class="min-w-0 flex-1">Showing ${offset + 1} to ${last}. A big collection goes ${pageSize} at a time, so ${serverId ? 'install' : 'add'} from this part before you go on.</span>
             ${offset > 0 ? `<button type="button" class="btn btn-sm" data-page="${Math.max(0, offset - pageSize)}">Previous ${pageSize}</button>` : ''}
             ${last < collection.total ? `<button type="button" class="btn btn-sm" data-page="${last}">Next ${Math.min(pageSize, collection.total - last)}</button>` : ''}
           </div>`
        : ''
    }
    ${
      ready.length
        ? section(
            serverId ? 'Ready to Install' : 'Ready to Add',
            ready.map((i) =>
              rowHtml(i, {
                tag: 'label',
                lead: `<input type="checkbox" class="msm-check shrink-0" data-pick="${escapeHtml(i.projectId)}" checked>`,
                sub: escapeHtml(i.version || ''),
                trail: i.kind === 'datapack' ? '<span class="badge shrink-0">datapack</span>' : '',
              })
            ),
            '<button type="button" class="btn btn-ghost btn-sm ml-auto" data-all>Untick All</button>'
          )
        : `<p class="notice notice-info text-sm">Nothing ${paged ? 'in this part ' : ''}is left to ${serverId ? 'install on this server' : 'add for this loader and version'}.</p>`
    }
    <div data-needed></div>
    <div data-left></div>
    ${
      installed.length
        ? section(
            'Already Installed',
            installed.map((i) =>
              rowHtml(i, {
                sub: i.off ? 'Turned off on this server.' : '',
                trail: '<span class="badge badge-ok shrink-0">Installed</span>',
              })
            )
          )
        : ''
    }`;

  const boxes = [...content.querySelectorAll('[data-pick]')];
  const picked = () => boxes.filter((b) => b.checked).map((b) => b.dataset.pick);
  /** What the picked ones need on top, with who needs it. */
  function needed() {
    const own = new Set(picked());
    const out = new Map(); // projectId -> Set of names
    const queue = [...own];
    const seen = new Set(own);
    while (queue.length) {
      const item = known.get(queue.shift());
      for (const id of (item && item.requires) || []) {
        const need = known.get(id);
        if (!need || need.state !== 'ready') continue;
        if (!own.has(id)) out.set(id, (out.get(id) || new Set()).add(item.name));
        if (!seen.has(id)) {
          seen.add(id);
          queue.push(id);
        }
      }
    }
    return [...out].map(([id, by]) => ({ item: known.get(id), by: [...by] }));
  }

  const modal = openModal({
    title: collection.name,
    content,
    size: 'lg',
    actions: ready.length
      ? [
          { label: 'Cancel', kind: 'ghost' },
          {
            label: 'Install',
            kind: 'primary',
            onClick: () => {
              const projects = picked();
              if (!projects.length) {
                toast(`Tick at least one ${word}.`, { kind: 'info' });
                return false;
              }
              if (onPick)
                return onPick({ items: projects.map((id) => known.get(id)), deps: needed().map((n) => n.item) });
              const notComing = left();
              modal.close();
              install({ ...options, collection: collection.id }, projects, {
                left: notComing,
                next: last < collection.total ? last : null,
              });
            },
          },
        ]
      : [{ label: 'Close', kind: 'ghost' }],
  });

  const neededEl = content.querySelector('[data-needed]');
  const leftEl = content.querySelector('[data-left]');
  const allBtn = content.querySelector('[data-all]');
  function refresh() {
    const extra = needed();
    const chosen = picked();
    neededEl.classList.toggle('hidden', !extra.length);
    neededEl.innerHTML = extra.length
      ? section(
          'Added Because Others Need Them',
          extra.map(({ item, by }) =>
            rowHtml(item, {
              sub: `${escapeHtml(item.version || '')}, needed by ${escapeHtml(by.slice(0, 3).join(', '))}${by.length > 3 ? ` and ${by.length - 3} more` : ''}`,
            })
          )
        )
      : '';
    const out = left();
    leftEl.classList.toggle('hidden', !out.length);
    leftEl.innerHTML = out.length ? section(serverId ? "Can't Be Installed" : "Can't Be Added", reasonsHtml(out)) : '';
    if (allBtn) allBtn.textContent = chosen.length ? 'Untick All' : 'Tick All';
    const go = ready.length && modal.el.querySelector('.btn-primary');
    if (!go) return;
    const all = [...chosen.map((id) => known.get(id)), ...extra.map((n) => n.item)];
    const size = all.reduce((sum, i) => sum + (i.size || 0), 0);
    go.textContent = `${serverId ? 'Install' : 'Add'} ${counted(all.length, Word)}${serverId && size ? ` (${fmtBytes(size)})` : ''}`;
    go.disabled = !chosen.length;
  }
  content.addEventListener('change', refresh);
  content.addEventListener('click', async (e) => {
    if (e.target.closest('[data-all]')) {
      const on = !picked().length;
      boxes.forEach((b) => (b.checked = on));
      refresh();
      return;
    }
    const pageBtn = e.target.closest('[data-page]');
    if (!pageBtn) return;
    await withBusy(pageBtn, 'Reading…', () =>
      showCollection({
        ...options,
        collection: collection.id,
        offset: Number(pageBtn.dataset.page),
        replaces: () => modal.close(),
      })
    );
  });
  refresh();
}

async function install(options, projects, { left, next }) {
  const { serverId, collection } = options;
  let report;
  try {
    report = await runTask({
      title: 'Installing the collection…',
      start: async () => {
        const res = await fetch(`/api/servers/${serverId}/mods/collection`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ collection, projects }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'start the install' }));
        return data.taskId;
      },
    });
  } catch (err) {
    if (!err.dismissed) toast(err.message, { kind: 'error', timeout: 9000 });
    return;
  }
  const failed = report.failed || [];
  const added = report.installed || [];
  const done = `${counted(added.length, words(options.kind)[0])} installed.${added.length ? ' Restart the server to load them.' : ''}`;
  if (!failed.length && !left.length && next === null) {
    toast(done);
    setTimeout(() => location.reload(), 900);
    return;
  }

  const content = document.createElement('div');
  content.className = 'space-y-5';
  const missing = [...failed, ...left];
  content.innerHTML = `
    <p class="notice ${failed.length ? 'notice-warn' : 'notice-ok'} text-sm">${escapeHtml(done)}</p>
    ${missing.length ? section('Not Installed', reasonsHtml(missing)) : ''}`;
  let goingOn = false;
  const modal = openModal({
    title: 'Collection Report',
    content,
    size: 'lg',
    actions: [
      ...(next !== null
        ? [
            {
              label: 'Go On with the Next Part',
              kind: 'default',
              onClick: () =>
                showCollection({
                  ...options,
                  offset: next,
                  replaces: () => {
                    goingOn = true;
                    modal.close();
                  },
                }),
            },
          ]
        : []),
      { label: 'Done', kind: 'primary' },
    ],
    // However it is closed, the list behind it is out of date now.
    onClose: () => {
      if (!goingOn) location.reload();
    },
  });
}
