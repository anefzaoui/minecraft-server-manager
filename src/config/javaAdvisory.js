'use strict';

// The newest critical Java hole that server images fixed. Java comes with the
// image, so a server built on an older image keeps the hole until it is rebuilt
// on a newer one. For the next hole like this, change these two values.
module.exports = {
  id: 'CVE-2026-114938',
  /** Images built from this day on have the fixed Java. */
  fixedSince: '2026-11-20T00:00:00Z',
};
