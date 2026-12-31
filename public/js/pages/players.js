// Players tab: god-mode player management. Whitelist/op/ban toggles, kicks,
// IP bans, and the three-mode teleport modal. Mutations POST to the players
// API and reload the page section.
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { openModal } from '../lib/modal.js';
import { confirmDialog } from '../lib/confirm.js';
import { withBusy } from '../lib/loading.js';
import { PLAYER_NAME_RE } from '../lib/playerName.js';
import { escapeHtml as esc } from '../lib/format.js';
import { renderPlayerHead } from '../lib/playerHead.js';
import { fieldError, showErrors } from '../lib/forms.js';
import { formatDateTime, timeAgo } from '../lib/datetime.js';
import { enhanceTable } from '../lib/dataTable.js';

const root = document.querySelector('[data-players-root]');
if (root) init(root);

function init(root) {
  const serverId = root.dataset.serverId;
  const running = root.dataset.running === '1';

  // Heads are fetched for the rows on screen, so a list of thousands asks for one page of them.
  const table = document.getElementById('players-table');
  function drawHeads() {
    const heads = enhanceTable(table)
      .shown()
      .map((row) => row.querySelector('[data-skin-uuid]:not([data-drawn])'))
      .filter(Boolean);
    if (!heads.length) return;
    // Prefetch skins server-side in parallel (Mojang session + texture), so
    // the individual head <img> requests hit the warm cache instead of each
    // serializing an upstream round trip. Fire-and-forget; heads render from
    // the same-origin proxy either way.
    fetch(`/api/servers/${serverId}/players/skin-prefetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uuids: [...new Set(heads.map((img) => img.dataset.skinUuid))] }),
    }).catch(() => {});
    for (const img of heads) {
      img.dataset.drawn = '';
      renderPlayerHead(img, img.dataset.skinUuid, { serverId });
    }
  }
  let players = [];
  try {
    players = JSON.parse(document.getElementById('players-data').textContent) || [];
  } catch {
    /* island missing - actions still work */
  }
  document.getElementById('banip-player-list')?.append(...players.map((p) => new Option('', p.name)));

  async function api(path, body) {
    const res = await fetch(`/api/servers/${serverId}/players${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'complete that action' }));
    return data;
  }

  // Full reload only where a re-render is genuinely the refresh (new player
  // rows) - role toggles patch their row in place instead of flashing the page.
  function refresh(message) {
    toast(message);
    setTimeout(() => location.reload(), 700);
  }

  function fail(err) {
    toast(err.message || 'Something went wrong. Please try again.', { kind: 'error' });
  }

  // ------------------------------------------------- in-place row patching
  const CHIP_ON = {
    whitelist: ['border-grass-700', 'bg-grass-500/15', 'text-ok'],
    op: ['border-diamond-700', 'bg-diamond-400/15', 'text-link'],
    ban: ['border-danger/40', 'bg-redstone-500/15', 'text-danger'],
  };
  const rowFor = (name) => root.querySelector(`[data-player-row][data-name="${CSS.escape(name)}"]`);
  const enforcedNow = () => document.getElementById('players-wl-enforce')?.checked === true;

  const node = (tag, className, text) => {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  };

  /** Rebuild a row's Status cell from its data attrs, as views/partials/server/player-row.hbs draws it. */
  function renderStatus(row) {
    const cell = row.querySelector('[data-player-status]');
    if (!cell) return;
    const d = row.dataset;
    const online = d.online === '1';
    const line = node('span', `flex items-center gap-1.5 text-xs font-medium ${online ? 'text-ok' : 'text-ink-soft'}`);
    line.append(node('span', `status-dot ${online ? 'relative bg-grass-500 pulse' : 'bg-stone-500'}`));
    line.append(online ? 'Online' : 'Offline');
    cell.replaceChildren(line);
    if (!online && enforcedNow() && d.whitelisted !== '1' && d.banned !== '1') {
      const hint = node('div', 'mt-0.5 text-[11px] leading-tight text-warn', 'Not whitelisted, join blocked');
      hint.dataset.tip =
        'Whitelist enforcement is on. This player has never been whitelisted, so they will be turned away when they try to join.';
      cell.append(hint);
    }
    if (d.banned === '1') {
      const why = node(
        'div',
        'mt-0.5 line-clamp-2 sm:max-w-32 text-[11px] leading-tight text-danger [overflow-wrap:anywhere]',
        `Banned: ${d.banReason || 'no reason recorded'}`
      );
      why.title = why.textContent;
      cell.append(why);
    }
    // What the table sorts, filters and counts by; the view renders the same values.
    cell.dataset.value = online ? '0' : '1';
    cell.dataset.text = online ? 'Online' : 'Offline';
    cell.dataset.search = d.banReason;
    row.querySelector('[data-player-roles]').dataset.values = rolesOf({
      whitelisted: d.whitelisted === '1',
      op: d.op === '1',
      banned: d.banned === '1',
    });
  }

  const rolesOf = (p) =>
    [p.whitelisted && 'Whitelisted', p.op && 'Operator', p.banned && 'Banned'].filter(Boolean).join('|');

  /** What the Ban Details cell says. */
  function banLines({ banReason, banDate, banSource, banExpires }) {
    const reason = banReason || 'No reason recorded';
    const lines = [node('div', 'line-clamp-2 text-danger [overflow-wrap:anywhere] sm:max-w-56', reason)];
    lines[0].title = reason;
    if (banDate) {
      const when = node('span', '', timeAgo(banDate));
      when.title = formatDateTime(banDate);
      const line = node('div', 'mt-0.5');
      line.append(when, banSource ? ` · ${banSource}` : '');
      lines.push(line);
    }
    if (banExpires) lines.push(node('div', 'mt-0.5 text-warn', `Until ${formatDateTime(banExpires)}`));
    return lines;
  }

  function drawRoles(row, { whitelisted, op, opLevel, banned }) {
    setChip(row, 'whitelist', whitelisted, {
      tip: whitelisted ? 'Remove this player from the whitelist.' : 'Add this player to the whitelist.',
    });
    setChip(row, 'op', op, {
      label: op && opLevel ? `Op L${opLevel}` : 'Op',
      tip: op ? 'Remove operator status from this player.' : 'Make this player an operator (level 4).',
    });
    setChip(row, 'ban', banned, {
      label: banned ? 'Banned' : 'Ban',
      tip: banned ? 'Pardon this player.' : 'Ban this player.',
    });
  }

  // ----------------------------- rows the page sent as data, not as markup
  /** What the table needs to sort, filter and search a player whose row isn't drawn yet. */
  const cellsOf = (p) => ({
    name: { value: p.name, text: p.name, search: `${p.uuid || ''}${p.bedrock ? ' Bedrock' : ''}` },
    status: { value: p.online ? '0' : '1', text: p.online ? 'Online' : 'Offline', search: p.banReason || '' },
    seen: { value: p.lastSeen || '', shown: p.lastSeen ? timeAgo(p.lastSeen) : '-' },
    roles: { values: rolesOf(p) },
    details: {
      value: p.banned
        ? banLines(p)
            .map((line) => line.textContent)
            .join(' ')
        : '-',
    },
  });

  function buildRow(p) {
    const row = document.getElementById('player-row').content.firstElementChild.cloneNode(true);
    const has = { bedrock: p.bedrock, java: !p.bedrock, uuid: p.uuid, online: p.online };
    for (const part of row.querySelectorAll('[data-if]')) if (!has[part.dataset.if]) part.remove();
    const flag = (on) => (on ? '1' : '0');
    Object.assign(row.dataset, {
      name: p.name,
      uuid: p.uuid || '',
      online: flag(p.online),
      whitelisted: flag(p.whitelisted),
      op: flag(p.op),
      opLevel: p.opLevel || '',
      banned: flag(p.banned),
      banReason: p.banReason || '',
      lastSeen: p.lastSeen || '',
    });
    for (const el of row.querySelectorAll('[data-name]')) el.dataset.name = p.name;
    const { name } = cellsOf(p);
    Object.assign(row.cells[0].dataset, name);
    const link = row.querySelector('a');
    link.href = `/servers/${serverId}/players/${encodeURIComponent(p.name)}`;
    link.dataset.tip = `Open ${p.name}'s page: roles, teleport, and inventory.`;
    row.querySelector('[data-row-name]').textContent = p.name;
    const initial = row.querySelector('[data-if="java"]');
    if (initial) initial.textContent = p.name[0];
    if (p.uuid) {
      row.querySelector('[data-row-uuid]').textContent = p.uuid;
      row.querySelector('[data-skin-uuid]').dataset.skinUuid = p.uuid;
    }
    if (p.lastSeen) {
      const seen = node('span', '', timeAgo(p.lastSeen));
      seen.dataset.tsAgo = p.lastSeen;
      seen.title = formatDateTime(p.lastSeen);
      row.querySelector('[data-row-seen]').replaceChildren(seen);
    }
    drawRoles(row, p);
    if (p.banned) row.querySelector('[data-ban-details]').replaceChildren(...banLines(p));
    renderStatus(row);
    return row;
  }

  /** Resync every row's status after whitelist enforcement flips. */
  function refreshStatuses() {
    for (const row of root.querySelectorAll('[data-player-row]')) renderStatus(row);
  }

  function setChip(row, role, on, { label, tip } = {}) {
    const chip = row.querySelector(`[data-role-toggle="${role}"]`);
    if (!chip) return;
    chip.dataset.on = on ? '1' : '0';
    chip.classList.remove(...Object.values(CHIP_ON).flat());
    if (on) chip.classList.add(...CHIP_ON[role]);
    if (label) chip.querySelector('[data-chip-label]').textContent = label;
    if (tip) chip.dataset.tip = tip;
  }

  /** Patch a roster row after a role mutation; falls back to reload if the row vanished. */
  function patchRow(name, changes, message) {
    const row = rowFor(name);
    if (!row) return refresh(message); // filtered island drift - re-render is the safe refresh
    for (const key of ['whitelisted', 'op', 'banned']) {
      if (key in changes) row.dataset[key] = changes[key] ? '1' : '0';
    }
    const is = (key) => row.dataset[key] === '1';
    drawRoles(row, {
      whitelisted: is('whitelisted'),
      op: is('op'),
      opLevel: 'op' in changes ? changes.opLevel : row.dataset.opLevel,
      banned: is('banned'),
    });
    if ('op' in changes) row.dataset.opLevel = changes.opLevel || '';
    if ('banned' in changes) {
      row.dataset.banReason = changes.banReason || '';
      row.querySelector('[data-ban-details]')?.replaceChildren(...(changes.banned ? banLines(changes) : ['-']));
    }
    if ('online' in changes && !changes.online) {
      row.dataset.online = '0';
      row.querySelector('[data-act="kick"]')?.remove();
    }
    renderStatus(row); // online / banned / whitelisted / joined (join-blocked when enforced)
    if (message) toast(message);
  }

  // -------------------------------------------------------------- the table
  if (table) {
    const drawn = table.tBodies[0].rows.length;
    enhanceTable(table, { items: players.slice(drawn), cells: cellsOf, build: buildRow });
    drawHeads();
    let settle;
    table.addEventListener('msm:table', () => {
      clearTimeout(settle); // not one round of heads per letter of a search
      settle = setTimeout(drawHeads, 200);
    });
    // One menu for every row: put in whose it is, and take away what doesn't apply.
    table.addEventListener('msm:menu', (e) => {
      const { name, uuid, online } = e.target.closest('[data-player-row]').dataset;
      for (const item of e.detail.menu.querySelectorAll('[data-act]')) {
        item.dataset.name = name;
        if (item.dataset.act === 'copy-uuid') item.dataset.uuid = uuid;
        if (item.dataset.act === 'copy-uuid' ? !uuid : item.dataset.act === 'delete-player' && online === '1') {
          item.remove();
        }
      }
    });
  }

  // --------------------------------------------------- whitelist enforcement
  const enforce = document.getElementById('players-wl-enforce');
  if (enforce)
    enforce.addEventListener('change', async () => {
      enforce.disabled = true; // keep the toggle visual - just lock it in flight
      try {
        await api('/whitelist-enforce', { on: enforce.checked });
        toast(
          `Whitelist enforcement turned ${enforce.checked ? 'on' : 'off'}.${running ? '' : ' Applies on the next start.'}`
        );
        refreshStatuses(); // joined-but-not-whitelisted rows pick up the join-blocked hint
      } catch (err) {
        enforce.checked = !enforce.checked;
        fail(err);
      } finally {
        enforce.disabled = false;
      }
    });

  // ------------------------------------------------------------ role toggles
  // Delegated on document because dropdown.js portals row menus to <body>.
  document.addEventListener('click', async (e) => {
    const toggle = e.target.closest('[data-role-toggle]');
    if (toggle) {
      const name = toggle.dataset.name;
      const on = toggle.dataset.on !== '1';
      const role = toggle.dataset.roleToggle;
      try {
        // The row is patched once the chip has its own content back, not while it shows a spinner.
        if (role === 'whitelist') {
          await withBusy(toggle, () => api('/whitelist', { name, on }));
          patchRow(
            name,
            { whitelisted: on },
            `${name} ${on ? 'added to the whitelist' : 'removed from the whitelist'}.`
          );
        } else if (role === 'op') {
          const { result } = await withBusy(toggle, () => api('/op', { name, on }));
          if (result.note) toast(result.note, { kind: 'info', timeout: 8000 });
          patchRow(
            name,
            { op: on, opLevel: result.opLevel },
            `${name} ${on ? 'is now an operator' : 'is no longer an operator'}.`
          );
        } else if (role === 'ban') {
          if (on) banModal(name);
          else if (
            await confirmDialog({
              title: `Pardon ${name}?`,
              message: 'The player will be able to join again.',
              confirmLabel: 'Pardon',
            })
          ) {
            await withBusy(toggle, () => api('/pardon', { name }));
            patchRow(name, { banned: false }, `${name} pardoned.`);
          }
        }
      } catch (err) {
        fail(err);
      }
      return;
    }

    const act = e.target.closest('[data-act]');
    if (!act) return;
    const name = act.dataset.name;

    if (act.dataset.act === 'kick') kickModal(name);
    else if (act.dataset.act === 'teleport') teleportModal(name);
    else if (act.dataset.act === 'op-level') opLevelModal(name);
    else if (act.dataset.act === 'ban-reason') banModal(name);
    else if (act.dataset.act === 'notes') notesModal(name);
    else if (act.dataset.act === 'delete-player') {
      confirmDialog({
        title: `Delete ${name}?`,
        message:
          'This removes the player from the whitelist, operators, bans, and usercache; deletes their saved inventory, stats and advancements; and clears their moderators notes. This cannot be undone.',
        confirmLabel: 'Delete',
        danger: true,
      }).then(async (ok) => {
        if (!ok) return;
        try {
          const res = await fetch(`/api/servers/${serverId}/players/${encodeURIComponent(name)}`, { method: 'DELETE' });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.ok === false)
            throw new Error(data.error || friendlyError(res, { action: 'delete that player' }));
          const row = rowFor(name);
          row?.remove();
          if (!root.querySelector('[data-player-row]')) location.reload();
          toast(`${name} deleted.`);
        } catch (err) {
          fail(err);
        }
      });
    } else if (act.dataset.act === 'copy-uuid') {
      window.CD.copyText(act.dataset.uuid).then((ok) => {
        if (ok) toast('UUID copied.');
      });
    } else if (act.dataset.act === 'pardon-ip') {
      const ip = act.dataset.ip;
      confirmDialog({
        title: `Unban ${ip}?`,
        message: 'This IP address will be able to connect to the server again.',
        confirmLabel: 'Unban',
      }).then(async (ok) => {
        if (!ok) return;
        try {
          await withBusy(act, async () => {
            await api('/pardon-ip', { ip });
            root.querySelector(`[data-banip-row="${CSS.escape(ip)}"]`)?.remove();
            if (!root.querySelector('[data-banip-row]')) {
              document.getElementById('banip-table')?.classList.add('hidden');
              document.getElementById('banip-empty')?.classList.remove('hidden');
            }
            toast(`IP ${ip} unbanned.`);
          });
        } catch (err) {
          fail(err);
        }
      });
    }
  });

  // ------------------------------------------------------------- add player
  const addBtn = document.getElementById('players-add');
  if (addBtn)
    addBtn.addEventListener('click', () => {
      const content = document.createElement('div');
      content.className = 'space-y-3 text-sm';
      content.innerHTML = `
      <div>
        <label class="label">Player name</label>
        <input class="input" data-f="name" placeholder="Notch" autocomplete="off" spellcheck="false" maxlength="16">
        <p class="mt-1 text-xs text-ink-faint">The name is looked up with Mojang, so the player never needs to have joined before.</p>
      </div>
      <label class="flex cursor-pointer items-center gap-2"><input type="checkbox" class="msm-check" data-f="whitelist" checked> Add to Whitelist</label>
      <label class="flex cursor-pointer items-center gap-2"><input type="checkbox" class="msm-check" data-f="op"> Make Operator (level 4)</label>`;
      openModal({
        title: 'Add Player',
        content,
        submitOnEnter: true,
        actions: [
          { label: 'Cancel', kind: 'ghost' },
          {
            label: 'Add',
            kind: 'primary',
            busyLabel: 'Adding…',
            onClick: async ({ body }) => {
              const name = body.querySelector('[data-f="name"]').value.trim();
              const wl = body.querySelector('[data-f="whitelist"]').checked;
              const op = body.querySelector('[data-f="op"]').checked;
              const wrong = {
                name: PLAYER_NAME_RE.test(name) ? '' : 'Enter a valid player name.',
                op: wl || op ? '' : 'Pick at least one role to grant.',
              };
              showErrors(body, wrong);
              if (wrong.name || wrong.op) return false;
              try {
                if (wl) await api('/whitelist', { name, on: true });
                if (op) await api('/op', { name, on: true });
                refresh(`${name} added.`);
              } catch (err) {
                fail(err);
                return false;
              }
            },
          },
        ],
      });
    });

  // ------------------------------------------------------------------- kick
  function kickModal(name) {
    const content = document.createElement('div');
    content.innerHTML = `
      <label class="label">Kick message (shown to the player)</label>
      <input class="input" data-f="message" placeholder="Kicked by an operator" maxlength="256">`;
    openModal({
      title: `Kick ${name}`,
      content,
      size: 'sm',
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Kick',
          kind: 'danger',
          busyLabel: 'Kicking…',
          onClick: async ({ body }) => {
            try {
              await api('/kick', { name, message: body.querySelector('[data-f="message"]').value.trim() || undefined });
              patchRow(name, { online: false }, `${name} kicked.`);
            } catch (err) {
              fail(err);
              return false;
            }
          },
        },
      ],
    });
  }

  // -------------------------------------------------------------------- ban
  const DURATION_OPTIONS = `
    <option value="">Permanent</option>
    <option value="3600000">1 hour</option>
    <option value="86400000">1 day</option>
    <option value="259200000">3 days</option>
    <option value="604800000">7 days</option>
    <option value="2592000000">30 days</option>`;

  function banModal(name) {
    const content = document.createElement('div');
    content.className = 'space-y-3';
    content.innerHTML = `
      <div>
        <label class="label">Ban reason (recorded in the ban list)</label>
        <input class="input" data-f="reason" placeholder="Banned by an operator" maxlength="256">
      </div>
      <div>
        <label class="label">Duration</label>
        <select class="input" data-f="duration" data-label="Ban duration">${DURATION_OPTIONS}</select>
        <p class="mt-2 text-xs text-ink-faint">A temporary ban lifts automatically when it expires, so there's no need to remember to pardon them.</p>
      </div>`;
    openModal({
      title: `Ban ${name}`,
      content,
      size: 'sm',
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Ban Player',
          kind: 'danger',
          busyLabel: 'Banning…',
          onClick: async ({ body }) => {
            const reason = body.querySelector('[data-f="reason"]').value.trim();
            const duration = body.querySelector('[data-f="duration"]').value;
            try {
              const { result } = await api('/ban', {
                name,
                reason: reason || undefined,
                durationMs: duration ? Number(duration) : undefined,
              });
              patchRow(
                name,
                { banned: true, banReason: reason, banDate: new Date().toISOString(), banExpires: result.banExpires },
                `${name} banned${result.banExpires ? ` until ${formatDateTime(result.banExpires)}` : ''}.`
              );
            } catch (err) {
              fail(err);
              return false;
            }
          },
        },
      ],
    });
  }

  // ------------------------------------------------------------------ notes
  function notesModal(name) {
    const content = document.createElement('div');
    content.className = 'space-y-3';
    content.innerHTML = `
      <div class="space-y-2" data-notes-list></div>
      <p class="text-sm text-ink-faint" data-notes-empty>No notes yet.</p>
      <div class="flex gap-2">
        <input class="input flex-1" data-f="new-note" placeholder="Add a note…" maxlength="1000">
        <button type="button" class="btn btn-sm" data-notes-add-inline>Add</button>
      </div>`;
    const list = content.querySelector('[data-notes-list]');
    const empty = content.querySelector('[data-notes-empty]');

    function renderNotes(notes) {
      list.innerHTML = '';
      empty.classList.toggle('hidden', notes.length > 0);
      for (const n of notes) {
        const row = document.createElement('div');
        row.className = 'flex items-start justify-between gap-2 rounded-md bg-inset p-2 text-sm';
        row.dataset.noteId = n.id;
        const text = document.createElement('div');
        text.className = 'min-w-0';
        const p = document.createElement('p');
        p.className = 'whitespace-pre-wrap break-words';
        p.textContent = n.note;
        const meta = document.createElement('p');
        meta.className = 'mt-1 text-xs text-ink-faint';
        meta.textContent = `${n.author} · ${n.createdAt}`;
        text.append(p, meta);
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'btn btn-ghost btn-sm text-danger shrink-0';
        del.setAttribute('aria-label', 'Delete note');
        del.innerHTML =
          '<svg class="icon size-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
        del.addEventListener('click', async () => {
          try {
            await withBusy(del, async () => {
              const res = await fetch(`/api/servers/${serverId}/players/notes/${n.id}`, { method: 'DELETE' });
              const data = await res.json().catch(() => ({}));
              if (!res.ok || !data.ok)
                throw new Error(data.error || friendlyError(res, { action: 'delete that note' }));
              row.remove();
              if (!list.children.length) empty.classList.remove('hidden');
            });
          } catch (err) {
            fail(err);
          }
        });
        row.append(text, del);
        list.appendChild(row);
      }
    }

    fetch(`/api/servers/${serverId}/players/notes?name=${encodeURIComponent(name)}`)
      .then((r) => r.json())
      .then((d) => renderNotes(d.notes || []))
      .catch(() => renderNotes([]));

    const addBtn = content.querySelector('[data-notes-add-inline]');
    const input = content.querySelector('[data-f="new-note"]');
    async function addNote() {
      const note = input.value.trim();
      if (!note) return;
      try {
        await withBusy(addBtn, async () => {
          await api('/notes', { name, note });
          input.value = '';
          const res = await fetch(`/api/servers/${serverId}/players/notes?name=${encodeURIComponent(name)}`);
          const d = await res.json();
          renderNotes(d.notes || []);
        });
      } catch (err) {
        fail(err);
      }
    }
    addBtn.addEventListener('click', addNote);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addNote();
      }
    });

    openModal({ title: `Notes for ${name}`, content, size: 'sm', actions: [{ label: 'Close', kind: 'ghost' }] });
  }

  // --------------------------------------------------------------- op level
  function opLevelModal(name) {
    const content = document.createElement('div');
    content.innerHTML = `
      <label class="label">Permission level</label>
      <select class="input" data-f="level" data-label="Op permission level">
        <option value="1">1 (Bypass Spawn Protection)</option>
        <option value="2">2 (Command Blocks and Most Commands)</option>
        <option value="3">3 (Player Management: Kick, Ban, Op)</option>
        <option value="4" selected>4 (Full Access, Including Stop and Save-All)</option>
      </select>
      <p class="mt-2 text-xs text-ink-faint">Levels below 4 take effect after the next restart of a running server.</p>`;
    openModal({
      title: `Operator Level for ${name}`,
      content,
      size: 'sm',
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Apply',
          kind: 'primary',
          busyLabel: 'Applying…',
          onClick: async ({ body }) => {
            try {
              const { result } = await api('/op', {
                name,
                on: true,
                level: Number(body.querySelector('[data-f="level"]').value),
              });
              if (result.note) toast(result.note, { kind: 'info', timeout: 8000 });
              patchRow(
                name,
                { op: true, opLevel: result.opLevel },
                `${name} is now an operator at level ${result.opLevel}.`
              );
            } catch (err) {
              fail(err);
              return false;
            }
          },
        },
      ],
    });
  }

  // --------------------------------------------------------------- teleport
  function teleportModal(name) {
    const content = document.createElement('div');
    content.className = 'space-y-4 text-sm';
    content.innerHTML = `
      <div class="seg max-w-full" role="tablist">
        <button type="button" class="seg-btn" role="tab" aria-selected="false" data-tp-mode="coords">Coordinates</button>
        <button type="button" class="seg-btn" role="tab" aria-selected="false" data-tp-mode="biome">Biome</button>
        <button type="button" class="seg-btn" role="tab" aria-selected="false" data-tp-mode="player">To Player</button>
        <button type="button" class="seg-btn" role="tab" aria-selected="false" data-tp-mode="rtp">Random</button>
        <button type="button" class="seg-btn" role="tab" aria-selected="false" data-tp-mode="structure">Structure</button>
      </div>

      <div data-tp-panel="coords" class="space-y-3">
        <div class="grid grid-cols-3 gap-2">
          <div><label class="label">X</label><input class="input" type="number" data-f="x" placeholder="0"></div>
          <div><label class="label">Y</label><input class="input" type="number" data-f="y" placeholder="surface"></div>
          <div><label class="label">Z</label><input class="input" type="number" data-f="z" placeholder="0"></div>
        </div>
        <p class="text-xs text-ink-faint">Leave Y empty to land safely on the highest solid ground. If you set Y yourself, the player gets 15 seconds of Slow Falling as a safeguard.</p>
        <div>
          <label class="label">Dimension</label>
          <select class="input" data-f="dimension" data-label="Dimension">
            <option value="">Current Dimension</option>
            <option value="minecraft:overworld">Overworld</option>
            <option value="minecraft:the_nether">The Nether</option>
            <option value="minecraft:the_end">The End</option>
          </select>
        </div>
      </div>

      <div data-tp-panel="biome" class="hidden space-y-3">
        <div>
          <label class="label">Biome</label>
          <select class="input" data-f="biome" data-label="Biome"><option value="">Loading biomes…</option></select>
          <p class="mt-1 text-xs text-ink-faint">Searches out from the player's current position for the nearest matching biome.</p>
        </div>
      </div>

      <div data-tp-panel="player" class="hidden space-y-3">
        <div>
          <label class="label">Target player</label>
          <select class="input" data-f="target" data-label="Target player"></select>
        </div>
      </div>

      <div data-tp-panel="rtp" class="hidden space-y-3">
        <div class="grid grid-cols-2 gap-2">
          <div><label class="label">Min distance</label><input class="input" type="number" data-f="minDistance" value="500" min="0"></div>
          <div><label class="label">Max distance</label><input class="input" type="number" data-f="maxDistance" value="5000" min="16"></div>
        </div>
        <div>
          <label class="label">Around</label>
          <select class="input" data-f="center" data-label="Around">
            <option value="player">The Player's Current Position</option>
            <option value="origin">World Center (0, 0)</option>
          </select>
        </div>
        <p class="text-xs text-ink-faint">Built-in random teleport that works on any server, version, or modpack. Picks a random spot in the ring and lands on solid ground; ocean picks are retried automatically, up to 10 times.</p>
      </div>

      <div data-tp-panel="structure" class="hidden space-y-3">
        <div>
          <label class="label">Structure</label>
          <select class="input" data-f="structure" data-label="Structure"><option value="">Loading structures…</option></select>
        </div>
        <div class="grid grid-cols-2 items-end gap-2">
          <div><label class="label">Search radius</label><input class="input" type="number" data-f="structMaxDistance" value="5000" min="16"></div>
          <label class="flex items-center gap-2 pb-2 text-sm"><input type="checkbox" class="msm-check" data-f="structRandom" checked> Surprise Me (Random One, Not Nearest)</label>
        </div>
        <p class="text-xs text-ink-faint">"Surprise me" searches from a random point in the radius, so you get a different result every time. It lands safely on the surface next to the structure.</p>
      </div>`;

    let mode = 'coords';
    let tpInFlight = false; // locate searches take seconds - never stack them
    const tabs = content.querySelectorAll('[data-tp-mode]');
    function setMode(next) {
      mode = next;
      tabs.forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tpMode === mode)));
      content
        .querySelectorAll('[data-tp-panel]')
        .forEach((p) => p.classList.toggle('hidden', p.dataset.tpPanel !== mode));
    }
    tabs.forEach((t) => t.addEventListener('click', () => setMode(t.dataset.tpMode)));

    // Target-player options: everyone currently online except the traveller.
    const targetSel = content.querySelector('[data-f="target"]');
    const online = players.filter((p) => p.online && p.name !== name);
    if (online.length) {
      for (const p of online) {
        const opt = document.createElement('option');
        opt.value = p.name;
        opt.textContent = p.name;
        targetSel.appendChild(opt);
      }
    } else {
      targetSel.innerHTML = '<option value="">No Other Players Online</option>';
    }

    const modal = openModal({
      title: `Teleport ${name}`,
      content,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Teleport',
          kind: 'primary',
          busyLabel: 'Searching…',
          onClick: async ({ body }) => {
            if (tpInFlight) {
              toast('The previous teleport is still searching. Please wait for it to finish.', { kind: 'error' });
              return false;
            }
            const f = (k) => body.querySelector(`[data-f="${k}"]`).value;
            let payload;
            if (mode === 'coords') {
              if ([f('x'), f('z')].some((v) => v.trim() === '')) {
                showErrors(body, { x: f('x').trim() ? '' : 'Enter X.', z: f('z').trim() ? '' : 'Enter Z.' });
                return false;
              }
              payload = { mode, player: name, x: Number(f('x')), z: Number(f('z')) };
              if (f('y').trim() !== '') payload.y = Number(f('y'));
              if (f('dimension')) payload.dimension = f('dimension');
            } else if (mode === 'biome') {
              if (!f('biome')) {
                showErrors(body, { biome: 'Pick a biome.' });
                return false;
              }
              payload = { mode, player: name, biome: f('biome') };
            } else if (mode === 'rtp') {
              payload = {
                mode,
                player: name,
                minDistance: Number(f('minDistance')) || 500,
                maxDistance: Number(f('maxDistance')) || 5000,
                center: f('center') || 'player',
              };
            } else if (mode === 'structure') {
              if (!f('structure')) {
                showErrors(body, { structure: 'Pick a structure.' });
                return false;
              }
              payload = {
                mode,
                player: name,
                structure: f('structure'),
                random: body.querySelector('[data-f="structRandom"]').checked,
                maxDistance: Number(f('structMaxDistance')) || 5000,
              };
            } else {
              if (!f('target')) {
                showErrors(body, { target: 'No target player available.' });
                return false;
              }
              payload = { mode, player: name, target: f('target') };
            }
            tpInFlight = true;
            try {
              const { result } = await api('/teleport', payload);
              const at = (r) => `${r.x}, ${r.z}${r.dimension ? ` in ${dimLong(r.dimension)}` : ''}`;
              toast(
                mode === 'biome'
                  ? `${name} sent to ${prettyBiome(result.biome)} at ${at(result)} (surface).`
                  : mode === 'rtp'
                    ? `${name} randomly teleported ${result.distance} blocks out to ${at(result)}.`
                    : mode === 'structure'
                      ? `${name} sent to a ${prettyBiome(result.structure)} at ${at(result)} (surface).`
                      : `${name} teleported.`
              );
            } catch (err) {
              fail(err);
              return false;
            } finally {
              tpInFlight = false;
            }
          },
        },
      ],
    });

    setMode('coords');

    // Populate the biome list lazily from the bundled vanilla registry.
    fetch(`/api/servers/${serverId}/players/biomes`)
      .then((r) => r.json())
      .then(({ biomes }) => {
        const sel = modal.body.querySelector('[data-f="biome"]');
        sel.innerHTML = dimOptions(biomes || []);
        sel.dispatchEvent(new Event('change', { bubbles: true })); // resync the enhanced trigger
      })
      .catch(() => toast('The biome list could not be loaded.', { kind: 'error' }));

    // Structure list too - server-derived when available, vanilla bundle otherwise.
    fetch(`/api/servers/${serverId}/players/structures`)
      .then((r) => r.json())
      .then(({ structures }) => {
        const sel = modal.body.querySelector('[data-f="structure"]');
        if (!structures || !structures.length) {
          sel.innerHTML = '<option value="">No structure list available.</option>';
        } else {
          sel.innerHTML = dimOptions(structures);
          const village = structures.find((s) => /village/.test(s.id));
          if (village) sel.value = village.id;
        }
        sel.dispatchEvent(new Event('change', { bubbles: true })); // resync the enhanced trigger
      })
      .catch(() => toast('The structure list could not be loaded.', { kind: 'error' }));
  }

  // "minecraft:snowy_plains" / "#minecraft:village" → "Snowy plains" / "Village"
  function prettyBiome(id) {
    const base = String(id).replace(/^#/, '').split(':').pop().split('/').pop().replace(/_/g, ' ');
    return base.charAt(0).toUpperCase() + base.slice(1);
  }
  const DIM_SHORT = {
    'minecraft:overworld': 'Overworld',
    'minecraft:the_nether': 'Nether',
    'minecraft:the_end': 'End',
  };
  const dimShort = (d) =>
    DIM_SHORT[d] ||
    String(d || '')
      .split(':')
      .pop();
  const dimLong = (d) =>
    ({ 'minecraft:overworld': 'the Overworld', 'minecraft:the_nether': 'the Nether', 'minecraft:the_end': 'the End' })[
      d
    ] || dimShort(d);
  const DIM_ORDER = { 'minecraft:overworld': 0, 'minecraft:the_nether': 1, 'minecraft:the_end': 2 };
  // {id,dimension}[] → <option> list, grouped by dimension, labelled "Nether · Crimson Forest".
  function dimOptions(items) {
    return [...items]
      .sort(
        (a, b) =>
          (DIM_ORDER[a.dimension] ?? 9) - (DIM_ORDER[b.dimension] ?? 9) ||
          prettyBiome(a.id).localeCompare(prettyBiome(b.id))
      )
      .map((e) => `<option value="${esc(e.id)}">${esc(dimShort(e.dimension))} · ${esc(prettyBiome(e.id))}</option>`)
      .join('');
  }

  // ---------------------------------------------------------------- ban IPs
  const banIpBtn = document.getElementById('banip-add');
  const banIpIp = document.getElementById('banip-ip');
  const banIpReason = document.getElementById('banip-reason');
  const banIpPlayer = document.getElementById('banip-player');
  const banIpDuration = document.getElementById('banip-duration');

  function addBanIpRow(ip, { player, reason, expires }) {
    const tr = document.createElement('tr');
    tr.dataset.banipRow = ip;
    const cells = [
      ['IP', 'font-mono', ip],
      ['Player', 'text-xs text-ink-soft', player || '-'],
      ['Reason', 'text-xs text-ink-soft', reason || '-'],
      ['Date', 'text-xs text-ink-faint', 'just now'],
      ['Expires', 'text-xs text-ink-faint', expires && expires !== 'forever' ? formatDateTime(expires) : 'Permanent'],
    ];
    for (const [th, cls, text] of cells) {
      const td = document.createElement('td');
      td.className = cls;
      td.dataset.th = th;
      td.textContent = text;
      if (th === 'Date') td.dataset.value = new Date().toISOString();
      if (th === 'Expires' && expires && expires !== 'forever') td.dataset.ts = expires;
      tr.appendChild(td);
    }
    const actions = document.createElement('td');
    actions.className = 'text-right';
    actions.dataset.th = '';
    actions.innerHTML = `<button class="btn btn-ghost btn-sm text-danger" data-act="pardon-ip" data-tip="Remove this IP ban.">
      <svg class="icon size-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>`;
    actions.querySelector('button').dataset.ip = ip;
    tr.appendChild(actions);
    document.getElementById('banip-rows')?.appendChild(tr);
    document.getElementById('banip-table')?.classList.remove('hidden');
    document.getElementById('banip-empty')?.classList.add('hidden');
  }

  async function submitBanIp() {
    const ip = banIpIp.value.trim();
    const reason = banIpReason.value.trim();
    const player = banIpPlayer.value.trim();
    const duration = banIpDuration.value;
    if (!ip) {
      fieldError(banIpIp, 'Enter an IP address.');
      banIpIp.focus();
      return;
    }
    try {
      await withBusy(banIpBtn, 'Banning…', async () => {
        const { result } = await api('/ban-ip', {
          ip,
          reason: reason || undefined,
          player: player || undefined,
          durationMs: duration ? Number(duration) : undefined,
        });
        addBanIpRow(ip, { player, reason, expires: result.banExpires });
        banIpIp.value = '';
        banIpReason.value = '';
        banIpPlayer.value = '';
        banIpDuration.value = '';
        toast(`IP ${ip} banned.`);
      });
    } catch (err) {
      fail(err);
    }
  }
  if (banIpBtn) {
    banIpBtn.addEventListener('click', submitBanIp);
    // Enter anywhere in the text fields submits - there is no form to do it.
    for (const el of [banIpIp, banIpReason, banIpPlayer]) {
      el?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          submitBanIp();
        }
      });
    }
  }
}
