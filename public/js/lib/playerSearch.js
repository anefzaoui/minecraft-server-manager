// What the Analytics player list asks the server while it holds only the players
// with the most play time. The same rule as playerRows() in src/analytics/global.js.

/** The words of a search as the server takes them; "quoted words" stay together. */
export const searchWords = (query) =>
  [...query.toLowerCase().matchAll(/"([^"]+)"?|(\S+)/g)]
    .map((m) => (m[1] ?? m[2]).trim().slice(0, 64).trim())
    .filter(Boolean);

/** How many of the listed players the server finds first for a word: its next ones start after them. */
export const listedHits = (players, word) =>
  players.filter((p) => p.name.toLowerCase().includes(word) || p.key.startsWith(word)).length;
