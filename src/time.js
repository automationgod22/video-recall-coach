// Calendar-day maths in the learner's timezone.
// Instants are stored in UTC. A "day" is always a 'YYYY-MM-DD' string that means
// a calendar day where the learner lives, never a UTC day.

const formatters = new Map();

function formatterFor(timeZone) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

function parts(date, timeZone) {
  const out = {};
  for (const p of formatterFor(timeZone).formatToParts(date)) out[p.type] = p.value;
  return out;
}

/** Throws a clear error when the timezone name is not a real IANA zone. */
export function assertTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone }).format(new Date());
  } catch {
    throw new Error(`Unknown timezone "${timeZone}". Use an IANA name such as Asia/Kolkata.`);
  }
}

/** The learner-local calendar day of an instant, as 'YYYY-MM-DD'. */
export function localDay(date, timeZone) {
  const p = parts(date, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** The learner-local wall-clock time of an instant, as 'HH:MM'. */
export function localTime(date, timeZone) {
  const p = parts(date, timeZone);
  return `${p.hour}:${p.minute}`;
}

function dayToUtcMs(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) throw new Error(`Not a day: "${day}"`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/** day + n calendar days. Works on plain dates, so daylight saving never matters. */
export function addDays(day, n) {
  return new Date(dayToUtcMs(day) + n * 86_400_000).toISOString().slice(0, 10);
}

/** Whole calendar days from b to a (a - b). */
export function diffDays(a, b) {
  return Math.round((dayToUtcMs(a) - dayToUtcMs(b)) / 86_400_000);
}
