// Search and order for a list that is better as cards than as a table. The view
// renders the bar (partials/cards-bar.hbs) only when the list is long enough to
// need it; without JavaScript it stays hidden and every card is there.
//
//   <div data-cards data-cards-noun="blueprint|blueprints">
//     {{#if (gt blueprints.length 7)}}{{#> cards-bar …}}<option value="name">Name</option>{{/cards-bar}}{{/if}}
//     <section data-cards-section> … <div data-card data-search="…" data-sort-name="…"> …
//
// An option's value is "<key>" or "<key>:desc", read from data-sort-<key> (a plain
// number sorts as one); an empty value is the order the server sent. A section
// without a card that fits is hidden with its heading.

import { filterRows, foldText, searchTerms, sortRows } from './tableModel.js';

const NUMBER = /^-?\d+(\.\d+)?$/;

/** @param {HTMLElement | null} root @returns {{ refresh: () => void } | null} */
export function enhanceCards(root) {
  const bar = root?.querySelector('[data-cards-bar]');
  if (!bar) return null;
  const [one, many] = root.dataset.cardsNoun.split('|');
  const box = bar.querySelector('[data-cards-search]');
  const order = bar.querySelector('[data-cards-order]');
  const count = bar.querySelector('[data-cards-count]');
  const empty = document.createElement('div');
  empty.className = 'card hidden p-8 text-center text-sm text-ink-faint';
  empty.innerHTML = '<p></p><button type="button" class="btn btn-sm mt-3">Clear Search</button>';
  bar.after(empty);

  const rows = new Map(); // card -> its row, with the server's place in it
  const read = () => {
    const now = [...root.querySelectorAll('[data-card]')];
    for (const el of rows.keys()) if (!now.includes(el)) rows.delete(el);
    for (const el of now) {
      if (!rows.has(el)) rows.set(el, { el, i: rows.size, cells: [], search: foldText(el.dataset.search) });
    }
    return [...rows.values()];
  };

  function sort(list) {
    const [key, dir = 'asc'] = (order?.value || '').split(':');
    const name = `sort${key.charAt(0).toUpperCase()}${key.slice(1)}`;
    for (const row of list) {
      const text = row.el.dataset[name] ?? '';
      row.cells = [{ key: text === '' ? null : NUMBER.test(text) ? Number(text) : text, text }];
    }
    const type = list.every((r) => r.cells[0].key === null || typeof r.cells[0].key === 'number') ? 'number' : 'text';
    const sorted = sortRows(list, key ? [{ key, dir }] : [], [{ key, type }]);
    // Each keeps its own container: a section's cards stay in their section.
    for (const row of sorted) row.el.parentElement.append(row.el);
  }

  function refresh() {
    const list = read();
    const found = new Set(filterRows(list, { terms: searchTerms(box.value) }, []));
    for (const row of list) row.el.classList.toggle('hidden', !found.has(row));
    for (const section of root.querySelectorAll('[data-cards-section]')) {
      section.classList.toggle('hidden', !section.querySelector('[data-card]:not(.hidden)'));
    }
    const noun = list.length === 1 ? one : many;
    count.textContent =
      found.size === list.length ? `${list.length} ${noun}` : `${found.size} of ${list.length} ${noun}`;
    empty.classList.toggle('hidden', Boolean(found.size) || !list.length);
    empty.firstElementChild.textContent = `No ${many} match "${box.value.trim()}".`;
  }

  const clear = () => {
    box.value = '';
    refresh();
    box.focus({ preventScroll: true });
  };
  box.addEventListener('input', refresh);
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !box.value) return;
    e.preventDefault();
    clear();
  });
  empty.querySelector('button').addEventListener('click', clear);
  order?.addEventListener('change', () => sort(read()));
  if (order?.value) sort(read()); // a choice the browser put back after a reload
  refresh();
  return { refresh };
}
