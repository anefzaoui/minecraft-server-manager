'use strict';

// A moment that is coming, the way people say it: "tonight at 03:15", "tomorrow at 14:00",
// "on Monday at 04:00". Pure (the clock is a parameter) so the wording can be tested.

const DAY_MS = 24 * 3600 * 1000;

/**
 * @param {number} at epoch ms
 * @param {{ timezone: string, locale?: string, now?: number }} opts the panel's time zone and locale
 */
function soonText(at, { timezone: timeZone, locale, now = Date.now() }) {
  const part = (/** @type {Intl.DateTimeFormatOptions} */ options, ms = at, lang = locale) =>
    new Intl.DateTimeFormat(lang, { timeZone, ...options }).format(ms);
  const day = (/** @type {number} */ ms) =>
    Date.parse(part({ year: 'numeric', month: '2-digit', day: '2-digit' }, ms, 'en-CA'));
  const days = Math.round((day(at) - day(now)) / DAY_MS);
  const early = Number(part({ hour: '2-digit', hourCycle: 'h23' }, at, 'en-GB')) < 6;
  const time = part({ timeStyle: 'short' });
  // The small hours belong to the night before.
  if (early && days <= 1) return `tonight at ${time}`;
  if (days === 0) return `today at ${time}`;
  if (days === 1) return `tomorrow at ${time}`;
  if (days < 7) return `on ${part({ weekday: 'long' }, at, 'en')} at ${time}`;
  return `on ${part({ dateStyle: 'medium' })} at ${time}`;
}

module.exports = { soonText };
