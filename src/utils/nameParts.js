'use strict';

// Where the line may end in a long name without spaces, so that it doesn't end
// inside a word: "harbor-smp-2026-12-31-04-00-scheduled.zip" after any of these.
// Not in a number like 1.21.8, and not before the ending, which says what kind of
// file it is.
const AFTER = /(?<=[-_+]|\.(?!\d|[^.]*$))(?=.)/;

/** @param {unknown} name */
const nameParts = (name) => String(name ?? '').split(AFTER);

module.exports = { nameParts };
