// File manager tab: navigation is server-rendered (?path=), actions go through
// /api/servers/:id/files (or /api/files when unscoped). Text edit in a modal
// textarea (line numbers + wrap toggle; a full editor lands later) plus a
// bounded "find in files" grep.
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { openModal } from '../lib/modal.js';
import { confirmDialog } from '../lib/confirm.js';
import { copyDone } from '../lib/leftOut.js';
import { setBusy, withBusy } from '../lib/loading.js';
import { fmtBytes, escapeHtml } from '../lib/format.js';
import { createSelection } from '../lib/selection.js';

const root = document.querySelector('[data-files-server], [data-files-global]');
if (root) init(root);

function init(rootEl) {
  const serverId = rootEl.dataset.filesServer || null;
  const base = serverId ? `/api/servers/${serverId}/files` : '/api/files';
  const currentPath = rootEl.dataset.filesPath || '';
  const join = (dir, name) => (dir ? `${dir}/${name}` : name);
  const reload = () => setTimeout(() => location.reload(), 600);

  // ---- Upload ----
  const uploadBtn = document.getElementById('files-upload');
  uploadBtn?.addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.addEventListener('change', async () => {
      if (!input.files.length) return;
      const form = new FormData();
      for (const f of input.files) form.append('files', f);
      toast(`Uploading ${input.files.length} file${input.files.length > 1 ? 's' : ''}…`, { kind: 'info' });
      await withBusy(uploadBtn, 'Uploading…', async () => {
        try {
          const res = await fetch(`${base}/upload?path=${encodeURIComponent(currentPath)}`, {
            method: 'POST',
            body: form,
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok && data.ok !== false) {
            const n = (data.uploaded || []).length;
            toast(`Uploaded ${n} file${n === 1 ? '' : 's'}.`);
            reload();
          } else {
            toast(data.error || friendlyError(res, { action: 'upload those files' }), {
              kind: 'error',
              timeout: 9000,
            });
          }
        } catch {
          toast(friendlyError(null, { action: 'upload those files' }), { kind: 'error' });
        }
      });
    });
    input.click();
  });

  // ---- New folder ----
  document.getElementById('files-mkdir')?.addEventListener('click', () => {
    const content = document.createElement('div');
    content.innerHTML = `
      <label class="label">Folder name</label>
      <input class="input" data-mk-name placeholder="new-folder" autocomplete="off">`;
    openModal({
      title: 'New Folder',
      content,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Create',
          kind: 'primary',
          busyLabel: 'Creating…',
          onClick: async () => {
            const name = content.querySelector('[data-mk-name]').value.trim();
            if (!name) return false;
            const res = await post(`${base}/mkdir`, { path: join(currentPath, name) });
            if (!res) return false;
            toast(`Folder "${name}" created.`);
            reload();
          },
        },
      ],
    });
  });

  // ---- Find in files ----
  document.getElementById('files-search')?.addEventListener('click', () => {
    const content = document.createElement('div');
    content.innerHTML = `
      <label class="label" for="fs-q">Search text</label>
      <input class="input" id="fs-q" placeholder="Enter a word or phrase (at least 2 characters)" autocomplete="off">
      <label class="mt-2 flex items-center gap-2 text-xs text-ink-faint">
        <input type="checkbox" class="msm-check" id="fs-case"> Match Case
      </label>
      <p class="help mt-1">Searches text files${currentPath ? ` under <span class="font-mono">${escapeHtml(currentPath)}</span>` : ' from here down'}. Large and binary files are skipped.</p>
      <div class="mt-3 max-h-80 overflow-y-auto rounded-md border border-line text-sm" id="fs-results" hidden></div>`;
    const q = content.querySelector('#fs-q');
    const results = content.querySelector('#fs-results');

    const run = async () => {
      const term = q.value.trim();
      if (term.length < 2) return false;
      results.hidden = false;
      results.innerHTML = '<div class="p-3 text-ink-faint">Searching…</div>';
      const params = new URLSearchParams({ q: term });
      if (currentPath) params.set('path', currentPath);
      if (content.querySelector('#fs-case').checked) params.set('case', '1');
      let data;
      try {
        const res = await fetch(`${base}/search?${params}`);
        data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) {
          results.innerHTML = `<div class="p-3 text-danger">${escapeHtml(data.error || 'Search failed.')}</div>`;
          return false;
        }
      } catch {
        results.innerHTML = '<div class="p-3 text-danger">Search failed.</div>';
        return false;
      }
      if (!data.matches.length) {
        results.innerHTML = '<div class="p-3 text-ink-faint">No matches.</div>';
        return false;
      }
      results.innerHTML =
        data.matches
          .map(
            (m) => `
        <button class="flex w-full items-baseline gap-2 border-b border-line px-3 py-1.5 text-left last:border-0 hover:bg-inset" data-fs-open="${escapeHtml(m.path)}" data-fs-line="${m.line}">
          <span class="min-w-0 shrink-0 truncate font-mono text-xs text-link">${escapeHtml(m.path)}:${m.line}</span>
          <span class="min-w-0 flex-1 truncate font-mono text-xs text-ink-faint">${escapeHtml(m.text)}</span>
        </button>`
          )
          .join('') +
        (data.truncated
          ? '<div class="px-3 py-1.5 text-xs text-ink-faint">Showing the first results only. Narrow the search to see the rest.</div>'
          : '');
      return false; // keep the modal open
    };

    openModal({
      title: 'Find in Files',
      content,
      size: 'lg',
      actions: [
        { label: 'Close', kind: 'ghost' },
        { label: 'Search', kind: 'primary', busyLabel: 'Searching…', onClick: run },
      ],
    });
    q.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        run();
      }
    });
    results.addEventListener('click', (e) => {
      const hit = e.target.closest('[data-fs-open]');
      if (!hit) return;
      openEditor(hit.dataset.fsOpen, hit.dataset.fsOpen.split('/').pop(), Number(hit.dataset.fsLine) || 0);
    });
    q.focus();
  });

  // ---- Row actions ----
  document.getElementById('files-table')?.addEventListener('click', async (e) => {
    const row = e.target.closest('[data-file-row]');
    if (!row) return;
    const { path, name, size } = row.dataset;
    const isDir = row.dataset.dir === 'true';

    if (e.target.closest('[data-file-edit]')) {
      // The read fetch happens before the editor modal opens - spinner the
      // row button for that gap.
      await withBusy(e.target.closest('[data-file-edit]'), () => openEditor(path, name));
    } else if (e.target.closest('[data-file-download]')) {
      location.href = `${base}/download?path=${encodeURIComponent(path)}`;
    } else if (e.target.closest('[data-file-delete]')) {
      const btn = e.target.closest('[data-file-delete]');
      const ok = await confirmDialog({
        title: `Delete ${isDir ? 'folder' : 'file'} "${name}"?`,
        message: isDir ? 'Deletes the folder and everything inside it.' : 'Deletes this file permanently.',
        detail: `${fmtBytes(size)} will be freed.`,
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!ok) return;
      const restore = setBusy(btn);
      try {
        const res = await fetch(`${base}?path=${encodeURIComponent(path)}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok !== false) {
          toast(`"${name}" deleted (${fmtBytes(data.freedBytes)} freed).`);
          removeRow(row);
        } else {
          toast(data.error || friendlyError(res, { action: 'delete that item' }), { kind: 'error' });
        }
      } finally {
        restore();
      }
    }
  });

  function removeRow(row) {
    const tbody = row.closest('tbody');
    row.remove();
    selection?.update();
    // A header-only table after the last delete looks broken - restore
    // the empty state the server renders on first load.
    if (tbody && !tbody.querySelector('[data-file-row]')) {
      const tr = document.createElement('tr');
      tr.dataset.filesEmpty = '';
      tr.innerHTML =
        '<td data-th="" colspan="4" class="py-10 text-center text-sm text-ink-faint">This folder is empty. Upload files or create a folder above.</td>';
      tbody.appendChild(tr);
    }
  }

  // ---- Several items at once ----
  const table = document.getElementById('files-table');
  const bar = document.getElementById('files-selection');
  const items = (n) => `${n} ${n === 1 ? 'item' : 'items'}`;
  const selection =
    table &&
    bar &&
    createSelection({
      table,
      row: '[data-file-row]',
      box: '[data-file-select]',
      all: [...rootEl.querySelectorAll('[data-file-select-all]')],
      onChange: (count) => {
        // Focus must not vanish with the bar when it was on one of its buttons.
        if (!count && bar.contains(document.activeElement)) {
          [...rootEl.querySelectorAll('[data-file-select-all]')].find((el) => el.offsetParent && !el.disabled)?.focus();
        }
        bar.hidden = count === 0;
        document.getElementById('files-selection-count').textContent = count ? `${items(count)} selected` : '';
      },
    });

  /**
   * Send one action for the selected rows. Resolves with the answer, which names the items
   * that failed, or null when nothing was done at all (the reason is shown).
   */
  async function sendSelection(action, body) {
    let res = null;
    try {
      res = await fetch(`${base}/selection/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      /* no answer at all; said below */
    }
    const data = res ? await res.json().catch(() => null) : null;
    if (data?.results) return data;
    // A proxy in between can give up on a long copy that the panel then still finishes.
    const cutOff = !data && action !== 'zip';
    toast(
      data?.error ||
        (cutOff
          ? 'The panel did not answer. Part of it may be done, so reload the page to see where it stands.'
          : friendlyError(res, { action: 'complete that file action' })),
      { kind: 'error', timeout: 9000 }
    );
    return null;
  }

  /** Which items failed and why. */
  function showFailed(title, intro, answer, { onClose, actions = [] } = {}) {
    const content = document.createElement('div');
    content.className = 'space-y-3 text-sm';
    content.innerHTML = `
      <p>${escapeHtml(intro)}</p>
      <ul class="max-h-72 divide-y divide-line overflow-y-auto rounded-md border border-line">
        ${answer.results
          .filter((r) => !r.ok)
          .map(
            (r) => `<li class="px-3 py-2"><span class="block break-all font-mono text-xs">${escapeHtml(r.path)}</span>
              <span class="text-xs text-danger">${escapeHtml(r.error)}</span></li>`
          )
          .join('')}
      </ul>`;
    openModal({ title, content, onClose, actions: [{ label: 'Close', kind: 'ghost' }, ...actions] });
  }

  const failedRows = (rows, answer) => {
    const failed = new Set(answer.results.filter((r) => !r.ok).map((r) => r.path));
    return rows.filter((r) => failed.has(r.dataset.path));
  };

  async function deleteSelection(btn, rows) {
    const folders = rows.filter((r) => r.dataset.dir === 'true').length;
    const files = rows.filter((r) => r.dataset.dir !== 'true');
    const size = files.reduce((n, r) => n + Number(r.dataset.size || 0), 0);
    const parts = [];
    if (folders) parts.push(`${folders} ${folders === 1 ? 'folder' : 'folders'} with everything inside`);
    if (files.length) parts.push(`${files.length} ${files.length === 1 ? 'file' : 'files'} (${fmtBytes(size)})`);
    const ok = await confirmDialog({
      title: `Delete ${items(rows.length)}?`,
      message: 'Deletes them permanently.',
      detail: `${parts.join(' and ')}.`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    await barBusy(btn, 'Deleting…', async () => {
      const answer = await sendSelection('delete', { paths: rows.map((r) => r.dataset.path) });
      if (!answer) return;
      const left = failedRows(rows, answer);
      for (const r of rows) if (!left.includes(r)) removeRow(r);
      if (!answer.failed) return toast(`${items(answer.done)} deleted (${fmtBytes(answer.freedBytes)} freed).`);
      selection.set(left);
      showFailed(
        answer.done ? 'Some Items Were Not Deleted' : 'Nothing Was Deleted',
        `${answer.done ? `${items(answer.done)} deleted, ` : ''}${items(answer.failed)} not deleted and still selected.${left.some((r) => r.dataset.dir === 'true') ? ' A folder may have lost part of what was in it.' : ''}`,
        answer
      );
    });
  }

  function sendSelectionTo(verb, rows) {
    const [action, done] = verb === 'Copy' ? ['copy', 'copied'] : ['move', 'moved'];
    destinationModal(
      verb,
      items(rows.length),
      async (dest) => {
        const answer = await sendSelection(action, { paths: rows.map((r) => r.dataset.path), dest });
        if (!answer) return false;
        if (!answer.failed) {
          return copyDone(`${items(answer.done)} ${done} to ${dest || 'the top folder'}.`, answer.leftOut, reload);
        }
        // Opened after this dialog is closed, so the focus comes back to the page.
        setTimeout(() => {
          selection.set(failedRows(rows, answer));
          showFailed(
            answer.done
              ? `Some Items Were Not ${verb === 'Copy' ? 'Copied' : 'Moved'}`
              : `Nothing Was ${verb === 'Copy' ? 'Copied' : 'Moved'}`,
            `${answer.done ? `${items(answer.done)} ${done}, ` : ''}${items(answer.failed)} not ${done}.${answer.leftOut ? ` ${answer.leftOut}` : ''}`,
            answer,
            { onClose: () => answer.done && location.reload() }
          );
        });
      },
      { several: true }
    );
  }

  async function zipSelection(btn, rows) {
    await barBusy(btn, 'Preparing…', async () => {
      const answer = await sendSelection('zip', { paths: rows.map((r) => r.dataset.path) });
      if (!answer) return;
      const start = () => {
        location.href = `${base}/selection/zip/${answer.token}`;
      };
      if (!answer.failed) {
        start();
        return toast(`Downloading ${items(answer.done)} (${fmtBytes(answer.bytes)}) as one zip.`);
      }
      selection.set(failedRows(rows, answer));
      showFailed(
        answer.done ? 'Some Items Are Not in the Zip' : 'Nothing to Download',
        answer.done
          ? `${items(answer.done)} can be downloaded, ${items(answer.failed)} can't.`
          : 'None of the selected items can be downloaded.',
        answer,
        { actions: answer.done ? [{ label: 'Download the Rest', kind: 'primary', onClick: start }] : [] }
      );
    });
  }

  /** One action at a time: the whole bar waits, and the button that was pressed says what it does. */
  async function barBusy(btn, label, fn) {
    const others = [...bar.querySelectorAll('button')].filter((b) => b !== btn);
    for (const b of others) b.disabled = true;
    try {
      await withBusy(btn, label, fn);
    } finally {
      for (const b of others) b.disabled = false;
    }
  }

  bar?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-selection]');
    if (!btn) return;
    const rows = selection.rows();
    const action = btn.dataset.selection;
    if (action === 'clear') selection.set([]);
    else if (action === 'delete') deleteSelection(btn, rows);
    else if (action === 'zip') zipSelection(btn, rows);
    else sendSelectionTo(action === 'copy' ? 'Copy' : 'Move', rows);
  });
  document.addEventListener('keydown', (e) => {
    // Esc belongs to an open dialog, menu or field first.
    if (e.key !== 'Escape' || e.defaultPrevented || !selection || bar.hidden) return;
    if (document.querySelector('[role="dialog"], [role="menu"]')) return;
    selection.set([]);
  });

  // Rename/move/copy live in the row overflow menu, which dropdown.js portals
  // to <body> - so these are document-delegated and carry their own data-path.
  document.addEventListener('click', (e) => {
    const act = e.target.closest('[data-file-rename], [data-file-move], [data-file-copy]');
    if (!act || !act.dataset.path) return;
    const { path, name } = act.dataset;
    if (act.hasAttribute('data-file-rename')) renameModal(path, name);
    else {
      const [verb, url, done] = act.hasAttribute('data-file-move')
        ? ['Move', `${base}/move`, 'Moved']
        : ['Copy', `${base}/copy`, 'Copied'];
      destinationModal(verb, name, async (dest) => {
        const res = await post(url, { path, dest });
        if (!res) return false;
        copyDone(`${done} to ${res.path}.`, res.leftOut, reload);
      });
    }
  });

  // ---- Text editor (modal textarea) ----
  const LANG_BY_EXT = {
    properties: 'Properties',
    json: 'JSON',
    json5: 'JSON5',
    yml: 'YAML',
    yaml: 'YAML',
    toml: 'TOML',
    txt: 'Text',
    md: 'Markdown',
    mcfunction: 'mcfunction',
    cfg: 'Config',
    conf: 'Config',
    ini: 'INI',
    js: 'JavaScript',
    ts: 'TypeScript',
    sh: 'Shell',
    xml: 'XML',
    html: 'HTML',
    css: 'CSS',
    log: 'Log',
  };

  async function openEditor(path, name, gotoLine = 0) {
    const res = await fetch(`${base}/read?path=${encodeURIComponent(path)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      return toast(data.error || friendlyError(res, { action: 'open this file' }), { kind: 'error', timeout: 8000 });
    }
    const ext = (name.split('.').pop() || '').toLowerCase();
    const lang = LANG_BY_EXT[ext] || (ext ? ext.toUpperCase() : 'Text');
    const lineCount = data.content.split('\n').length;
    const content = document.createElement('div');
    content.innerHTML = `
      <div class="mb-1 flex items-center gap-2 text-xs text-ink-faint">
        <span class="badge">${escapeHtml(lang)}</span>
        <span>${lineCount} line${lineCount === 1 ? '' : 's'} · ${fmtBytes(data.size)}</span>
        <label class="ml-auto flex cursor-pointer items-center gap-1.5"><input type="checkbox" class="msm-check" data-ed-wrap> Wrap</label>
      </div>
      <textarea class="input h-96 w-full resize-y whitespace-pre font-mono text-xs leading-relaxed" spellcheck="false" wrap="off"></textarea>
      <p class="help mt-2">${escapeHtml(path)}. Tab inserts a tab; saves are written safely in one step.</p>`;
    const textarea = content.querySelector('textarea');
    textarea.value = data.content;
    content.querySelector('[data-ed-wrap]').addEventListener('change', (e) => {
      const on = e.target.checked;
      textarea.setAttribute('wrap', on ? 'soft' : 'off');
      textarea.classList.toggle('whitespace-pre', !on);
      textarea.classList.toggle('whitespace-pre-wrap', on);
    });
    // Tab should indent, not move focus out of the editor.
    textarea.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab' || e.shiftKey) return;
      e.preventDefault();
      const { selectionStart: s, selectionEnd: en } = textarea;
      textarea.setRangeText('\t', s, en, 'end');
    });
    openModal({
      title: `Edit ${name}`,
      content,
      size: 'lg',
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Save',
          kind: 'primary',
          busyLabel: 'Saving…',
          onClick: async () => {
            const saved = await post(`${base}/write`, { path, content: textarea.value });
            if (!saved) return false;
            toast(
              `${name} saved (${fmtBytes(saved.size)}).${saved.protectedFromPackOverrides ? ' It came with the modpack. Pack updates leave it as it is now.' : ''}`
            );
            reload();
          },
        },
      ],
    });
    textarea.focus();
    if (gotoLine > 0) {
      // Put the caret at the start of the target line and scroll it into view.
      const offset =
        textarea.value
          .split('\n')
          .slice(0, gotoLine - 1)
          .join('\n').length + (gotoLine > 1 ? 1 : 0);
      textarea.setSelectionRange(offset, offset);
      const approxLineHeight = 16;
      textarea.scrollTop = Math.max(0, (gotoLine - 3) * approxLineHeight);
    }
  }

  function renameModal(path, name) {
    const content = document.createElement('div');
    content.innerHTML = `
      <label class="label">New name</label>
      <input class="input" data-rn-name autocomplete="off">`;
    const input = content.querySelector('[data-rn-name]');
    input.value = name;
    openModal({
      title: `Rename ${name}`,
      content,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Rename',
          kind: 'primary',
          busyLabel: 'Renaming…',
          onClick: async () => {
            const newName = input.value.trim();
            if (!newName || newName === name) return false;
            const res = await post(`${base}/rename`, { path, newName });
            if (!res) return false;
            toast(`Renamed to "${newName}".`);
            reload();
          },
        },
      ],
    });
    input.select();
  }

  /** Ask for a folder; `send(dest)` does the work, and false keeps the dialog open. */
  function destinationModal(verb, name, send, { several = false } = {}) {
    const content = document.createElement('div');
    content.innerHTML = `
      <label class="label">Destination folder (relative to the root)</label>
      <input class="input font-mono" data-dst placeholder="e.g. world/datapacks (leave empty for the root)" autocomplete="off">
      <p class="help">${verb === 'Copy' ? 'Copies' : 'Moves'} ${several ? 'them' : `"${escapeHtml(name)}"`} into the folder. It must already exist.</p>`;
    const input = content.querySelector('[data-dst]');
    input.value = currentPath;
    openModal({
      title: `${verb} ${name}`,
      content,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: verb,
          kind: 'primary',
          busyLabel: verb === 'Copy' ? 'Copying…' : 'Moving…',
          onClick: () => send(input.value.trim()),
        },
      ],
    });
    input.focus();
  }

  async function post(url, body) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) {
        toast(data.error || friendlyError(res, { action: 'complete that file action' }), {
          kind: 'error',
          timeout: 9000,
        });
        return null;
      }
      return data;
    } catch {
      toast(friendlyError(null, { action: 'complete that file action' }), { kind: 'error' });
      return null;
    }
  }
}
