// What someone ticked in a list that can be searched. A tick counts only while
// its row is one the search and filters leave: nothing is ever done to a row
// that can't be seen. Ticks behind a search come back with their rows.
//
// A list with pages: the box at the top ticks the rows of this page only. What was
// ticked on another page stays, and whoever acts on the ticks says how many those
// are. Everything on every page is an offer of its own ("Select All 131").
// No DOM and no imports, so test/ui-picks.test.js runs this same file in Node.

/**
 * How the ticks of a list stand.
 * @template T
 * @param {{ listed: T[], shown?: T[], has: (one: T) => boolean }} list listed: what the search and filters
 *   leave, on every page; shown: the ones on this page (all of them without pages)
 * @returns {{ chosen: T[], elsewhere: number, all: boolean, some: boolean, offer: number }}
 *   elsewhere: how many of the chosen are on other pages; all and some: for the box of this page;
 *   offer: how many "Select All" would take, once this page is full and others aren't (else 0)
 */
export function standing({ listed, shown = listed, has }) {
  const chosen = listed.filter(has);
  const here = shown.filter(has).length;
  const all = shown.length > 0 && here === shown.length;
  return {
    chosen,
    elsewhere: chosen.length - here,
    all,
    some: here > 0 && !all,
    offer: all && chosen.length < listed.length ? listed.length : 0,
  };
}

/** The words beside the box at the top: it takes this page, which is everything only without pages. */
export const boxLabel = (listed, shown) => (shown < listed ? 'Select This Page' : 'Select All');

/** For a dialog that is about to act on them; nothing when all of them are on screen. */
export const elsewhereNote = (n) => (n ? `${n} of them ${n === 1 ? 'is' : 'are'} on other pages of this list.` : '');

export function createPicks() {
  const picked = new Map(); // id -> name
  return {
    set(id, name, on) {
      if (on) picked.set(id, name);
      else picked.delete(id);
    },
    has: (id) => picked.has(id),
    clear: () => picked.clear(),
    /** The ticked ones among the ids listed now, as [id, name], and how they stand (see above). */
    among(listed, shown = listed) {
      const now = standing({ listed, shown, has: (id) => picked.has(id) });
      return { ...now, chosen: now.chosen.map((id) => [id, picked.get(id)]) };
    },
  };
}
