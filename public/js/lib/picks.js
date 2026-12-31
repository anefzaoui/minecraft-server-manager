// What someone ticked in a list that can be searched. A tick counts only while
// its row is one the search and filters leave: nothing is ever done to a row
// that can't be seen. Ticks behind a search come back with their rows.
// No DOM and no imports, so test/ui-picks.test.js runs this same file in Node.

export function createPicks() {
  const picked = new Map(); // id -> name
  return {
    set(id, name, on) {
      if (on) picked.set(id, name);
      else picked.delete(id);
    },
    has: (id) => picked.has(id),
    clear: () => picked.clear(),
    /** The ticked ones among the ids listed now, as [id, name], and whether that is some or all of them. */
    among(listed) {
      const chosen = listed.filter((id) => picked.has(id)).map((id) => [id, picked.get(id)]);
      const all = listed.length > 0 && chosen.length === listed.length;
      return { chosen, all, some: chosen.length > 0 && !all };
    },
  };
}
