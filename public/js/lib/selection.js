// Selecting rows of a table with ordinary checkboxes: Shift and a click (or Shift and
// Space) takes everything between the last one and this one, and a "select all" box shows
// a dash while only some of this page are selected.
//
//   const selection = createSelection({ table, row, box, all, onChange });
//   selection.rows()      the selected rows, in the order of the table
//   selection.set(rows)   select exactly these
//   selection.setAll()    select everything listed, on every page
//   selection.update()    after rows were added or removed, or a search changed what is listed
//
// In a table that can be searched, `listed` gives the rows the search leaves. Only
// those count and are ever returned: nothing happens to a row a search hides. Ticks
// behind a search come back with their rows.
//
// In a table with pages, `shown` gives the rows of this page. The "select all" box
// ticks only those and leaves the other pages as they are; onChange gets how many of
// the selected are `elsewhere`, and as `offer` how many setAll() would take.

import { standing } from './picks.js';

/**
 * @param {{ table: HTMLElement, row: string, box: string, all: HTMLInputElement[], onChange: (count: number, more: { elsewhere: number, offer: number }) => void, listed?: () => HTMLElement[], shown?: () => HTMLElement[] }} options
 *   row and box are selectors; all are the "select all" boxes (one for wide screens, one for phones)
 */
export function createSelection({ table, row, box, all, onChange, listed = null, shown = null }) {
  const everyRow = () => [...table.querySelectorAll(row)];
  const allRows = listed || everyRow;
  const pageRows = shown || allRows;
  const boxOf = (r) => r.querySelector(box);
  const rows = () => allRows().filter((r) => boxOf(r).checked);
  let last = null; // the row a range starts from
  let shift = false;

  /** Tick or untick these, and leave the rest as it is. */
  function tick(list, on) {
    for (const r of list) boxOf(r).checked = on;
    last = null;
    update();
  }

  function update() {
    const page = pageRows();
    const now = standing({ listed: allRows(), shown: page, has: (r) => boxOf(r).checked });
    for (const el of all) {
      el.checked = now.all;
      el.indeterminate = now.some;
      el.disabled = page.length === 0;
    }
    onChange(now.chosen.length, now);
  }

  function set(wanted) {
    const keep = new Set(wanted);
    for (const r of everyRow()) boxOf(r).checked = keep.has(r);
    last = null;
    update();
  }

  // The label around a box takes the click first; the box then gets one of its own.
  table.addEventListener(
    'click',
    (e) => {
      const onBox = e.target.matches(box);
      if (onBox || e.target.closest('label')) shift = onBox ? shift || e.shiftKey : e.shiftKey;
    },
    true
  );
  table.addEventListener('change', (e) => {
    if (!e.target.matches(box)) return;
    const here = e.target.closest(row);
    if (shift && last && last !== here && last.isConnected) {
      const list = pageRows(); // a range never starts on a page that was left
      const [from, to] = [list.indexOf(last), list.indexOf(here)].sort((a, b) => a - b);
      if (from !== -1) for (const r of list.slice(from, to + 1)) boxOf(r).checked = e.target.checked;
    }
    shift = false;
    last = here;
    update();
  });
  for (const el of all) el.addEventListener('change', () => tick(pageRows(), el.checked));

  update();
  return { rows, set, setAll: () => tick(allRows(), true), update };
}
