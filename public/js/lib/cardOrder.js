// The order of the server cards on the dashboard. A card knows its place for
// each choice (data-at). `status` and `started` change while the page is open
// (src/web/cardOrder.js), and equal ones go by name.

/** @param {string} key a choice of the sort menu */
export const byPlace = (key) => (a, b) => a[key] - b[key] || a.name - b.name;
