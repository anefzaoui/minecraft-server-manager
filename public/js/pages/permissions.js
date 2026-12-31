// Permissions page: the users × servers matrix. Each cell opens a modal of
// capability toggles; saving PUTs the grant (or null = role default).
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { openModal } from '../lib/modal.js';

const page = document.getElementById('permissions-page');
if (page) init();

function init() {
  const capabilities = JSON.parse(document.getElementById('permissions-capabilities').textContent);
  const labelOf = Object.fromEntries(capabilities.map((c) => [c.key, c.label]));

  for (const cell of page.querySelectorAll('[data-perm-cell]')) renderCell(cell);
  let wanted = ''; // what the box above the table looks for
  const finds = (name) => name.toLowerCase().includes(wanted);
  for (const row of page.querySelectorAll('tr[data-user-id]')) renderRow(row);

  const find = document.getElementById('perm-servers');
  const found = document.getElementById('perm-servers-found');
  const everyServer = found?.textContent;
  find?.addEventListener('input', () => {
    wanted = find.value.trim().toLowerCase();
    let shown = 0;
    for (const th of page.querySelectorAll('#permissions-table th[data-col^="s-"]')) {
      const on = finds(th.querySelector('[title]').title);
      th.classList.toggle('hidden', !on);
      if (on) shown += 1;
    }
    for (const row of page.querySelectorAll('tr[data-user-id]')) renderRow(row);
    if (!wanted) found.textContent = everyServer;
    else if (!shown) found.textContent = `No server is called "${find.value.trim()}".`;
    else found.textContent = `${shown} ${shown === 1 ? 'server' : 'servers'} found`;
  });

  page.addEventListener('click', (e) => {
    const cell = e.target.closest('[data-perm-cell]');
    if (cell) openEditor(cell);
    const more = e.target.closest('[data-perm-more]');
    if (more) {
      more.setAttribute('aria-expanded', String(more.getAttribute('aria-expanded') !== 'true'));
      renderRow(more.closest('tr'));
    }
  });

  function readCell(cell) {
    return {
      grant: JSON.parse(cell.dataset.grant),
      effective: JSON.parse(cell.dataset.effective),
    };
  }

  function summarize(list) {
    if (list.length === 0) return 'Hidden';
    if (list.length === capabilities.length) return 'Everything';
    if (list.length === 1 && list[0] === 'view') return 'View Only';
    return list
      .filter((c) => c !== 'view')
      .map((c) => labelOf[c] || c)
      .join(', ');
  }

  function renderCell(cell) {
    const { grant, effective } = readCell(cell);
    const summary = cell.querySelector('[data-perm-summary]');
    summary.textContent = summarize(effective);
    // The words on a button aren't data to the table, so its search and filters get them here.
    cell.closest('td').dataset.text = summary.textContent;
    const user = cell.closest('tr').dataset.username;
    cell.setAttribute('aria-label', `${summary.textContent}: ${user} on ${cell.dataset.serverName}. Change it.`);
    cell.classList.toggle('text-ink-faint', grant === null);
    cell.classList.toggle('text-danger', grant !== null && grant.length === 0);
    // Custom grants get the pressed (green) border; a hidden cell reads in red on a neutral border instead.
    cell.setAttribute('aria-pressed', grant !== null && grant.length > 0 ? 'true' : 'false');
    cell.dataset.tip =
      grant === null ? 'Role default. Click to override for this server.' : 'Custom. Click to change or reset.';
  }

  /** Which servers a user has permissions of their own on, which columns are found, and on a phone what the card lists. */
  function renderRow(row) {
    const more = row.querySelector('[data-perm-more]');
    const open = more.getAttribute('aria-expanded') === 'true';
    const custom = [];
    for (const cell of row.querySelectorAll('[data-perm-cell]')) {
      const usesRole = readCell(cell).grant === null;
      if (!usesRole) custom.push(cell.dataset.serverName);
      const td = cell.closest('td');
      td.classList.toggle('hidden', !finds(cell.dataset.serverName));
      td.classList.toggle('max-sm:hidden', usesRole && !open && !wanted);
    }
    const count = row.querySelector('[data-perm-custom]');
    count.dataset.value = String(custom.length);
    const names = count.querySelector('[data-perm-count]');
    names.textContent =
      custom.length > 2 ? `${custom[0]} and ${custom.length - 1} more` : custom.join(' and ') || 'None';
    names.title = custom.join(', ');
    more.textContent = open ? 'Show Fewer' : 'Show All Servers';
  }

  function openEditor(cell) {
    const row = cell.closest('tr');
    const { grant, effective } = readCell(cell);
    const username = row.dataset.username;
    const role = row.dataset.role;
    const serverName = cell.dataset.serverName;
    const current = new Set(effective);

    const content = document.createElement('div');
    content.className = 'space-y-3';
    const status = document.createElement('p');
    status.className = 'help mt-0';
    status.textContent =
      grant === null
        ? `Using the ${role} default. Any change here applies to ${serverName} only.`
        : `Custom permissions for ${serverName}. Reset to go back to the ${role} default.`;
    content.appendChild(status);

    const presets = document.createElement('div');
    presets.className = 'flex flex-wrap gap-1.5';
    const every = capabilities.map((c) => c.key);
    for (const [label, keys] of [
      ['Everything', every],
      ['View Only', ['view']],
      ['Hidden', []],
    ]) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      chip.textContent = label;
      chip.addEventListener('click', () => {
        for (const box of boxes()) box.checked = keys.includes(box.value);
        sync();
      });
      presets.append(chip);
    }
    content.appendChild(presets);

    const list = document.createElement('div');
    list.className = 'divide-y divide-line';
    const boxes = () => [...list.querySelectorAll('input[data-cap]')];
    /** Mark the quick choice that says the same as the switches. */
    const sync = () => {
      const on = boxes().filter((b) => b.checked).length;
      const same = [on === every.length, on === 1 && boxes()[0].checked, on === 0];
      [...presets.children].forEach((chip, i) => chip.setAttribute('aria-pressed', String(same[i])));
    };
    for (const cap of capabilities) {
      const label = document.createElement('label');
      label.className = 'flex cursor-pointer items-start justify-between gap-4 py-2';
      label.innerHTML = `
        <span class="min-w-0">
          <span class="block text-sm font-medium text-ink"></span>
          <span class="mt-0.5 block max-w-prose text-xs leading-relaxed text-ink-faint"></span>
        </span>
        <span class="msm-toggle mt-0.5 shrink-0"><input type="checkbox" data-cap><span></span></span>`;
      label.querySelector('.text-sm').textContent = cap.label;
      label.querySelector('.text-xs').textContent = cap.help;
      const input = label.querySelector('input');
      input.value = cap.key;
      input.checked = current.has(cap.key);
      list.appendChild(label);
    }
    content.appendChild(list);

    const hint = document.createElement('p');
    hint.className = 'help';
    hint.textContent = 'Every permission includes view. Turn everything off to hide this server from the user.';
    content.appendChild(hint);

    // Every capability implies view: ticking any other box ticks view, and
    // unticking view clears the rest, so the modal never shows an impossible mix.
    list.addEventListener('change', (e) => {
      const input = e.target.closest('input[data-cap]');
      if (!input) return;
      const view = boxes().find((b) => b.value === 'view');
      if (input.value === 'view' && !input.checked) boxes().forEach((b) => (b.checked = false));
      else if (input.checked) view.checked = true;
      sync();
    });
    sync();

    const actions = [{ label: 'Cancel', kind: 'ghost' }];
    if (grant !== null) {
      actions.push({
        label: 'Use Role Default',
        kind: 'default',
        busyLabel: 'Resetting…',
        onClick: async () => {
          const res = await save(row.dataset.userId, cell.dataset.serverId, null);
          if (!res) return false;
          applyResult(cell, res);
          toast(`${username} now uses the ${role} default on ${serverName}.`);
        },
      });
    }
    actions.push({
      label: 'Save',
      kind: 'primary',
      busyLabel: 'Saving…',
      onClick: async () => {
        const perms = [...list.querySelectorAll('input[data-cap]:checked')].map((b) => b.value);
        const res = await save(row.dataset.userId, cell.dataset.serverId, perms);
        if (!res) return false;
        applyResult(cell, res);
        toast(
          perms.length
            ? `Permissions for ${username} on ${serverName} saved.`
            : `${serverName} is now hidden from ${username}.`
        );
      },
    });

    openModal({ title: `${username} on ${serverName}`, content, actions });
  }

  function applyResult(cell, res) {
    cell.dataset.grant = JSON.stringify(res.grant);
    cell.dataset.effective = JSON.stringify(res.effective);
    renderCell(cell);
    renderRow(cell.closest('tr'));
  }

  async function save(userId, serverId, perms) {
    try {
      const res = await fetch(`/api/permissions/${encodeURIComponent(userId)}/${encodeURIComponent(serverId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ perms }),
      });
      const data = await res.json();
      if (!res.ok || data.ok === false) {
        toast(data.error || friendlyError(res, { action: 'save those permissions' }), { kind: 'error', timeout: 8000 });
        return null;
      }
      return data;
    } catch {
      toast(friendlyError(null, { action: 'save those permissions' }), { kind: 'error' });
      return null;
    }
  }
}
