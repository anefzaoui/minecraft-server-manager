'use strict';

// Several names in one piece of text, "Survival|Creative": what a table filters by
// (data-values, data-choices) and what stands in an address. A name may hold any
// character, so the ones that mean something there are escaped. tableModel.js in the
// browser writes and reads the same.

/** @param {unknown} name */
const encodeChoice = (name) =>
  String(name).replace(/[%|.~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);

/** @param {unknown[]} names */
const choiceList = (names) => names.map(encodeChoice).join('|');

module.exports = { encodeChoice, choiceList };
