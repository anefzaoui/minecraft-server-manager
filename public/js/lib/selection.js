// Selecting rows of a table with ordinary checkboxes: Shift and a click (or Shift and
// Space) takes everything between the last one and this one, and a "select all" box shows
// a dash while only some are selected.
//
//   const selection = createSelection({ table, row, box, all, onChange });
//   selection.rows()      the selected rows, in the order of the table
//   selection.set(rows)   select exactly these
//   selection.update()    after rows were added or removed

/**
 * @param {{ table: HTMLElement, row: string, box: string, all: HTMLInputElement[], onChange: (count: number) => void }} options
 *   row and box are selectors; all are the "select all" boxes (one for wide screens, one for phones)
 */
export function createSelection({ table, row, box, all, onChange }) {
  const allRows = () => [...table.querySelectorAll(row)];
  const boxOf = (r) => r.querySelector(box);
  const rows = () => allRows().filter((r) => boxOf(r).checked);
  let last = null; // the row a range starts from
  let shift = false;

  function update() {
    const total = allRows().length;
    const count = rows().length;
    for (const el of all) {
      el.checked = total > 0 && count === total;
      el.indeterminate = count > 0 && count < total;
      el.disabled = total === 0;
    }
    onChange(count);
  }

  function set(wanted) {
    const keep = new Set(wanted);
    for (const r of allRows()) boxOf(r).checked = keep.has(r);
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
      const list = allRows();
      const [from, to] = [list.indexOf(last), list.indexOf(here)].sort((a, b) => a - b);
      for (const r of list.slice(from, to + 1)) boxOf(r).checked = e.target.checked;
    }
    shift = false;
    last = here;
    update();
  });
  for (const el of all) el.addEventListener('change', () => set(el.checked ? allRows() : []));

  update();
  return { rows, set, update };
}
