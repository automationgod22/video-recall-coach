// Small display helpers shared by the server and the browser (served at /shared/format.js).
// No imports, no Node APIs, no DOM APIs.

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function toUtc(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day));
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

/** '2026-12-09' -> 'Wed 9 Dec' (the year is added when it differs from today's year). */
export function dayLabel(day, today) {
  const d = toUtc(day);
  if (!d) return String(day || '');
  const base = `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  const t = today ? toUtc(today) : null;
  if (t && t.getUTCFullYear() !== d.getUTCFullYear()) return `${base} ${d.getUTCFullYear()}`;
  return base;
}

/** Whole days from today to day. Negative when day is in the past. */
export function daysFromToday(day, today) {
  const d = toUtc(day);
  const t = toUtc(today);
  if (!d || !t) return 0;
  return Math.round((d.getTime() - t.getTime()) / 86400000);
}

/** 'today', 'tomorrow', 'yesterday', or 'Wed 9 Dec'. */
export function relativeDay(day, today) {
  const n = daysFromToday(day, today);
  if (n === 0) return 'today';
  if (n === 1) return 'tomorrow';
  if (n === -1) return 'yesterday';
  return dayLabel(day, today);
}

/** 'tomorrow, Sun 6 Dec' / 'Wed 9 Dec (in 3 days)' / 'today'. Used for "Next review: ...". */
export function dueLabel(day, today) {
  const n = daysFromToday(day, today);
  const label = dayLabel(day, today);
  if (n === 0) return `today, ${label}`;
  if (n === 1) return `tomorrow, ${label}`;
  if (n > 1) return `${label} (in ${n} days)`;
  if (n === -1) return `yesterday, ${label}`;
  return `${label} (${-n} days ago)`;
}

export function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many || `${one}s`}`;
}

export const GRADE_LABELS = { correct: 'Correct', partial: 'Partial', needs_practice: 'Needs practice' };
