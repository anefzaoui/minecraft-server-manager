// Storage page: background re-scan + previewed one-click cleanups.
// Cleanup flow: dry-run POST (nothing deleted) → confirm with the REAL
// numbers → real POST → reload.

import { toast } from '../lib/toast.js';
import { confirmDialog } from '../lib/confirm.js';
import { setBusy, withBusy } from '../lib/loading.js';
import { fmtBytes } from '../lib/format.js';
import { iconSvg } from '../lib/icons.js';
import { request } from '../lib/request.js';

// The largest files load after the page: finding them is a walk through the data
// folder. Built from DOM nodes, so a file's name can't smuggle markup in.
const largest = document.getElementById('largest-files-body');
if (largest) loadLargest();

async function loadLargest() {
  try {
    const { files } = await request('GET', '/api/storage/largest-files', undefined, 'list the largest files');
    if (files.length) largest.replaceChildren(...files.map(fileRow));
    else largestNote('No files in the data folder yet.');
  } catch (err) {
    const again = document.createElement('button');
    again.className = 'btn btn-sm mt-2';
    again.textContent = 'Try Again';
    again.addEventListener('click', () => {
      largestNote('Finding the largest files…');
      loadLargest();
    });
    largestNote(err.message, again);
  }
}

/** One row that only says something, with an optional button under it. */
function largestNote(text, button) {
  const tr = document.createElement('tr');
  const cell = td(tr, 'text-ink-faint');
  cell.colSpan = 3;
  const box = document.createElement('div');
  box.className = 'w-full py-4 text-center';
  const p = document.createElement('p');
  p.textContent = text;
  box.append(p, ...(button ? [button] : []));
  cell.append(box);
  largest.replaceChildren(tr);
}

function fileRow(file) {
  const tr = document.createElement('tr');
  const name = document.createElement('span');
  name.className = 'min-w-0 break-all font-mono text-xs';
  name.textContent = file.path;
  td(tr).append(name);
  const size = td(tr, 'whitespace-nowrap text-right text-ink-faint', 'Size');
  size.dataset.value = file.size;
  size.textContent = fmtBytes(file.size);
  const open = document.createElement('a');
  open.className = 'btn btn-ghost btn-sm';
  open.href = file.link;
  open.dataset.tip = 'Open its folder in the file manager.';
  open.setAttribute('aria-label', `Open the folder of ${file.path}`);
  open.innerHTML = iconSvg('folderOpen', 'size-3.5');
  td(tr, 'text-right sm:w-10').append(open);
  return tr;
}

function td(tr, cls = '', label = '') {
  const cell = document.createElement('td');
  cell.dataset.th = label;
  if (cls) cell.className = cls;
  tr.append(cell);
  return cell;
}

document.getElementById('storage-rescan')?.addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const restore = setBusy(btn, 'Scanning…');
  try {
    const data = await request('POST', '/api/storage/scan', undefined, 'start the scan');
    toast(
      data.skipped
        ? 'A scan is already running.'
        : `Scan complete: ${fmtBytes(data.totalBytes)} across ${data.dirs} ${data.dirs === 1 ? 'folder' : 'folders'}.`
    );
    if (!data.skipped) setTimeout(() => location.reload(), 800);
  } catch (err) {
    toast(err.message, { kind: 'error', timeout: 8000 });
  } finally {
    restore();
  }
});

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-cleanup-action]');
  if (!btn) return;
  const action = btn.dataset.cleanupAction;
  const label = btn.dataset.cleanupLabel || action;
  const days = btn.dataset.cleanupDays ? Number(btn.dataset.cleanupDays) : undefined;

  let preview;
  try {
    preview = await withBusy(btn, 'Checking…', () =>
      request('POST', '/api/storage/cleanup', { action, olderThanDays: days, dryRun: true }, 'run that cleanup')
    );
  } catch (err) {
    return toast(err.message, { kind: 'error', timeout: 8000 });
  }

  if (!preview.removed) {
    return toast('Nothing to clean up for this action right now.', { kind: 'info' });
  }
  const ok = await confirmDialog({
    title: label,
    message: `This permanently removes ${preview.removed} item${preview.removed === 1 ? '' : 's'} and frees ${fmtBytes(preview.freedBytes)}.`,
    detail: days
      ? `Only items older than ${days} days are touched.`
      : action === 'tmp'
        ? 'Only temporary files older than 1 hour are removed, so downloads in progress are safe.'
        : '',
    confirmLabel: `Free ${fmtBytes(preview.freedBytes)}`,
    danger: true,
  });
  if (!ok) return;
  try {
    const result = await withBusy(btn, 'Cleaning…', () =>
      request('POST', '/api/storage/cleanup', { action, olderThanDays: days }, 'run that cleanup')
    );
    toast(
      `Cleanup done: ${result.removed} item${result.removed === 1 ? '' : 's'} removed, ${fmtBytes(result.freedBytes)} freed.`
    );
    setTimeout(() => location.reload(), 900);
  } catch (err) {
    toast(err.message, { kind: 'error', timeout: 9000 });
  }
});
