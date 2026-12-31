'use strict';

// A cron expression in words: "0 4 * * 1" is "Every Monday at 04:00". Only the
// shapes people really use get words; for anything else it answers null and the
// page shows the expression itself, which is better than a wrong sentence.

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** One plain number inside a range, or null. @param {string} field @param {number} min @param {number} max */
function plain(field, min, max) {
  if (!/^\d{1,2}$/.test(field)) return null;
  const n = Number(field);
  return n >= min && n <= max ? n : null;
}

/** N of "*" + "/N" when it divides the whole evenly (every 7 minutes isn't really every 7 minutes). @param {string} field @param {number} whole */
function every(field, whole) {
  if (field === '*') return 1;
  const m = /^\*\/(\d{1,2})$/.exec(field);
  const n = m ? Number(m[1]) : 0;
  return n > 0 && n < whole && whole % n === 0 ? n : null;
}

/** The weekdays a field names, Monday first, or null. @param {string} field */
function weekdays(field) {
  const picked = new Set();
  const dayOf = (/** @type {string} */ text) => {
    const at = DAY_NAMES.indexOf(text.toLowerCase());
    return at === -1 ? plain(text, 0, 7) : at;
  };
  for (const part of field.split(',')) {
    const [from, to, rest] = part.split('-');
    const a = dayOf(from);
    const b = to === undefined ? a : dayOf(to);
    if (a === null || b === null || rest !== undefined || a > b) return null;
    for (let d = a; d <= b; d++) picked.add(d % 7);
  }
  return [1, 2, 3, 4, 5, 6, 0].filter((d) => picked.has(d));
}

/** @param {string[]} words */
const andList = (words) =>
  words.length < 3 ? words.join(' and ') : `${words.slice(0, -1).join(', ')}, and ${words.at(-1)}`;

/** @param {string} cron @returns {string | null} */
function cronText(cron) {
  const fields = String(cron || '')
    .trim()
    .split(/\s+/);
  if (fields.length !== 5) return null;
  const [minute, hour, day, month, weekday] = fields;
  if (month !== '*') return null;
  const m = plain(minute, 0, 59);
  const anyDay = day === '*' && weekday === '*';

  if (m === null) {
    const n = every(minute, 60);
    if (n === null || hour !== '*' || !anyDay) return null;
    return n === 1 ? 'Every minute' : `Every ${n} minutes`;
  }
  const h = plain(hour, 0, 23);
  if (h === null) {
    const n = every(hour, 24);
    if (n === null || !anyDay) return null;
    const past = m === 0 ? '' : `, ${m} ${m === 1 ? 'minute' : 'minutes'} past`;
    return `${n === 1 ? 'Every hour' : `Every ${n} hours`}${past}`;
  }

  const at = `at ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  if (anyDay) return `Every day ${at}`;
  if (weekday === '*') {
    const d = plain(day, 1, 31);
    return d === null ? null : `Every month on day ${d} ${at}`;
  }
  if (day !== '*') return null;
  const days = weekdays(weekday);
  if (!days) return null;
  if (days.length === 7) return `Every day ${at}`;
  if (days.join() === '1,2,3,4,5') return `Monday to Friday ${at}`;
  return `Every ${andList(days.map((d) => DAYS[d]))} ${at}`;
}

module.exports = { cronText };
