// Calendar arithmetic in the viewer's IANA zone rather than the server's own (UTC when
// deployed). With no zone it uses the process's local time, as every caller did before.

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const formatters = new Map();

function formatterFor(tz) {
  if (!formatters.has(tz)) {
    formatters.set(tz, new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: 'numeric',
      day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    }));
  }
  return formatters.get(tz);
}

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try {
    formatterFor(tz);
    return true;
  } catch {
    return false;
  }
}

// The wall-clock fields `tz` shows for `date`. month is 0-based, like Date's.
function wall(date, tz) {
  const d = new Date(date);
  if (!tz) {
    return {
      year: d.getFullYear(), month: d.getMonth(), day: d.getDate(), hour: d.getHours(),
      minute: d.getMinutes(), second: d.getSeconds(), ms: d.getMilliseconds(), weekday: d.getDay(),
    };
  }
  const p = {};
  for (const { type, value } of formatterFor(tz).formatToParts(d)) p[type] = value;
  return {
    year: +p.year, month: +p.month - 1, day: +p.day, hour: +p.hour, minute: +p.minute,
    second: +p.second, ms: d.getUTCMilliseconds(), weekday: WEEKDAYS[p.weekday],
  };
}

const asUtc = (p) => Date.UTC(p.year, p.month, p.day, p.hour || 0, p.minute || 0, p.second || 0, p.ms || 0);
const offsetAt = (time, tz) => asUtc(wall(time, tz)) - time;

// The instant `tz` shows these fields at. Overflowing fields roll over like Date's setters
// (day 32 → next month); the offset is corrected twice so a clock-change edge settles.
function fromWall(p, tz) {
  if (!tz) return new Date(p.year, p.month, p.day, p.hour || 0, p.minute || 0, p.second || 0, p.ms || 0);
  const target = asUtc(p);
  const guess = target - offsetAt(target, tz);
  return new Date(target - offsetAt(guess, tz));
}

const shift = (date, field, n, tz) => {
  const p = wall(date, tz);
  return fromWall({ ...p, [field]: p[field] + n }, tz);
};
const addDays = (date, n, tz) => shift(date, 'day', n, tz);
const addMonths = (date, n, tz) => shift(date, 'month', n, tz);
const addYears = (date, n, tz) => shift(date, 'year', n, tz);

function startOfDay(date, tz) {
  const { year, month, day } = wall(date, tz);
  return fromWall({ year, month, day }, tz);
}

// Sunday-anchored, mirroring the frontend's date.js startOfWeek.
const startOfWeek = (date, tz) => addDays(startOfDay(date, tz), -wall(date, tz).weekday, tz);

const isSameDay = (a, b, tz) => startOfDay(a, tz).getTime() === startOfDay(b, tz).getTime();

module.exports = {
  isValidTimeZone, wall, fromWall, addDays, addMonths, addYears, startOfDay, startOfWeek, isSameDay,
};
