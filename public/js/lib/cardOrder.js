// The order of the server cards on the dashboard. A card knows its place for
// each choice (data-at); for `status` that is the rank of its status, which
// changes while the page is open, and equal ones go by name.

/** @param {string} key a choice of the sort menu */
export const byPlace = (key) => (a, b) => a[key] - b[key] || a.name - b.name;
