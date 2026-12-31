// Suggestions for a text field that has a <datalist>. The browser's own list
// looks different everywhere and can't be styled, so <input list="…"> gets the
// panel's list instead. The field still takes any text; opt out with
// data-native. Options are read when the list opens, so a page may refill them.

import { onAdded } from './added.js';
import { openPopover } from './popover.js';
import { escapeHtml } from './format.js';

const MAX_SHOWN = 100;
let ids = 0;

function enhance(input) {
  if (input.dataset.native !== undefined || input.dataset.combo) return;
  const source = input.list;
  if (!source) return;
  input.dataset.combo = source.id;
  input.removeAttribute('list'); // turns the browser's own list off
  input.autocomplete = 'off';
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');

  let popover = null;
  let list = null;
  let shown = [];
  let active = -1;

  const matches = () => {
    const q = input.value.trim().toLowerCase();
    const all = [...source.options].map((o) => ({
      value: o.value,
      label: o.label && o.label !== o.value ? o.label : '',
    }));
    const hits = all.filter((o) => !q || o.value.toLowerCase().includes(q) || o.label.toLowerCase().includes(q));
    if (hits.length === 1 && hits[0].value === input.value) return []; // nothing left to suggest
    hits.sort((a, b) => b.value.toLowerCase().startsWith(q) - a.value.toLowerCase().startsWith(q));
    return hits.slice(0, MAX_SHOWN);
  };

  function mark(i) {
    active = i;
    list.querySelector('[data-active]')?.removeAttribute('data-active');
    const row = list.children[i];
    if (!row) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    row.dataset.active = '';
    row.scrollIntoView({ block: 'nearest' });
    input.setAttribute('aria-activedescendant', row.id);
  }

  function update() {
    shown = matches();
    if (!shown.length) {
      popover?.close({ focus: false });
      return;
    }
    if (!popover) {
      list = document.createElement('div');
      ids += 1;
      list.id = `msm-combo-${ids}`;
      list.setAttribute('role', 'listbox');
      popover = openPopover(input, {
        content: list,
        className: 'picker-popover overflow-y-auto p-1',
        role: 'presentation',
        matchWidth: true,
        trap: false,
        onClose: () => {
          popover = null;
          input.removeAttribute('aria-activedescendant');
        },
      });
      input.setAttribute('aria-controls', list.id);
      popover.el.addEventListener('pointerdown', (e) => e.preventDefault()); // the field keeps the focus
      popover.el.addEventListener('mousedown', (e) => e.preventDefault());
      list.addEventListener('click', (e) => {
        const row = e.target.closest('[role="option"]');
        if (row) pick(shown[[...list.children].indexOf(row)]);
      });
    }
    list.innerHTML = shown
      .map(
        (o, i) =>
          `<div role="option" id="${list.id}-${i}" class="picker-row" aria-selected="false"><span class="min-w-0 flex-1 truncate">${escapeHtml(o.value)}</span>${o.label ? `<span class="truncate text-xs text-ink-faint">${escapeHtml(o.label)}</span>` : ''}</div>`
      )
      .join('');
    mark(-1);
    popover.place();
  }

  function pick(option) {
    input.value = option.value;
    popover?.close({ focus: false });
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    popover?.close({ focus: false }); // the input event above looked for more
  }

  input.addEventListener('input', (e) => e.isTrusted && update());
  input.addEventListener('click', () => !popover && update());
  input.addEventListener('blur', () => popover?.close({ focus: false }));
  // While capturing, so a suggestion taken with Enter comes before the page's own Enter (which may send).
  input.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!popover) update();
        else if (e.key === 'ArrowDown') mark(active + 1 < shown.length ? active + 1 : 0);
        else mark(active > 0 ? active - 1 : shown.length - 1);
        e.preventDefault();
      } else if (e.key === 'Enter' && popover && active !== -1) {
        e.preventDefault();
        e.stopImmediatePropagation();
        pick(shown[active]);
      }
    },
    true
  );
}

onAdded('input[list]', enhance);
