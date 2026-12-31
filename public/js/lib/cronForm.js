// A schedule as people choose it (how often, which day, what time) and the cron
// expression it stands for, both ways. Pure functions, no DOM, so
// test/cron.test.js runs this same file in Node. An expression that none of the
// choices can say comes back as { repeat: 'custom' }, untouched.

export const HOUR_STEPS = [2, 3, 4, 6, 8, 12];

const two = (n) => String(n).padStart(2, '0');
const within = (text, min, max) => {
  if (!/^\d{1,2}$/.test(String(text ?? '').trim())) return null;
  const n = Number(text);
  return n >= min && n <= max ? n : null;
};

/**
 * @param {{ repeat: string, minute?: string|number, hours?: string|number, time?: string, weekday?: string|number, day?: string|number, cron?: string }} parts
 * @returns {{ cron: string } | { field: 'minute'|'time'|'day'|'cron', error: string }} the expression, or what is wrong and where
 */
export function toCron({ repeat, minute = 0, hours = 6, time = '', weekday = 1, day = 1, cron = '' }) {
  if (repeat === 'custom') {
    const text = cron.trim().replace(/\s+/g, ' ');
    return text ? { cron: text } : { field: 'cron', error: 'Enter a cron expression, such as 0 4 * * *.' };
  }
  if (repeat === 'hour' || repeat === 'hours') {
    const m = within(minute, 0, 59);
    if (m === null) return { field: 'minute', error: 'Enter a value from 0 to 59.' };
    return { cron: `${m} ${repeat === 'hour' ? '*' : `*/${hours}`} * * *` };
  }
  const [h, m] = String(time).split(':');
  const at = [within(m, 0, 59), within(h, 0, 23)];
  if (at.includes(null)) return { field: 'time', error: 'Pick a time.' };
  if (repeat === 'week') return { cron: `${at.join(' ')} * * ${weekday}` };
  if (repeat === 'month') {
    const d = within(day, 1, 31);
    if (d === null) return { field: 'day', error: 'Enter a day from 1 to 31.' };
    return { cron: `${at.join(' ')} ${d} * *` };
  }
  return { cron: `${at.join(' ')} * * *` };
}

/** What to fill in for an expression. */
export function fromCron(cron) {
  const custom = { repeat: 'custom', cron: String(cron ?? '').trim() };
  const fields = custom.cron.split(/\s+/);
  if (fields.length !== 5 || fields[3] !== '*') return custom;
  const [minute, hour, day, , weekday] = fields;
  const m = within(minute, 0, 59);
  if (m === null) return custom;
  const daily = day === '*' && weekday === '*';
  if (daily && hour === '*') return { repeat: 'hour', minute: m };
  const step = /^\*\/(\d+)$/.exec(hour);
  if (daily && step && HOUR_STEPS.includes(Number(step[1])))
    return { repeat: 'hours', hours: Number(step[1]), minute: m };
  const h = within(hour, 0, 23);
  if (h === null) return custom;
  const time = `${two(h)}:${two(m)}`;
  if (daily) return { repeat: 'day', time };
  if (day === '*') {
    const d = within(weekday, 0, 7);
    return d === null ? custom : { repeat: 'week', weekday: d % 7, time };
  }
  const d = within(day, 1, 31);
  return weekday === '*' && d !== null ? { repeat: 'month', day: d, time } : custom;
}
