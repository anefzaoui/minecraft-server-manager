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
import { boxLabel, elsewhereNote } from '../lib/picks.js';
import { enhanceTable } from '../lib/dataTable.js';
import { fieldError } from '../lib/forms.js';
import { askText } from '../lib/ask.js';
import { request } from '../lib/request.js';
import { keepLineEnds } from '../lib/lineEnds.js';
import { NOT_UTF8, UNCHANGED, saveTextFile } from '../lib/textFile.js';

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
    askText({
      title: 'New Folder',
      label: 'Folder name',
      placeholder: 'new-folder',
      required: 'Give the folder a name.',
      submit: 'Create',
      busy: 'Creating…',
      run: async (name) => {
        await request('POST', `${base}/mkdir`, { path: join(currentPath, name) }, 'create that folder');
        toast(`Folder "${name}" created.`);
        reload();
      },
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
      fieldError(q, term.length < 2 ? 'Enter at least 2 characters.' : '');
      if (term.length < 2) {
        q.focus();
        return false;
      }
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
          results.innerHTML = `<div class="p-3 text-danger">${escapeHtml(data.error || friendlyError(res, { action: 'search these files' }))}</div>`;
          return false;
        }
      } catch {
        results.innerHTML = `<div class="p-3 text-danger">${escapeHtml(friendlyError(null, { action: 'search these files' }))}</div>`;
        return false;
      }
      if (!data.matches.length) {
        results.innerHTML = `<div class="p-3 text-ink-faint">Nothing here contains "${escapeHtml(term)}".</div>`;
        return false;
      }
      results.innerHTML =
        data.matches
          .map(
            (m) => `
        <button type="button" class="flex w-full flex-col gap-x-2 border-b border-line px-3 py-1.5 text-left last:border-0 hover:bg-inset sm:flex-row sm:items-baseline" data-fs-open="${escapeHtml(m.path)}" data-fs-line="${m.line}">
          <span class="min-w-0 max-w-full truncate font-mono text-xs text-link sm:max-w-1/2 sm:shrink-0">${escapeHtml(m.path)}:${m.line}</span>
          <span class="min-w-0 max-w-full flex-1 truncate font-mono text-xs text-ink-faint">${escapeHtml(m.text)}</span>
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
      submitOnEnter: true,
      guard: false,
      actions: [
        { label: 'Close', kind: 'ghost' },
        { label: 'Search', kind: 'primary', busyLabel: 'Searching…', onClick: run },
      ],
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
        // A folder no scan has measured yet has no size to speak of.
        detail: isDir && !Number(size) ? '' : `${fmtBytes(size)} will be freed.`,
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
        '<td data-th="" colspan="4" class="text-ink-faint"><p class="w-full py-8 text-center text-sm">This folder is empty. Upload files or create a folder above.</p></td>';
      tbody.appendChild(tr);
    }
  }

  // ---- Several items at once ----
  const table = document.getElementById('files-table');
  const list = table && enhanceTable(table);
  const bar = document.getElementById('files-selection');
  const items = (n) => `${n} ${n === 1 ? 'item' : 'items'}`;
  let elsewhere = 0; // how many of the selected are on other pages of the list
  let working = false; // an action of the bar runs, with its buttons off
  const selection =
    table &&
    bar &&
    createSelection({
      table,
      row: '[data-file-row]',
      box: '[data-file-select]',
      all: [...rootEl.querySelectorAll('[data-file-select-all]')],
      listed: () => list.matching().filter((tr) => tr.isConnected),
      shown: () => list.shown().filter((tr) => tr.isConnected),
      onChange: (count, more) => {
        ({ elsewhere } = more);
        const everything = bar.querySelector('[data-selection="all"]');
        // Focus must not vanish with the bar, or with a button of it that goes.
        const at = document.activeElement;
        if (everything.contains(at) && !more.offer) bar.querySelector('[data-selection="clear"]').focus();
        if (!count && (bar.contains(at) || (working && at === document.body))) {
          [...rootEl.querySelectorAll('[data-file-select-all]')].find((el) => el.offsetParent && !el.disabled)?.focus();
        }
        bar.hidden = count === 0;
        document.getElementById('files-selection-count').textContent = count
          ? `${items(count)} selected${elsewhere ? `, ${elsewhere} on other pages` : ''}`
          : '';
        const words = rootEl.querySelector('[data-file-select-words]');
        if (words) words.textContent = boxLabel(list.matching().length, list.shown().length);
        everything.hidden = !more.offer;
        everything.textContent = `Select All ${more.offer}`;
      },
    });
  if (selection) table.addEventListener('msm:table', () => selection.update());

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
      message: `Deletes them permanently. ${elsewhereNote(elsewhere)}`.trim(),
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
    working = true;
    try {
      await withBusy(btn, label, fn);
    } finally {
      working = false;
      for (const b of others) b.disabled = false;
    }
  }

  bar?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-selection]');
    if (!btn) return;
    const rows = selection.rows();
    const action = btn.dataset.selection;
    if (action === 'clear') selection.set([]);
    else if (action === 'all') selection.setAll();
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
        const res = await request('POST', url, { path, dest }, `${verb.toLowerCase()} that item`);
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
    const readUrl = `${base}/read?path=${encodeURIComponent(path)}`;
    let data;
    try {
      data = await request('GET', readUrl, undefined, 'open this file');
    } catch (error) {
      return toast(error.message, { kind: 'error', timeout: 8000 });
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
      ${data.readOnly ? `<p class="notice notice-warn my-2 text-sm">${NOT_UTF8} Download it to edit it on your computer.</p>` : ''}
      <textarea class="input h-96 w-full resize-y whitespace-pre font-mono text-xs leading-relaxed" spellcheck="false" wrap="off" aria-label="File contents"></textarea>
      <p class="help mt-2 [overflow-wrap:anywhere]">${escapeHtml(path)}${data.readOnly ? '' : '. Tab inserts a tab. Line ends stay as the file has them.'}</p>`;
    const textarea = content.querySelector('textarea');
    textarea.value = data.content;
    textarea.readOnly = data.readOnly;
    content.querySelector('[data-ed-wrap]').addEventListener('change', (e) => {
      const on = e.target.checked;
      textarea.setAttribute('wrap', on ? 'soft' : 'off');
      textarea.classList.toggle('whitespace-pre', !on);
      textarea.classList.toggle('whitespace-pre-wrap', on);
    });
    // Tab should indent, not move focus out of the editor.
    textarea.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab' || e.shiftKey || data.readOnly) return;
      e.preventDefault();
      const { selectionStart: s, selectionEnd: en } = textarea;
      textarea.setRangeText('\t', s, en, 'end');
    });
    openModal({
      title: `${data.readOnly ? 'View' : 'Edit'} ${name}`,
      content,
      size: 'lg',
      actions: [
        { label: data.readOnly ? 'Close' : 'Cancel', kind: 'ghost' },
        data.readOnly && {
          label: 'Download',
          kind: 'primary',
          onClick: () => {
            location.href = `${base}/download?path=${encodeURIComponent(path)}`;
          },
        },
        !data.readOnly && {
          label: 'Save',
          kind: 'primary',
          busyLabel: 'Saving…',
          onClick: async () => {
            const content = keepLineEnds(data.content, textarea.value);
            let saved;
            try {
              saved = await saveTextFile({ ...data, path }, content, { readUrl, method: 'POST', url: `${base}/write` });
            } catch (error) {
              toast(error.message, { kind: 'error', timeout: 9000 });
            }
            if (!saved) return false;
            if (saved.unchanged) return void toast(UNCHANGED, { kind: 'info' });
            toast(
              `${name} saved (${fmtBytes(saved.size)}).${saved.protectedFromPackOverrides ? ' It came with the modpack. Pack updates leave it as it is now.' : ''}`
            );
            reload();
          },
        },
      ].filter(Boolean),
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
    askText({
      title: `Rename ${name}`,
      label: 'New name',
      value: name,
      file: true,
      required: 'Enter a name first.',
      submit: 'Rename',
      busy: 'Renaming…',
      run: async (newName) => {
        await request('POST', `${base}/rename`, { path, newName }, 'rename that item');
        toast(`Renamed to "${newName}".`);
        reload();
      },
    });
  }

  /** Ask for a folder; `send(dest)` does the work, and false keeps the dialog open. */
  function destinationModal(verb, name, send, { several = false } = {}) {
    askText({
      title: `${verb} ${name}`,
      label: 'Destination folder',
      value: currentPath,
      placeholder: 'e.g. world/datapacks',
      help: `${verb === 'Copy' ? 'Copies' : 'Moves'} ${several ? 'them' : `"${name}"`} into this folder, which must already exist. Write the whole path from the top folder, or leave it empty for the top folder itself. ${several ? elsewhereNote(elsewhere) : ''}`.trim(),
      mono: true,
      unchanged: () => false,
      submit: verb,
      busy: verb === 'Copy' ? 'Copying…' : 'Moving…',
      run: send,
    });
  }
}
