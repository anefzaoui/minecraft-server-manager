// Custom select. Replaces EVERY native <select> with a styled trigger button
// that opens a list under it (a sheet on phones) - consistent across OSes and
// themes, with a search box when the list is long.
//
// The native <select> stays in the DOM (hidden) as the source of truth: forms
// submit it, scripts can read .value, and `change` events fire normally.
//
// Enhancement is automatic for all selects; opt out with data-native.
// Options can carry data-desc="secondary line" and data-icon="/path.svg".

import { openModal } from './modal.js';
import { openPopover } from './popover.js';
import { escapeHtml } from './format.js';
import { iconSvg } from './icons.js';

const SEARCH_THRESHOLD = 8; // show the search box for lists this long or more
const phone = window.matchMedia('(width < 40rem)');

function optionData(select) {
  return [...select.options].map((o, index) => ({
    index,
    value: o.value,
    label: o.textContent.trim(),
    desc: o.dataset.desc || '',
    icon: o.dataset.icon || '',
    disabled: o.disabled,
    group: o.parentElement.tagName === 'OPTGROUP' ? o.parentElement.label : null,
  }));
}

function buildTrigger(select, label) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = (select.className || 'input') + ' msm-select flex items-center gap-2 text-left';
  btn.setAttribute('aria-haspopup', 'listbox');
  btn.setAttribute('aria-expanded', 'false');
  btn.dataset.fieldLabel = label || '';
  syncTrigger(select, btn);
  return btn;
}

function syncTrigger(select, btn) {
  const current = select.options[select.selectedIndex];
  const text = current ? current.textContent.trim() : '';
  btn.innerHTML = `
    <span class="min-w-0 flex-1 truncate">${current ? escapeHtml(text) : '<span class="text-ink-faint">Select…</span>'}</span>
    ${iconSvg('chevronDown', 'msm-select-arrow size-3.5 shrink-0 text-ink-faint')}`;
  // The field's label AND its value, so a screen reader announces "Difficulty: Hard".
  const { fieldLabel } = btn.dataset;
  if (fieldLabel) btn.setAttribute('aria-label', text ? `${fieldLabel}: ${text}` : fieldLabel);
}

const nameOf = (select) =>
  select.dataset.label || select.getAttribute('aria-label') || labelFor(select) || 'Select an Option';

function setValue(select, btn, opt) {
  if (select.selectedIndex === opt.index) return;
  select.selectedIndex = opt.index;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  syncTrigger(select, btn);
}

let listIds = 0;

function openPicker(select, btn) {
  const options = optionData(select);
  const label = nameOf(select);

  const content = document.createElement('div');
  content.className = 'picker flex min-h-0 flex-col';

  let search = null;
  if (options.length >= SEARCH_THRESHOLD) {
    search = document.createElement('input');
    search.className = 'input mb-1.5 shrink-0';
    search.placeholder = 'Search…';
    search.autocomplete = 'off';
    search.spellcheck = false;
    search.setAttribute('role', 'combobox');
    search.setAttribute('aria-expanded', 'true');
    search.setAttribute('aria-label', `Search: ${label}`);
    content.appendChild(search);
  }

  const list = document.createElement('div');
  listIds += 1;
  list.id = `msm-list-${listIds}`;
  list.className = 'picker-list min-h-0 overflow-y-auto';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', label);
  list.tabIndex = -1;
  content.appendChild(list);
  search?.setAttribute('aria-controls', list.id);
  const keyTarget = search || list; // what has the focus and points at the active option

  let surface; // the popover or the sheet
  let activeIdx = -1;
  let visible = [];

  function choose(opt) {
    if (opt.disabled) return;
    surface.close();
    setValue(select, btn, opt);
  }

  function render(filter = '') {
    const q = filter.trim().toLowerCase();
    visible = options.filter((o) => !q || o.label.toLowerCase().includes(q) || o.desc.toLowerCase().includes(q));
    const chosen = visible.findIndex((o) => o.index === select.selectedIndex);
    activeIdx = !q && chosen !== -1 ? chosen : visible.findIndex((o) => !o.disabled);
    list.innerHTML = '';
    let lastGroup = null;

    if (!visible.length) {
      list.innerHTML = '<div class="p-4 text-center text-sm text-ink-faint" role="presentation">No matches.</div>';
      keyTarget.removeAttribute('aria-activedescendant');
      return;
    }
    const rows = document.createDocumentFragment();
    for (const [i, opt] of visible.entries()) {
      if (opt.group && opt.group !== lastGroup) {
        lastGroup = opt.group;
        const g = document.createElement('div');
        g.className = 'eyebrow px-2 pb-1 pt-3';
        g.textContent = opt.group;
        rows.appendChild(g);
      }
      const picked = opt.index === select.selectedIndex;
      const row = document.createElement('div');
      row.dataset.i = i;
      row.id = `${list.id}-${i}`;
      row.className = 'picker-row';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(picked));
      if (opt.disabled) row.setAttribute('aria-disabled', 'true');
      row.innerHTML = `
        ${opt.icon ? `<img src="${escapeHtml(opt.icon)}" alt="" class="size-6 rounded">` : ''}
        <span class="min-w-0 flex-1">
          <span class="block truncate">${escapeHtml(opt.label)}</span>
          ${opt.desc ? `<span class="block truncate text-xs text-ink-faint">${escapeHtml(opt.desc)}</span>` : ''}
        </span>
        ${picked ? iconSvg('check', 'size-4 shrink-0 text-ok') : ''}`;
      rows.appendChild(row);
    }
    list.appendChild(rows);
    highlight();
  }

  function highlight({ scroll = true } = {}) {
    list.querySelector('[data-active]')?.removeAttribute('data-active');
    const el = list.querySelector(`[data-i="${activeIdx}"]`);
    if (!el) return;
    el.dataset.active = '';
    if (scroll) el.scrollIntoView({ block: 'nearest' });
    keyTarget.setAttribute('aria-activedescendant', el.id); // announced during arrow navigation
  }

  /** The next option that can be picked, `step` rows on; it stops at the ends. */
  function move(step) {
    let i = Math.max(0, Math.min(visible.length - 1, activeIdx + step));
    const dir = Math.sign(step);
    while (visible[i]?.disabled) i += dir;
    if (visible[i]) activeIdx = i;
    highlight();
  }

  const type = typeahead();
  function onKeydown(e) {
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 }[e.key];
    if (step) move(step);
    else if (e.key === 'Home' && !search) move(-visible.length);
    else if (e.key === 'End' && !search) move(visible.length);
    else if (e.key === 'Enter' || (e.key === ' ' && !search)) {
      if (visible[activeIdx]) choose(visible[activeIdx]);
    } else if (!search && type.wants(e)) {
      const hit = type.find(e, visible, activeIdx);
      if (hit !== -1) {
        activeIdx = hit;
        highlight();
      }
    } else return;
    e.preventDefault();
  }

  const row = (e) => e.target.closest('[data-i]');
  list.addEventListener('click', (e) => row(e) && choose(visible[Number(row(e).dataset.i)]));
  list.addEventListener('pointermove', (e) => {
    const at = e.pointerType === 'mouse' && row(e);
    if (!at || at.dataset.active !== undefined || at.hasAttribute('aria-disabled')) return;
    activeIdx = Number(at.dataset.i);
    highlight({ scroll: false });
  });
  content.addEventListener('keydown', onKeydown);
  search?.addEventListener('input', () => {
    render(search.value);
    surface.place?.();
  });

  render();
  const onClose = () => btn.setAttribute('aria-expanded', 'false');
  if (phone.matches) {
    surface = openModal({ title: label, content, size: 'sm', onClose });
    surface.body.classList.add('picker-sheet');
    btn.setAttribute('aria-expanded', 'true');
  } else {
    surface = openPopover(btn, {
      content,
      className: 'picker-popover p-1.5',
      role: 'presentation',
      matchWidth: true,
      tabCloses: true,
      onClose,
    });
  }
  // On a touch screen the keyboard would cover the list it searches: tap the box for it.
  const touch = window.matchMedia('(pointer: coarse)').matches;
  (touch ? list : keyTarget).focus({ preventScroll: true });
  highlight();
}

/** Typing letters goes to the option that starts with them, as in a native select. */
function typeahead() {
  let text = '';
  let at = 0;
  return {
    wants: (e) => e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey,
    find(e, options, from) {
      text = e.timeStamp - at < 700 ? text + e.key.toLowerCase() : e.key.toLowerCase();
      at = e.timeStamp;
      const start = text.length > 1 ? Math.max(from, 0) : from + 1;
      for (let n = 0; n < options.length; n++) {
        const i = (start + n) % options.length;
        if (!options[i].disabled && options[i].label.toLowerCase().startsWith(text)) return i;
      }
      return -1;
    },
  };
}

function labelFor(select) {
  if (select.id) {
    const l = document.querySelector(`label[for="${select.id}"]`);
    if (l) return l.textContent.trim();
  }
  const wrap = select.closest('div');
  const l = wrap && wrap.querySelector('label, .label');
  return l ? l.textContent.trim() : null;
}

export function enhanceSelect(select) {
  if (select.dataset.native !== undefined || select.dataset.enhanced) return;
  // The styled trigger is a single-value control - a <select multiple> would
  // silently lose every selection past the first. Leave those native.
  if (select.multiple) return;
  select.dataset.enhanced = '1';
  const btn = buildTrigger(select, nameOf(select));
  select.classList.add('hidden');
  select.setAttribute('tabindex', '-1');
  select.setAttribute('aria-hidden', 'true');
  select.after(btn);
  btn.addEventListener('click', () => btn.getAttribute('aria-expanded') !== 'true' && openPicker(select, btn));
  const type = typeahead();
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') openPicker(select, btn);
    else if (type.wants(e)) {
      const options = optionData(select);
      const hit = type.find(e, options, select.selectedIndex);
      if (hit !== -1) setValue(select, btn, options[hit]);
    } else return;
    e.preventDefault();
  });
  select.addEventListener('change', () => syncTrigger(select, btn));
  // The hidden native select is the source of truth for disabled too: scripts
  // set select.disabled and the visible trigger must follow, or an "in-flight"
  // lock leaves a fully clickable picker (double-fire).
  btn.disabled = select.disabled;
  new MutationObserver(() => {
    btn.disabled = select.disabled;
  }).observe(select, { attributes: true, attributeFilter: ['disabled'] });
}

export function enhanceAll(root = document) {
  root.querySelectorAll('select').forEach(enhanceSelect);
}

// Refresh a select's styled trigger after its .value was set programmatically
// (setting .value doesn't fire 'change'). Unlike dispatching a synthetic
// bubbling 'change' event, this can't be mistaken by a page's own delegated
// change listeners (e.g. unsaved-changes dirty tracking) for a real user edit.
export function syncSelectTrigger(select) {
  const btn = select.nextElementSibling;
  if (btn && btn.classList.contains('msm-select')) syncTrigger(select, btn);
}

// A click on the label goes to the picker, as it would with a native select.
document.addEventListener('click', (e) => {
  const field = e.target.closest('label')?.control;
  if (field?.dataset.enhanced && !field.nextElementSibling?.contains(e.target)) field.nextElementSibling.focus();
});
