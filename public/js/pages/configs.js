import { enhanceCards } from '../lib/cardList.js';
import { changeValues, keepLineEnds, parseConfig } from '../lib/configText.js';
import { fieldError } from '../lib/forms.js';
import { jsonProblem } from '../lib/jsonProblem.js';
import { withBusy } from '../lib/loading.js';
import { foldText, searchTerms } from '../lib/tableModel.js';
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { openModal } from '../lib/modal.js';
import { escapeHtml } from '../lib/format.js';
import { confirmDialog } from '../lib/confirm.js';
import { runTask } from '../lib/progress.js';

const root = document.querySelector('[data-mod-configs]');
enhanceCards(document.querySelector('[data-cards]'));
root?.addEventListener('click', (event) => {
  const button = event.target.closest('[data-open-mod-config]');
  if (button) withBusy(button, () => openConfig(button.dataset.path));
});

async function request(url, options) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) {
    throw Object.assign(new Error(data.error || friendlyError(response)), { code: data.code });
  }
  return data;
}

const fileUrl = (filePath) => `/api/servers/${root.dataset.serverId}/configs/file?path=${encodeURIComponent(filePath)}`;

async function openConfig(filePath) {
  try {
    showEditor(await request(fileUrl(filePath)));
  } catch (error) {
    toast(error.message || friendlyError(error, { action: 'load this config' }), { kind: 'error' });
  }
}

function showEditor({ path: filePath, content: original, version, readOnly, maxBytes, descriptions = {} }) {
  const extension = `.${filePath.split('.').pop().toLowerCase()}`;
  // The file as it would be saved now. The form and Raw both change this text, never a copy made from its values.
  let text = original;
  let parsed = readOnly ? null : parseConfig(text, extension, descriptions);
  const wrongJson = (json) => jsonProblem(json.replace(/^\ufeff/, ''), { comments: extension === '.jsonc' });
  // A file that was no valid JSON to begin with may stay so.
  const isJson = ['.json', '.jsonc'].includes(extension) && !wrongJson(original);
  const problem = () => (isJson ? wrongJson(raw.value) : '');
  const dialog = document.createElement('div');
  dialog.innerHTML = `
    <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
      <p class="min-w-0 font-mono text-xs text-ink-faint [overflow-wrap:anywhere]">${escapeHtml(filePath)}</p>
      <div class="seg" role="group" aria-label="Editor mode">
        <button type="button" class="seg-btn" data-mode="form" ${parsed ? '' : 'disabled'}>Form</button>
        <button type="button" class="seg-btn" data-mode="raw">Raw</button>
      </div>
    </div>
    <div data-editor-form>${renderForm(parsed)}</div>
    <div data-editor-raw-box>
      ${parsed ? '' : `<p class="help mb-2 mt-0">${readOnly ? NOT_UTF8 : NO_FORM}</p>`}
      <textarea class="input min-h-80 w-full resize-y font-mono text-xs" data-editor-raw spellcheck="false" aria-label="File contents"></textarea>
    </div>
    <p class="help mt-3">Some settings only take effect after the server restarts.</p>`;
  const raw = dialog.querySelector('[data-editor-raw]');
  const rawBox = dialog.querySelector('[data-editor-raw-box]');
  const form = dialog.querySelector('[data-editor-form]');
  let mode = parsed ? 'form' : 'raw';
  raw.value = text;
  raw.readOnly = Boolean(readOnly);
  syncMode();

  dialog.querySelectorAll('[data-mode]').forEach((button) =>
    button.addEventListener('click', () => {
      if (button.dataset.mode === mode) return;
      if (mode === 'form') {
        if (!numbersFit(form) || !takeForm()) return;
        raw.value = text;
      } else {
        takeRaw();
        const next = parseConfig(text, extension, descriptions);
        if (!next) {
          sayRawIsWrong();
          return; // the text stays in sight, with what is wrong with it
        }
        fieldError(raw);
        parsed = next;
        form.innerHTML = renderForm(parsed);
      }
      mode = button.dataset.mode;
      syncMode();
    })
  );

  function syncMode() {
    rawBox.classList.toggle('hidden', mode !== 'raw');
    form.classList.toggle('hidden', mode !== 'form');
    dialog
      .querySelectorAll('[data-mode]')
      .forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.mode === mode)));
  }

  /** Put what was changed in the form into the text. False after saying beside a field why it can't be. */
  function takeForm() {
    const result = changeValues(parsed, changedFields(form));
    for (const field of form.querySelectorAll('[data-field]')) fieldError(field);
    if (result.errors) {
      sayFieldIsWrong(form, result.errors);
      return false;
    }
    text = result.text;
    return true;
  }

  function takeRaw() {
    text = keepLineEnds(text, raw.value);
  }

  const save = (from) =>
    request(fileUrl(filePath), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: filePath, content: text, version: from }),
    });

  /** The server or somebody else wrote the file meanwhile: only a yes saves over that. */
  async function saveAnyway() {
    const { version: now } = await request(fileUrl(filePath));
    const ok = await confirmDialog({
      title: 'Save over the newer file?',
      message:
        'This file changed since you opened it. The server or somebody else saved it. Saving now replaces those changes with what you have here.',
      detail: filePath,
      confirmLabel: 'Save Anyway',
      danger: true,
    });
    return ok ? save(now) : null;
  }

  function sayRawIsWrong() {
    fieldError(raw, problem() || 'No settings were found in this text.');
    raw.focus();
  }

  form.addEventListener('input', (event) => {
    if (event.target.matches('[data-settings-search]')) searchSettings(form, event.target.value);
  });

  openModal({
    title: filePath.split('/').pop(),
    content: dialog,
    size: 'lg',
    actions: [
      { label: 'Close', kind: 'ghost' },
      !readOnly && {
        label: 'Save Changes',
        kind: 'primary',
        busyLabel: 'Saving…',
        onClick: async () => {
          if (mode === 'form' && !numbersFit(form)) return false;
          if (mode === 'raw' && problem()) {
            sayRawIsWrong();
            return false;
          }
          try {
            if (mode === 'raw') takeRaw();
            else if (!takeForm()) return false;
            if (new TextEncoder().encode(text).length > maxBytes) throw new Error(TOO_LARGE);
            const saved = await save(version).catch((error) => {
              if (error.code !== 'FILE_CHANGED') throw error;
              return saveAnyway();
            });
            if (!saved) return false;
            if (saved.unchanged) {
              toast('Nothing was changed, so the file stays as it is.', { kind: 'info' });
              return undefined;
            }
            toast(
              saved.protectedFromPackOverrides
                ? `Config saved. Restarts and pack updates from ${saved.platform} leave it as it is.`
                : `Config saved.${saved.packReplaces ? ` ${saved.packReplaces}` : ''}`,
              saved.packReplaces ? { kind: 'warn', timeout: 12000 } : undefined
            );
          } catch (error) {
            toast(error.message || friendlyError(error, { action: 'save this config' }), { kind: 'error' });
            return false;
          }
        },
      },
    ].filter(Boolean),
  });
}

const TOO_LARGE = 'This config would be larger than 2 MB, the most the panel can open, so it was not saved.';
const NOT_UTF8 =
  'This file is not saved as UTF-8, and saving it here would damage its special characters. Download it from the Files tab to edit it.';
const NO_FORM = 'The settings in this file cannot be shown as a form, so here is the file itself.';
const SEARCH_FROM = 12;

function renderForm(parsed) {
  if (!parsed) return '';
  const search =
    parsed.fields.length >= SEARCH_FROM
      ? '<input class="input mb-3" type="search" data-settings-search placeholder="Search settings…" aria-label="Search settings" autocomplete="off" spellcheck="false">'
      : '';
  return `${search}<div class="grid gap-2">${renderFields(parsed)}</div><p class="hidden p-6 text-center text-sm text-ink-faint" data-no-settings></p>`;
}

/** Show only the settings that fit, with their groups open; without a search every group closes again. */
function searchSettings(form, text) {
  const terms = searchTerms(text);
  let shown = 0;
  const groups = form.querySelectorAll('details');
  for (const group of groups) {
    let inGroup = 0;
    for (const row of group.querySelectorAll('[data-setting]')) {
      const fits = terms.every((term) => foldText(row.dataset.setting).includes(term));
      row.classList.toggle('hidden', !fits);
      if (fits) inGroup += 1;
    }
    group.classList.toggle('hidden', !inGroup);
    group.open = groups.length === 1 || Boolean(terms.length && inGroup);
    shown += inGroup;
  }
  const none = form.querySelector('[data-no-settings]');
  none.classList.toggle('hidden', shown > 0);
  none.textContent = `No setting matches "${text.trim()}".`;
}

/** Go to a setting that keeps the form from being saved. */
function bringUp(form, input) {
  // A search may hide the very setting that is wrong: Save would seem to do nothing.
  if (input.closest('.hidden')) {
    form.querySelector('[data-settings-search]').value = '';
    searchSettings(form, '');
  }
  input.closest('details').open = true;
  input.focus({ preventScroll: true });
  input.scrollIntoView({ block: 'center' });
}

/** Every number is one: an emptied field would be saved as 0. Says it beside the first that isn't. */
function numbersFit(form) {
  let first = null;
  for (const input of form.querySelectorAll('input[type="number"]')) {
    const bad = input.validity.badInput || input.value === '';
    fieldError(input, bad ? 'Enter a number.' : '');
    if (bad) first ||= input;
  }
  if (!first) return true;
  bringUp(form, first);
  return false;
}

/** What a person changed: a field's place in the file -> its new value. A value nobody touched is not in it. */
function changedFields(form) {
  const changes = new Map();
  for (const field of form.querySelectorAll('[data-field]')) {
    const isBox = field.type === 'checkbox';
    if (isBox ? field.checked !== field.defaultChecked : field.value !== field.defaultValue)
      changes.set(Number(field.dataset.field), isBox ? field.checked : field.value);
  }
  return changes;
}

/** Say beside each field why its value can't be written, and bring the first into view. */
function sayFieldIsWrong(form, errors) {
  for (const [index, message] of errors) fieldError(form.querySelector(`[data-field="${index}"]`), message);
  const first = form.querySelector(`[data-field="${Math.min(...errors.keys())}"]`);
  bringUp(form, first);
}

/** The control for one setting. */
function control({ kind, value }, index, describedBy) {
  const start = `id="config-field-${index}" ${describedBy}`;
  const size = 'w-36 min-w-0 px-2 py-1 text-sm sm:w-48';
  if (kind === 'locked') {
    const oneLine = String(value).replace(/\s+/g, ' ');
    return `<input ${start} class="input ${size} font-mono opacity-70" readonly value="${escapeHtml(oneLine.slice(0, 200))}">
      <p class="mt-1 w-36 text-xs text-ink-faint sm:w-48">Change this one in Raw.</p>`;
  }
  if (kind === 'boolean')
    return `<input ${start} class="msm-check shrink-0" type="checkbox" data-field="${index}" ${value ? 'checked' : ''}>`;
  // The line break after the tag is the one the browser leaves out.
  if (value.includes('\n'))
    return `<textarea ${start} class="input ${size} resize-y" rows="3" spellcheck="false" data-field="${index}">\n${escapeHtml(value)}</textarea>`;
  const type = kind === 'number' ? 'type="number" step="any"' : 'type="text" autocomplete="off" spellcheck="false"';
  return `<input ${start} class="input ${size}${kind === 'literal' ? ' font-mono' : ''}" data-field="${index}" ${type} value="${escapeHtml(value)}">`;
}

function renderFields(parsed) {
  const groups = new Map();
  parsed.fields.forEach((field, index) => {
    const { group } = field;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push({ field, index });
  });
  return (
    [...groups.entries()]
      .map(
        ([group, fields]) => `
    <details class="card overflow-hidden" ${groups.size === 1 ? 'open' : ''}>
      <summary class="flex cursor-pointer items-center justify-between gap-3 px-3 py-2.5 text-sm font-semibold hover:bg-raised">
        <span class="min-w-0 truncate" title="${escapeHtml(group)}">${escapeHtml(group)}</span>
        <span class="badge shrink-0">${fields.length} ${fields.length === 1 ? 'setting' : 'settings'}</span>
      </summary>
      <div class="border-t border-line px-3 pb-2">
        ${fields
          .map(({ field, index }) => {
            const { key } = field;
            const description = field.description
              ? `<p id="config-description-${index}" class="mt-0.5 max-w-prose text-xs leading-relaxed text-ink-faint">${escapeHtml(field.description)}</p>`
              : '';
            const describedBy = field.description ? `aria-describedby="config-description-${index}"` : '';
            return `<div class="flex min-w-0 items-center gap-4 border-b border-line py-2 last:border-b-0" data-setting="${escapeHtml(`${group} ${key} ${field.description || ''}`)}"><div class="min-w-0 flex-1"><label class="block text-sm font-medium text-ink [overflow-wrap:anywhere]" for="config-field-${index}">${escapeHtml(key)}</label>${description}</div><div class="shrink-0">${control(field, index, describedBy)}</div></div>`;
          })
          .join('')}
      </div>
    </details>`
      )
      .join('') || '<p class="help">No editable settings were found in this file.</p>'
  );
}

// Files You Changed: give one back to the pack, as the installed version has it.
root?.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-use-pack-file]');
  if (!button) return;
  const { path } = button.dataset;
  const ok = await confirmDialog({
    title: "Use the pack's file?",
    message: `${path} goes back to what the installed pack version has, and pack updates change it again. What you changed in it is lost.`,
    confirmLabel: "Use the Pack's",
    danger: true,
  });
  if (!ok) return;
  try {
    const result = await runTask({
      title: "Getting the pack's file…",
      start: async () =>
        (
          await request(`/api/servers/${root.dataset.serverId}/configs/use-pack`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path }),
          })
        ).taskId,
    });
    toast(
      result.restored
        ? `${path} is the pack's again. Restart the server to use it.`
        : `The installed pack version has no ${path}, so your file stays. Pack updates can change it from now on.`
    );
    setTimeout(() => location.reload(), 900);
  } catch (error) {
    if (error.dismissed) return; // progress hidden: the task tray takes over
    toast(error.message || "The pack's file could not be fetched. Please try again.", { kind: 'error', timeout: 9000 });
  }
});
