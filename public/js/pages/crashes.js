// Crashes tab: read, copy, download, share, mark, and delete crash reports. The
// page is server-rendered (views/partials/server/crashes.hbs). Reading a report
// updates the badges in place; deleting reloads the page.

import { openModal } from '../lib/modal.js';
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { withBusy } from '../lib/loading.js';
import { confirmDialog } from '../lib/confirm.js';
import { enhanceTable } from '../lib/dataTable.js';
import { boxLabel, createPicks, elsewhereNote } from '../lib/picks.js';

const root = document.querySelector('[data-crashes-server]');
const base = root && `/api/servers/${root.dataset.crashesServer}/crashes`;
// Marking and "All Reports" stop at the newest report shown here, so a crash
// that comes in while the page is open is never cleared unseen.
const through = root && root.dataset.crashThrough;

function init() {
  root.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-crash-action]');
    if (btn) {
      const row = btn.closest('[data-crash-row]');
      withBusy(btn, () => act(btn, row));
      return;
    }
    const readAll = e.target.closest('[data-crash-read-all]');
    if (readAll) withBusy(readAll, markAllRead);
    const deletePick = e.target.closest('[data-crash-delete-picked]');
    if (deletePick) withBusy(deletePick, () => deletePicked());
  });

  // The menu's items are copied out of the page's root when it opens.
  document.addEventListener('click', (e) => {
    const item = e.target.closest('[data-crash-delete-days], [data-crash-delete-all]');
    if (item) deleteMany(item.dataset.crashDeleteDays, Number(item.dataset.count));
  });

  // "click" also covers the keyboard and the label; a tick the browser puts back has none.
  root.addEventListener('click', (e) => {
    if (e.target.matches('[data-crash-pick-all]')) {
      for (const box of shown()) pick(box, e.target.checked);
    } else if (e.target.closest('[data-crash-pick-rest]')) {
      for (const box of listed()) pick(box, true);
      root.querySelector('[data-crash-pick-all]').focus(); // the button goes
    } else if (e.target.matches('[data-crash-pick]')) {
      pick(e.target, e.target.checked);
    } else return;
    syncPicked();
  });
  syncPicked();
  list?.addEventListener('msm:table', syncPicked);
  // Runs after a browser has put its remembered ticks back, and on Back and Forward.
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) picked.clear();
    syncPicked();
  });
}

function act(btn, row) {
  const crash = { id: row.dataset.crashId, filename: row.dataset.crashFile };
  switch (btn.dataset.crashAction) {
    case 'view':
      return openViewer(crash);
    case 'copy':
      return copyTrace(crash);
    case 'download':
      return download(crash);
    case 'share':
      return shareToMclogs(crash, row);
    case 'insights':
      return showInsights(crash, row);
    case 'read':
      return markRead(crash);
    case 'delete':
      return deleteOne(crash, { gone: 'crashGone' in btn.dataset });
    default:
      return undefined;
  }
}

/** One call to the crash API; throws an Error whose message can be shown as is. */
async function api(method, path, action, body) {
  let res;
  try {
    res = await fetch(base + path, {
      method,
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    throw new Error(friendlyError(err, { action }), { cause: err });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action }));
  return data;
}

// ---- Read state -----------------------------------------------------------

const rowsOf = (id) => [...root.querySelectorAll('[data-crash-row]')].filter((r) => r.dataset.crashId === id);

/** Show rows as read, and every badge on the page at the numbers the server gave back. */
function showRead(rows, { unread, alerts }) {
  for (const row of rows) {
    delete row.dataset.crashNew;
    row.classList.remove('border-danger/40');
    const status = row.querySelector('[data-crash-status]');
    status.textContent = 'Read';
    status.classList.remove('badge-danger');
    const cell = status.closest('td');
    if (cell) cell.dataset.values = cell.dataset.values.replace('Unread', 'Read');
    row.querySelector('[data-crash-action="read"]')?.remove();
  }
  for (const el of document.querySelectorAll('[data-crash-badge]')) {
    if (!unread) el.remove();
    else el.textContent = el.dataset.one ? `${unread} ${unread === 1 ? el.dataset.one : el.dataset.many}` : unread;
  }
  for (const el of document.querySelectorAll('[data-health-badge]')) {
    if (!alerts) el.remove();
    else el.textContent = alerts;
  }
  root.querySelector('[data-crash-unread]').textContent = unread;
  if (!unread) root.querySelector('[data-crash-read-all]')?.remove();
}

async function markRead(crash) {
  try {
    showRead(rowsOf(crash.id), await api('POST', `/${crash.id}/viewed`, 'mark that crash report as read'));
  } catch (err) {
    toast(err.message, { kind: 'error' });
  }
}

async function markAllRead() {
  try {
    const data = await api('POST', '/viewed', 'mark the crash reports as read', { through });
    showRead(root.querySelectorAll('[data-crash-new]'), data);
    const { unread } = data; // came in after this page was opened
    toast(
      unread
        ? `The reports shown here are marked as read. ${unread} newer ${unread === 1 ? 'report is' : 'reports are'} unread. Refresh the page to see ${unread === 1 ? 'it' : 'them'}.`
        : 'All crash reports are marked as read.'
    );
  } catch (err) {
    toast(err.message, { kind: 'error' });
  }
}

/** A report's text. For someone who may mark reports, fetching it counts as reading it. */
async function readText(crash) {
  const action = 'load that crash report';
  let res;
  try {
    res = await fetch(`${base}/${crash.id}/text`);
  } catch (err) {
    throw new Error(friendlyError(err, { action }), { cause: err });
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || friendlyError(res, { action }));
  }
  const text = await res.text();
  // The "Mark as Read" button is there only for an unread report and someone who may.
  if (rowsOf(crash.id).some((r) => r.querySelector('[data-crash-action="read"]'))) await markRead(crash);
  return text;
}

// ---- Deleting ---------------------------------------------------------------

// The picked reports, filled only by the person's own clicks. A browser puts
// ticks back by position after a reload, so with a new crash on top a tick can
// land on another report: the boxes only show this list, never decide it.
const picked = createPicks();
const boxes = () => [...root.querySelectorAll('[data-crash-pick]')];
const list = root && root.querySelector('table[data-table]');
const table = list && enhanceTable(list);
const boxesIn = (rows) => rows.map((tr) => tr.querySelector('[data-crash-pick]')).filter(Boolean);
/** What "Delete Selected" works on: the reports the search and filters leave, on every page of the table. */
const listed = () => (table ? boxesIn(table.matching()) : boxes());
/** What the box above the table ticks: the reports on this page of it. */
const shown = () => (table ? boxesIn(table.shown()) : boxes());
const rowOf = (box) => box.closest('[data-crash-row]').dataset;

function pick(box, on) {
  const { crashId, crashFile } = rowOf(box);
  picked.set(crashId, crashFile, on);
}
const idsOf = (list) => list.map((box) => rowOf(box).crashId);
const pickedNow = () => picked.among(idsOf(listed()), idsOf(shown()));

const reports = (n) => `${n} crash ${n === 1 ? 'report' : 'reports'}`;

function syncPicked() {
  const { chosen, all, some, elsewhere, offer } = pickedNow();
  const button = root.querySelector('[data-crash-delete-picked]');
  if (!button) return;
  button.classList.toggle('hidden', !chosen.length);
  button.querySelector('[data-picked-count]').textContent = chosen.length;
  root.querySelector('[data-picked-elsewhere]').textContent = elsewhere ? `${elsewhere} selected on other pages` : '';
  root.querySelector('[data-crash-pick-words]').textContent = boxLabel(listed().length, shown().length);
  const rest = root.querySelector('[data-crash-pick-rest]');
  rest.hidden = !offer;
  rest.textContent = `Select All ${offer}`;
  for (const box of boxes()) box.checked = picked.has(rowOf(box).crashId);
  const pickAll = root.querySelector('[data-crash-pick-all]');
  pickAll.checked = all;
  pickAll.indeterminate = some;
}

/** Ask, delete, and show the page as it is now (without a ?report= that may be gone). */
async function confirmAndDelete({ title, message, detail, confirmLabel, run }) {
  if (!(await confirmDialog({ title, message, detail, confirmLabel, danger: true }))) return;
  const reload = () => location.assign(location.pathname);
  try {
    const { failed } = await run();
    if (!failed) return reload();
    openModal({
      title: 'Some Reports Are Still There',
      size: 'sm',
      content: `<p class="text-sm">The panel could not delete ${reports(failed)}. Check that it may change the files in the server folder, then try again.</p>`,
      actions: [{ label: 'Close', kind: 'primary' }],
      onClose: reload,
    });
  } catch (err) {
    toast(err.message, { kind: 'error' });
  }
}

const NAMED_FILES = 5;
const DELETE_HINT = 'This removes the files from the server folder and cannot be undone.';

function deleteOne(crash, { gone }) {
  return confirmAndDelete({
    title: gone ? 'Clear this crash report?' : 'Delete this crash report?',
    message: gone
      ? `${crash.filename} is no longer in the server folder. This takes it off the list.`
      : `${crash.filename} is removed from the server folder. This cannot be undone.`,
    confirmLabel: gone ? 'Clear Report' : 'Delete Report',
    run: () => api('DELETE', `/${crash.id}`, 'delete that crash report'),
  });
}

function deletePicked() {
  const { chosen, elsewhere } = pickedNow();
  const ids = chosen.map(([id]) => id);
  const files = chosen.map(([, file]) => file);
  const more = files.length - NAMED_FILES;
  return confirmAndDelete({
    title: `Delete ${reports(ids.length)}?`,
    message: `${DELETE_HINT} ${elsewhereNote(elsewhere)}`.trim(),
    detail: files.slice(0, NAMED_FILES).join(', ') + (more > 0 ? `, and ${more} more.` : ''),
    confirmLabel: 'Delete Selected',
    run: () => api('POST', '/delete', 'delete those crash reports', { ids }),
  });
}

/** Everything older than `days`, or every report on the page's list without it. */
function deleteMany(days, count) {
  return confirmAndDelete({
    title: days
      ? `Delete ${reports(count)} older than ${days} days?`
      : `Delete ${count === 1 ? 'the only crash report' : `all ${reports(count)}`}?`,
    message: DELETE_HINT,
    confirmLabel: days ? 'Delete Old Reports' : 'Delete All Reports',
    run: () =>
      days
        ? api('DELETE', `?olderThanDays=${days}`, 'delete the old crash reports')
        : api('POST', '/delete', 'delete the crash reports', { through }),
  });
}

// ---- Copy, download, share --------------------------------------------------

async function copyToClipboard(text, message) {
  if (await window.CD.copyText(text)) toast(message);
}

/** First stacktrace block: the throwable line plus its at/Caused by frames. */
function extractTrace(text) {
  const lines = text.split(/\r?\n/);
  const first = lines.findIndex((l) => /^\s+at\s/.test(l));
  if (first === -1) return text.slice(0, 4000);
  const start = first > 0 && /^\S/.test(lines[first - 1]) ? first - 1 : first;
  let end = first;
  while (end < lines.length && /^(\s+(at\s|\.\.\.)|Caused by:|\s*$)/.test(lines[end])) {
    if (!lines[end].trim() && end + 1 < lines.length && !/^(\s+(at\s|\.\.\.)|Caused by:)/.test(lines[end + 1])) break;
    end++;
  }
  return lines.slice(start, end).join('\n').trimEnd();
}

async function copyTrace(crash) {
  try {
    await copyToClipboard(extractTrace(await readText(crash)), 'Stack trace copied to clipboard.');
  } catch (err) {
    toast(err.message, { kind: 'error' });
  }
}

async function download(crash, preloaded) {
  try {
    const text = preloaded || (await readText(crash));
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = crash.filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (err) {
    toast(err.message, { kind: 'error' });
  }
}

// ---- mclo.gs sharing + insights (both PUBLISH the report - always confirmed) ----

/** Swap the Share button for a permanent paste link once a report is shared. */
function markShared(row, url) {
  if (row.dataset.crashMclogs) return;
  row.dataset.crashMclogs = url;
  const shareBtn = row.querySelector('[data-crash-action="share"]');
  if (shareBtn) {
    const a = document.createElement('a');
    a.className = 'btn btn-ghost btn-sm';
    a.target = '_blank';
    a.rel = 'noopener';
    a.href = url;
    a.textContent = 'mclo.gs Paste';
    shareBtn.replaceWith(a);
  }
}

async function confirmPublish(crash, { analyzing = false } = {}) {
  return confirmDialog({
    title: analyzing ? 'Analyze with mclo.gs?' : 'Share to mclo.gs?',
    message: `${crash.filename} will be uploaded to mclo.gs as a public paste. Anyone with the link can read it.`,
    detail: analyzing
      ? "mclo.gs then runs its automated analysis (known problems with suggested fixes) over the paste. Crash reports can include player names and mod lists, so don't share what you wouldn't post on a forum."
      : "Mod authors and support channels usually ask for exactly this link. Crash reports can include player names and mod lists, so don't share what you wouldn't post on a forum.",
    confirmLabel: analyzing ? 'Publish & Analyze' : 'Publish Paste',
  });
}

async function shareToMclogs(crash, row) {
  if (!(await confirmPublish(crash))) return;
  try {
    const data = await api('POST', `/${crash.id}/share`, 'share that crash report');
    markShared(row, data.url);
    await copyToClipboard(data.url, `Shared: ${data.url} (copied to clipboard).`);
  } catch (err) {
    toast(err.message, { kind: 'error', timeout: 9000 });
  }
}

async function showInsights(crash, row) {
  const alreadyShared = Boolean(row.dataset.crashMclogs);
  if (!alreadyShared && !(await confirmPublish(crash, { analyzing: true }))) return;
  let data;
  try {
    data = await api('POST', `/${crash.id}/insights`, 'analyze that crash report');
  } catch (err) {
    toast(err.message, { kind: 'error', timeout: 9000 });
    return;
  }
  const ins = data.insights;
  markShared(row, ins.url);

  const content = document.createElement('div');
  content.className = 'space-y-3 text-sm';
  const meta = document.createElement('p');
  meta.className = 'text-xs text-ink-faint';
  meta.textContent = [ins.type, ins.version].filter(Boolean).join(' · ') || 'Automated analysis by mclo.gs';
  content.appendChild(meta);

  if (!ins.problems.length) {
    const p = document.createElement('p');
    p.className = 'text-ink-soft';
    p.textContent =
      'mclo.gs found no known problems in this report. The paste link below is still handy for support channels.';
    content.appendChild(p);
  }
  for (const problem of ins.problems) {
    const box = document.createElement('div');
    box.className = 'rounded-md border border-warn/40 bg-raised p-2.5';
    const title = document.createElement('div');
    title.className = 'font-medium text-warn';
    title.textContent = problem.message + (problem.counter > 1 ? ` (×${problem.counter})` : '');
    box.appendChild(title);
    for (const s of problem.solutions) {
      const li = document.createElement('div');
      li.className = 'mt-1 pl-3 text-xs text-ink-soft';
      li.textContent = `→ ${s}`;
      box.appendChild(li);
    }
    content.appendChild(box);
  }
  if (ins.information.length) {
    const dl = document.createElement('div');
    dl.className = 'grid gap-x-4 gap-y-0.5 text-xs text-ink-faint sm:grid-cols-2';
    for (const i of ins.information) {
      const row = document.createElement('div');
      row.textContent = `${i.label}: ${i.value}`;
      dl.appendChild(row);
    }
    content.appendChild(dl);
  }

  openModal({
    title: ins.title || 'mclo.gs Analysis',
    size: 'lg',
    content,
    actions: [
      {
        label: 'Open Paste',
        kind: 'ghost',
        onClick: () => {
          window.open(ins.url, '_blank', 'noopener');
          return false;
        },
      },
      { label: 'Close', kind: 'primary' },
    ],
  });
}

async function openViewer(crash) {
  let text;
  try {
    text = await readText(crash);
  } catch (err) {
    toast(err.message, { kind: 'error' });
    return;
  }

  openModal({
    title: crash.filename,
    size: 'lg',
    content: renderReport(text),
    actions: [
      {
        label: 'Copy Full Report',
        kind: 'ghost',
        onClick: () => {
          copyToClipboard(text, 'Full report copied to clipboard.');
          return false;
        },
      },
      {
        label: 'Copy Stack Trace',
        kind: 'ghost',
        onClick: () => {
          copyToClipboard(extractTrace(text), 'Stack trace copied to clipboard.');
          return false;
        },
      },
      {
        label: 'Download',
        kind: 'primary',
        onClick: () => {
          download(crash, text);
          return false;
        },
      },
    ],
  });
}

/** Build the highlighted, section-collapsible report view (DOM only - no innerHTML of report text). */
function renderReport(text) {
  const isSectionStart = (l) => /^--\s.+\s--$/.test(l.trim()) || /^A detailed walkthrough/.test(l);
  const lines = text.split(/\r?\n/);

  // Split into head + sections
  const sections = [];
  let current = { title: null, lines: [] };
  for (const line of lines) {
    if (isSectionStart(line)) {
      sections.push(current);
      current = { title: line.trim(), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  sections.push(current);

  const wrap = document.createElement('div');
  const pre = document.createElement('pre');
  pre.className = 'console max-h-[65vh] overflow-auto whitespace-pre-wrap break-words p-3 text-xs leading-relaxed';

  const isImportant = (l) => /^Description:/.test(l) || /^\S[\w.$ ]*(Exception|Error)(:|\b)/.test(l);
  const appendLines = (parent, sectionLines) => {
    for (const line of sectionLines) {
      const div = document.createElement('div');
      if (isImportant(line)) div.className = 'font-semibold text-danger';
      div.textContent = line || ' ';
      parent.appendChild(div);
    }
  };

  for (const s of sections) {
    if (s.title === null) {
      appendLines(pre, s.lines); // head block, always visible
      continue;
    }
    const details = document.createElement('details');
    // The huge system-details / walkthrough blocks start collapsed.
    details.open = !/System Details|detailed walkthrough/i.test(s.title);
    const summary = document.createElement('summary');
    summary.className = 'cursor-pointer select-none font-semibold text-link';
    summary.textContent = s.title;
    details.appendChild(summary);
    const body = document.createElement('div');
    body.className = 'pl-3';
    appendLines(body, s.lines);
    details.appendChild(body);
    pre.appendChild(details);
  }

  wrap.appendChild(pre);
  return wrap;
}

if (root) init(); // last, once everything above is defined
