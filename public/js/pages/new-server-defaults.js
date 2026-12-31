// Defaults for new servers: every setting of the create wizard (the same
// catalog-field controls), with what is changed marked, a way back to the
// built-in value for each, a search and an "only changed" view. Only the fields
// that differ from what is saved are sent.
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { confirmDialog } from '../lib/confirm.js';
import { withBusy } from '../lib/loading.js';
import { wireCatalogConflicts } from '../lib/catalogConflicts.js';
import { offerTimezones } from '../lib/tzPicker.js';

const page = document.getElementById('wizard-defaults');
if (page) init();

function init() {
  const search = document.getElementById('wd-search');
  const onlyChanged = document.getElementById('wd-only-changed');
  const empty = document.getElementById('wd-empty');
  const status = document.getElementById('wd-status');
  const saveBtn = document.getElementById('wd-save');
  const resetAll = document.getElementById('wd-reset-all');

  const rows = [...page.querySelectorAll('[data-wd-row]')].map((el) => {
    const control = el.querySelector('[data-catalog-key], textarea');
    const row = {
      el,
      control,
      key: control.dataset.catalogKey || null, // null: the extra environment variables
      builtIn: el.dataset.builtin,
      text: el.dataset.search.toLowerCase(),
      section: el.closest('[data-wd-section]'),
      saved: '',
    };
    row.saved = valueOf(row);
    return row;
  });
  const sections = [...page.querySelectorAll('[data-wd-section]')];

  /** A row's value as it is saved: '' and the built-in value both mean "the built-in one". */
  function valueOf({ control, builtIn }) {
    const value = control.type === 'checkbox' ? String(control.checked) : control.value.trim();
    return value === '' ? builtIn : value;
  }
  function setValue({ control }, value) {
    if (control.type === 'checkbox') control.checked = value === 'true';
    else control.value = value;
    // The styled select repaints on change, and the conflict rule listens to it too.
    control.dispatchEvent(new Event('change', { bubbles: true }));
  }

  wireCatalogConflicts(page, { toast });
  offerTimezones(page.querySelector('[data-catalog-key="TZ"]'));

  function refresh() {
    let changed = 0;
    let unsaved = 0;
    const perSection = new Map();
    for (const row of rows) {
      const value = valueOf(row);
      const differs = value !== row.builtIn;
      row.changed = differs;
      row.el.querySelector('[data-wd-changed]').hidden = !differs;
      if (differs) {
        changed += 1;
        perSection.set(row.section, (perSection.get(row.section) || 0) + 1);
      }
      if (value !== row.saved) unsaved += 1;
    }
    for (const s of sections) {
      const badge = s.querySelector('[data-wd-section-count]');
      const n = perSection.get(s) || 0;
      badge.hidden = !n;
      badge.textContent = `${n} changed`;
    }
    document.getElementById('wd-count').textContent = String(changed);
    saveBtn.disabled = !unsaved;
    resetAll.disabled = !changed && !unsaved;
    status.textContent = unsaved ? `${unsaved} unsaved ${unsaved === 1 ? 'change' : 'changes'}.` : '';
    return unsaved;
  }

  // Which rows show. Editing never hides the row being edited: the view is made
  // again only when the search or the switch changes.
  function filter() {
    const words = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const narrowed = words.length > 0 || onlyChanged.checked;
    let shown = 0;
    for (const s of sections) {
      let hits = 0;
      for (const row of rows) {
        if (row.section !== s) continue;
        const hit = words.every((w) => row.text.includes(w)) && (!onlyChanged.checked || row.changed);
        row.el.hidden = !hit;
        if (hit) hits += 1;
      }
      s.hidden = !hits;
      if (narrowed) s.open = hits > 0;
      else if (s.dataset.narrowed) s.open = false;
      s.dataset.narrowed = narrowed ? '1' : '';
      shown += hits;
    }
    empty.hidden = shown > 0;
    empty.textContent = words.length
      ? 'No setting matches that search. Try another word.'
      : 'Nothing is changed. New servers start with the built-in defaults.';
  }

  search.addEventListener('input', filter);
  onlyChanged.addEventListener('change', filter);
  page.addEventListener('input', refresh);
  page.addEventListener('change', refresh);
  page.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-wd-reset]');
    if (!btn) return;
    const row = rows.find((r) => r.el.contains(btn));
    // An empty text field means the built-in value, which its placeholder shows.
    const typed = row.control.matches('textarea, input:not([type="checkbox"])');
    setValue(row, typed ? '' : row.builtIn);
    row.control.focus();
  });

  async function send(body, action) {
    try {
      const res = await fetch('/api/settings/wizard-defaults', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) return data;
      toast(data.error || friendlyError(res, { action }), { kind: 'error', timeout: 9000 });
    } catch {
      toast(friendlyError(null, { action }), { kind: 'error' });
    }
    return null;
  }

  saveBtn.addEventListener('click', () =>
    withBusy(saveBtn, 'Saving…', async () => {
      const bad = rows.find((r) => !r.control.checkValidity());
      if (bad) {
        bad.section.open = true;
        bad.section.hidden = bad.el.hidden = false;
        bad.control.reportValidity();
        return;
      }
      const body = { values: {} };
      const sent = rows.map((r) => [r, valueOf(r)]).filter(([r, value]) => value !== r.saved);
      for (const [r, value] of sent) {
        if (r.key) body.values[r.key] = value === r.builtIn ? null : value;
        else body.extraEnv = value;
      }
      if (!(await send(body, 'save the defaults'))) return;
      for (const [r, value] of sent) r.saved = value;
      toast('Saved. The create page starts with these from now on.');
    }).finally(refresh)
  );

  resetAll.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Restore all built-in defaults?',
      message:
        'Every setting on this page goes back to its built-in default. Servers you already have stay as they are.',
      confirmLabel: 'Restore All',
      danger: true,
    });
    if (!ok) return;
    if (!(await send({ reset: true }, 'restore the built-in defaults'))) return;
    toast('The built-in defaults are back.');
    location.reload();
  });

  window.addEventListener('beforeunload', (e) => {
    if (refresh()) e.preventDefault();
  });

  refresh();
}
