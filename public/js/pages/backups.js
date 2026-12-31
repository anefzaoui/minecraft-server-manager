// The rows of a backup list (views/partials/backups/list.hbs), on the Backups
// page and a server's Backups tab, and the panel snapshots under the first.
//   rows:    [data-backup-row] with data-backup-id, data-server-id,
//            data-server-name, data-file, data-size, data-note
//   actions: [data-backup-action="restore"|"verify"|"rename"|"delete"] in a row
// Restore and verify are long: the API returns a taskId, and the progress
// dialog (runTask) follows it.

import { toast } from '../lib/toast.js';
import { confirmDialog } from '../lib/confirm.js';
import { confirmRestore } from '../lib/restore.js';
import { openModal } from '../lib/modal.js';
import { askText } from '../lib/ask.js';
import { request } from '../lib/request.js';
import { enhanceTable } from '../lib/dataTable.js';
import { fmtBytes } from '../lib/format.js';
import { formatDateTime } from '../lib/datetime.js';
import { runTask } from '../lib/progress.js';
import { setBusy } from '../lib/loading.js';

/**
 * Which server should get a backup whose own server is gone. Resolves to
 * { id, name }, or null when cancelled.
 */
function pickServer(from) {
  const servers = JSON.parse(document.getElementById('backups-targets')?.textContent || '[]');
  if (!servers.length) {
    toast(`Create a server like ${from} first, then restore this backup onto it.`, { kind: 'warn', timeout: 9000 });
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const content = document.createElement('div');
    const label = document.createElement('label');
    label.className = 'label';
    label.htmlFor = 'bk-target';
    label.textContent = 'Server';
    const select = document.createElement('select');
    select.className = 'input';
    select.id = 'bk-target';
    select.dataset.label = 'Server';
    for (const s of servers) select.append(new Option(s.name, s.id));
    const help = document.createElement('p');
    help.className = 'help';
    help.textContent = `${from} was deleted. Pick a server with the same server type and Minecraft version, or create one first.`;
    content.append(label, select, help);
    let picked = null;
    openModal({
      title: 'Restore Onto Which Server?',
      content,
      size: 'sm',
      submitOnEnter: true,
      onClose: () => resolve(picked),
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Continue',
          kind: 'primary',
          onClick: () => {
            picked = { id: select.value, name: select.selectedOptions[0].textContent };
          },
        },
      ],
    });
  });
}

document.addEventListener('click', async (e) => {
  const snapshotBtn = e.target.closest('[data-panel-snapshot-create]');
  if (snapshotBtn) return createPanelSnapshot(snapshotBtn);

  const btn = e.target.closest('[data-backup-action]');
  if (!btn) return;
  const row = btn.closest('[data-backup-row]');
  if (!row) return;
  e.preventDefault();
  const { backupId, serverId, serverName, file, size } = row.dataset;
  const url = `/api/backups/${encodeURIComponent(backupId)}`;
  const action = btn.dataset.backupAction;

  if (action === 'verify') {
    try {
      const res = await runTask({
        title: `Verifying ${file}…`,
        start: () => request('POST', `${url}/verify`, {}, 'check that backup'),
      });
      toast(
        `This backup is fine. All ${res.entries} ${res.entries === 1 ? 'file' : 'files'} (${fmtBytes(res.bytes)}) can be read.`
      );
    } catch (err) {
      if (err.dismissed) return; // progress hidden - the task tray takes over
      toast(err.message || 'That backup could not be verified. Please try again.', { kind: 'error', timeout: 9000 });
    }
    return;
  }

  if (action === 'rename') {
    renameDialog(row, url);
    return;
  }

  if (action === 'restore') {
    let target = { id: serverId, name: serverName || 'The server' };
    if (row.dataset.serverDeleted) {
      target = await pickServer(serverName);
      if (!target) return;
    }
    const other = target.id !== serverId;
    const body = await confirmRestore({
      serverId: target.id,
      serverName: target.name,
      backupId,
      dialog: {
        title: other ? `Restore onto ${target.name}?` : 'Restore this backup?',
        message: `${target.name} is stopped first, a safety backup of the current state is taken, then the server's files are replaced with this archive.${other ? ' Its name, server type and memory stay as they are, so they should match the server this backup came from.' : ''}`,
        detail: `${file}\n${fmtBytes(size)}, ${row.querySelector('[data-th="Reason"]').textContent.trim()}`,
        confirmLabel: 'Restore Backup',
        danger: true,
      },
    });
    if (!body) return;
    try {
      await runTask({
        title: `Restoring ${file}…`,
        start: () =>
          request('POST', `/api/servers/${target.id}/backups/${backupId}/restore`, body, 'restore that backup'),
      });
      toast('Backup restored. Start the server when you are ready.');
      setTimeout(() => location.reload(), 800);
    } catch (err) {
      if (err.dismissed) return; // progress hidden - the task tray takes over
      toast(err.message || 'That backup could not be restored. Please try again.', { kind: 'error', timeout: 9000 });
    }
    return;
  }

  if (action === 'delete') {
    const ok = await confirmDialog({
      title: 'Delete this backup?',
      message: 'The archive is removed permanently.',
      detail: `${file}\n${fmtBytes(size)} will be freed.`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    const restore = setBusy(btn);
    try {
      const data = await request('DELETE', url, undefined, 'delete that backup');
      toast(`Backup deleted (${fmtBytes(data.freedBytes)} freed).`);
      row.remove();
      forget(Number(size) || 0);
    } catch (err) {
      toast(err.message, { kind: 'error', timeout: 9000 });
    } finally {
      restore();
    }
  }
});

/** The name (also of the file you download) and the note, in one dialog. */
function renameDialog(row, url) {
  const extra = document.createElement('div');
  extra.className = 'mt-3';
  const label = document.createElement('label');
  label.className = 'label';
  label.htmlFor = 'bk-rename-note';
  label.textContent = 'Note';
  const note = document.createElement('input');
  note.className = 'input';
  note.id = 'bk-rename-note';
  note.maxLength = 200;
  note.placeholder = 'e.g. Before the nether reset';
  note.value = row.dataset.note;
  extra.append(label, note);
  askText({
    title: 'Backup Name and Note',
    label: 'Archive name',
    value: row.dataset.file,
    file: true,
    mono: true,
    maxLength: 120,
    required: 'Enter a name first.',
    help: 'Changes the displayed name and the file you download. Restore and retention are unaffected.',
    extra,
    unchanged: () => note.value.trim() === row.dataset.note,
    run: async (filename) => {
      const { backup } = await request('PATCH', url, { filename, note: note.value.trim() }, 'save that backup');
      // Its buttons are named after it ("Delete survival.zip").
      for (const el of row.querySelectorAll('[aria-label]')) {
        el.setAttribute(
          'aria-label',
          el.getAttribute('aria-label').replace(row.dataset.file, () => backup.filename)
        );
      }
      row.dataset.file = backup.filename;
      row.dataset.note = backup.note || '';
      for (const [part, text] of [
        ['file', backup.filename],
        ['note', backup.note || ''],
      ]) {
        const el = row.querySelector(`[data-backup-${part}]`);
        el.textContent = text;
        el.title = text;
      }
      toast('Saved.');
    },
  });
}

/** The panel's own database, on the global page (admins only). */
async function createPanelSnapshot(btn) {
  const restore = setBusy(btn, 'Creating…');
  try {
    await request('POST', '/api/backups/panel-snapshots', {}, 'create that snapshot');
    toast('Panel snapshot created.');
    setTimeout(() => location.reload(), 800);
  } catch (err) {
    restore();
    toast(err.message, { kind: 'error', timeout: 9000 });
  }
}

// ---- The line above the list: everything, or what a search or filter leaves ----
const total = document.querySelector('[data-backups-total]');
const tableEl = document.getElementById('backups-table');

/** What the table needs to sort, filter and search a backup whose row isn't drawn yet. */
const cellsOf = (b) => ({
  server: { value: b.serverLabel },
  archive: { value: `${b.file} ${b.note || ''}`.trim() },
  reason: { value: b.reasonLabel },
  size: { value: String(b.size || 0), shown: fmtBytes(b.size || 0) },
  created: { value: b.ts, shown: formatDateTime(b.ts) },
});

/** The row of a backup that came as data: the `backup-row` template of list.hbs, filled in. */
function buildRow(b) {
  const row = document.getElementById('backup-row').content.firstElementChild.cloneNode(true);
  const has = { deleted: b.deleted, live: !b.deleted, hint: b.hint, canManage: b.canManage };
  for (const part of row.querySelectorAll('[data-if]')) if (!has[part.dataset.if]) part.remove();
  const size = fmtBytes(b.size || 0);
  Object.assign(row.dataset, {
    backupId: b.id,
    serverId: b.serverId,
    serverName: b.server,
    file: b.file,
    size: b.size || 0,
    note: b.note || '',
    reason: b.reason,
  });
  if (b.deleted) row.dataset.serverDeleted = 'true';
  const cell = (name) => row.querySelector(`[data-th="${name}"]`);
  const name = row.querySelector('[data-row-server]');
  if (name) {
    cell('Server').dataset.text = b.serverLabel;
    name.textContent = b.server;
    if (name.href) name.href = `/servers/${encodeURIComponent(b.serverId)}/backups`;
    if (b.hint) row.querySelector('[data-if="hint"]').textContent = b.hint;
  }
  for (const part of ['file', 'note']) {
    const el = row.querySelector(`[data-backup-${part}]`);
    el.textContent = b[part] || '';
    el.title = b[part] || '';
  }
  const [first, ...others] = b.parts;
  row
    .querySelector('[data-backup-file]')
    .replaceChildren(first, ...others.flatMap((part) => [document.createElement('wbr'), part]));
  const reason = cell('Reason').firstElementChild;
  reason.textContent = b.reasonLabel;
  reason.classList.toggle('badge-warn', b.reason === 'pre-update');
  cell('Size').dataset.value = b.size || 0;
  cell('Size').textContent = size;
  cell('Created').dataset.ts = b.ts;
  cell('Created').textContent = formatDateTime(b.ts);
  // Its buttons are named after it ("Delete survival.zip").
  for (const el of row.querySelectorAll('[aria-label]')) {
    el.setAttribute('aria-label', `${el.getAttribute('aria-label').trim()} ${b.file}`);
  }
  if (b.canManage) {
    row.querySelector('a[href^="/api/backups/"]').href = `/api/backups/${encodeURIComponent(b.id)}/download`;
    row.querySelector('[data-backup-action="delete"]').dataset.tip = `Delete (${size} freed).`;
    if (b.deleted) row.querySelector('[data-backup-action="restore"]').dataset.tip = 'Restore onto another server.';
  }
  return row;
}

const rest = JSON.parse(document.getElementById('backups-rest')?.textContent || '[]');
const table = tableEl && enhanceTable(tableEl, { items: rest, cells: cellsOf, build: buildRow });

function showTotal({ matching, total: all }) {
  const some = matching < all;
  const count = some ? matching : Number(total.dataset.count);
  const bytes = some ? table.sum('size') : Number(total.dataset.bytes);
  total.textContent = `${some ? 'Listed' : 'Total'}: ${fmtBytes(bytes)} in ${count} ${count === 1 ? 'archive' : 'archives'}.`;
}

/** One backup less. The last one gone, the page says how to make one. */
function forget(bytes) {
  total.dataset.count -= 1;
  total.dataset.bytes -= bytes;
  if (Number(total.dataset.count) <= 0) setTimeout(() => location.reload(), 700);
}

if (table) {
  tableEl.addEventListener('msm:table', (e) => showTotal(e.detail));
  showTotal({ matching: table.found.length, total: table.total });
}
