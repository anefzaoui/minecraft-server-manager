import { enhanceCards } from '../lib/cardList.js';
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
  if (!response.ok || data.ok === false) throw new Error(data.error || friendlyError(response));
  return data;
}

async function openConfig(filePath) {
  try {
    const data = await request(
      `/api/servers/${root.dataset.serverId}/configs/file?path=${encodeURIComponent(filePath)}`
    );
    showEditor(data.path, data.content, data.descriptions || {});
  } catch (error) {
    toast(error.message || friendlyError(error, { action: 'load this config' }), { kind: 'error' });
  }
}

function parseConfig(content, extension, descriptions = {}) {
  if (['.json', '.jsonc'].includes(extension)) {
    try {
      const value = JSON.parse(content);
      if (!value || typeof value !== 'object') return null;
      const fields = [];
      flatten(value, [], fields, descriptions);
      return { kind: 'json', value, fields };
    } catch {
      return null;
    }
  }
  if (['.toml', '.ini', '.cfg', '.conf', '.properties'].includes(extension)) {
    const lines = content.split(/\r?\n/);
    const fields = [];
    let section = '';
    let comments = [];
    lines.forEach((line, index) => {
      const sectionMatch = /^\s*\[([^\]]+)\]/.exec(line);
      if (sectionMatch) {
        section = sectionMatch[1];
        comments = [];
        return;
      }
      const comment = /^\s*[#;]\s?(.*)$/.exec(line);
      if (comment) {
        comments.push(comment[1].trim());
        return;
      }
      if (!line.trim()) {
        comments = [];
        return;
      }
      const match = /^(\s*(?:[^#;\s][^=:#]*?)\s*[=:]\s*)(.*?)(\s*(?:#|;).*)?$/.exec(line);
      if (match) {
        const rawValue = match[2];
        const value = /^(true|false)$/i.test(rawValue)
          ? rawValue.toLowerCase() === 'true'
          : /^[-+]?\d+(?:\.\d+)?$/.test(rawValue)
            ? Number(rawValue)
            : rawValue;
        const rawKey = match[1].trim().replace(/[=:]\s*$/, '');
        const parts = rawKey.split('.');
        const group = section || (parts.length > 1 ? parts.slice(0, -1).join('.') : 'General');
        const inlineDescription = (match[3] || '').replace(/^\s*[#;]\s?/, '').trim();
        const description =
          descriptions[rawKey] || descriptions[rawKey.toLowerCase()] || comments.join(' ') || inlineDescription;
        fields.push({
          index,
          prefix: match[1],
          value,
          suffix: match[3] || '',
          group,
          key: parts.at(-1),
          description,
        });
      }
      comments = [];
    });
    if (fields.length) return { kind: 'lines', lines, fields };
  }
  return null;
}

function flatten(value, path, fields, descriptions = {}) {
  if (Array.isArray(value)) return;
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) flatten(child, [...path, key], fields, descriptions);
  } else {
    const dottedPath = path.join('.');
    fields.push({ path, value, description: descriptions[dottedPath] || descriptions[path.at(-1)] || '' });
  }
}

function showEditor(filePath, original, descriptions) {
  const extension = `.${filePath.split('.').pop().toLowerCase()}`;
  let parsed = parseConfig(original, extension, descriptions);
  const isJson = Boolean(parsed) && parsed.kind === 'json'; // a file that was no valid JSON to begin with may stay so
  const problem = () => (isJson ? jsonProblem(raw.value, { comments: extension === '.jsonc' }) : '');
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
      ${parsed ? '' : `<p class="help mb-2 mt-0">${NO_FORM}</p>`}
      <textarea class="input min-h-80 w-full resize-y font-mono text-xs" data-editor-raw spellcheck="false" aria-label="File contents"></textarea>
    </div>
    <p class="help mt-3">Some settings only take effect after the server restarts.</p>`;
  const raw = dialog.querySelector('[data-editor-raw]');
  const rawBox = dialog.querySelector('[data-editor-raw-box]');
  const form = dialog.querySelector('[data-editor-form]');
  let mode = parsed ? 'form' : 'raw';
  raw.value = original;
  syncMode();

  dialog.querySelectorAll('[data-mode]').forEach((button) =>
    button.addEventListener('click', () => {
      if (button.dataset.mode === mode) return;
      if (mode === 'form') {
        if (!numbersFit(form)) return;
        raw.value = serialize(parsed, dialog);
      } else {
        const next = parseConfig(raw.value, extension, descriptions);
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

  function sayRawIsWrong() {
    const none = isJson
      ? 'A file with comments cannot be shown as a form. You can save it from here.'
      : 'No settings were found in this text.';
    fieldError(raw, problem() || none);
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
      {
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
            const content = mode === 'raw' ? raw.value : serialize(parsed, dialog);
            const saved = await request(`/api/servers/${root.dataset.serverId}/configs/file`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ path: filePath, content }),
            });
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
    ],
  });
}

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

/** Every number is one: an emptied field would be saved as 0. Says it beside the first that isn't. */
function numbersFit(form) {
  let first = null;
  for (const input of form.querySelectorAll('input[type="number"]')) {
    const bad = input.validity.badInput || input.value === '';
    fieldError(input, bad ? 'Enter a number.' : '');
    if (bad) first ||= input;
  }
  if (!first) return true;
  // A search may hide the very setting that is wrong: Save would seem to do nothing.
  if (first.closest('.hidden')) {
    form.querySelector('[data-settings-search]').value = '';
    searchSettings(form, '');
  }
  first.closest('details').open = true;
  first.focus({ preventScroll: true });
  first.scrollIntoView({ block: 'center' });
  return false;
}

function serialize(parsed, dialog) {
  if (!parsed) return dialog.querySelector('[data-editor-raw]').value;
  if (parsed.kind === 'json') {
    const result = structuredClone(parsed.value);
    parsed.fields.forEach((field, index) => {
      const input = dialog.querySelector(`[data-field="${index}"]`);
      let value = input.type === 'checkbox' ? input.checked : input.value;
      if (input.dataset.type === 'number') value = Number(value);
      if (input.dataset.type === 'boolean') value = value === 'true';
      let target = result;
      for (const key of field.path.slice(0, -1)) target = target[key];
      target[field.path.at(-1)] = value;
    });
    return `${JSON.stringify(result, null, 2)}\n`;
  }
  const lines = [...parsed.lines];
  parsed.fields.forEach((field, index) => {
    const input = dialog.querySelector(`[data-field="${index}"]`);
    const value = input.type === 'checkbox' ? String(input.checked) : input.value;
    lines[field.index] = `${field.prefix}${value}${field.suffix}`;
  });
  return lines.join('\n');
}

function renderFields(parsed) {
  const groups = new Map();
  parsed.fields.forEach((field, index) => {
    const group =
      parsed.kind === 'json' ? (field.path.length > 1 ? field.path.slice(0, -1).join(' › ') : 'General') : field.group;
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
            const key = parsed.kind === 'json' ? field.path.at(-1) : field.key;
            const value = field.value;
            const description = field.description
              ? `<p id="config-description-${index}" class="mt-0.5 max-w-prose text-xs leading-relaxed text-ink-faint">${escapeHtml(field.description)}</p>`
              : '';
            const control =
              typeof value === 'boolean'
                ? `<input id="config-field-${index}" class="msm-check shrink-0" type="checkbox" data-field="${index}" ${value ? 'checked' : ''}>`
                : `<input id="config-field-${index}" class="input w-36 min-w-0 px-2 py-1 text-sm sm:w-48" data-field="${index}" data-type="${typeof value}" ${typeof value === 'number' ? 'type="number" step="any"' : ''} value="${escapeHtml(value)}">`;
            const describedBy = field.description ? `aria-describedby="config-description-${index}"` : '';
            return `<div class="flex min-w-0 items-center gap-4 border-b border-line py-2 last:border-b-0" data-setting="${escapeHtml(`${group} ${key} ${field.description || ''}`)}"><div class="min-w-0 flex-1"><label class="block text-sm font-medium text-ink [overflow-wrap:anywhere]" for="config-field-${index}">${escapeHtml(key)}</label>${description}</div><div class="shrink-0">${control.replace('data-field=', `${describedBy} data-field=`)}</div></div>`;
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
