const {
  wall, fromWall, addDays, addMonths, addYears, startOfWeek,
} = require('./zonedTime');

const DAY_MS = 86400000;
const MAX_OCCURRENCES = 1000; // safety cap per event

const FREQUENCIES = ['daily', 'weekly', 'monthly', 'yearly'];

// Validates a recurrenceRule; returns true only for a well-formed rule. daysOfWeek is optional
// (weekly/bi-weekly day-of-week picker) — when present it must be a non-empty array of 0-6 ints.
function isValidRule(rule) {
  if (!rule || typeof rule !== 'object') return false;
  if (!FREQUENCIES.includes(rule.frequency) || !Number.isInteger(rule.interval) || rule.interval < 1) return false;
  if (rule.daysOfWeek !== undefined) {
    if (!Array.isArray(rule.daysOfWeek) || rule.daysOfWeek.length === 0) return false;
    if (!rule.daysOfWeek.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) return false;
  }
  return true;
}

// Every rule is walked in the viewer's zone (`tz`), so a Monday they picked stays a Monday
// to them however far the server's own clock is from theirs. See zonedTime.js.

// Same calendar day as `dayStart`, but at the original event's time-of-day.
function atOriginalTime(dayStart, start, tz) {
  const { year, month, day } = wall(dayStart, tz);
  const { hour, minute, second, ms } = wall(start, tz);
  return fromWall({ year, month, day, hour, minute, second, ms }, tz);
}

// Occurrence at step index i, measured from the event's original start. Weekly isn't handled
// here — a weekly rule can produce more than one occurrence per step (one per selected weekday),
// so it's expanded separately by weeklyOccurrencesInBlock/firstWeeklyBlockIndex below.
function occurrenceAt(start, rule, i, tz) {
  switch (rule.frequency) {
    case 'daily':
      return addDays(start, i * rule.interval, tz);
    case 'monthly':
      return addMonths(start, i * rule.interval, tz);
    case 'yearly':
      return addYears(start, i * rule.interval, tz);
  }
}

// Estimated first step index near windowStart, so we don't iterate from the origin.
function firstIndex(start, rule, windowStart, tz) {
  if (windowStart <= start) return 0;
  const elapsed = windowStart.getTime() - start.getTime();
  if (rule.frequency === 'daily') return Math.floor(elapsed / (rule.interval * DAY_MS));
  const from = wall(start, tz);
  const to = wall(windowStart, tz);
  const months = (to.year - from.year) * 12 + (to.month - from.month);
  const unit = rule.frequency === 'monthly' ? rule.interval : rule.interval * 12;
  return Math.max(0, Math.floor(months / unit) - 1);
}

// All occurrences of a weekly/bi-weekly rule that fall in week-block `blockIndex`, where block 0
// is the event's own week and each block spans `rule.interval` weeks. No daysOfWeek (incl. every
// rule saved before this feature existed) falls back to "just the start date's own weekday" —
// the same single-occurrence-per-week behavior this rule had before.
function weeklyOccurrencesInBlock(start, rule, blockIndex, tz) {
  const anchorWeek = startOfWeek(start, tz);
  const blockWeekStart = addDays(anchorWeek, blockIndex * rule.interval * 7, tz);
  const daysOfWeek = rule.daysOfWeek?.length ? rule.daysOfWeek : [wall(start, tz).weekday];
  return [...daysOfWeek]
    .sort((a, b) => a - b)
    .map((dow) => atOriginalTime(addDays(blockWeekStart, dow, tz), start, tz))
    .filter((d) => d >= start); // never emit an occurrence before the event's own start
}

// Nearest week-block index at/before windowStart, so we don't walk from the origin.
function firstWeeklyBlockIndex(start, rule, windowStart, tz) {
  if (windowStart <= start) return 0;
  const weeksBetween = Math.round((startOfWeek(windowStart, tz) - startOfWeek(start, tz)) / (7 * DAY_MS));
  return Math.max(0, Math.floor(weeksBetween / rule.interval));
}

function expandWeekly(start, rule, duration, windowStart, windowEnd, tz) {
  const occurrences = [];
  for (let block = firstWeeklyBlockIndex(start, rule, windowStart, tz), n = 0; n < MAX_OCCURRENCES; block++) {
    const blockOccurrences = weeklyOccurrencesInBlock(start, rule, block, tz);
    if (blockOccurrences.length && blockOccurrences[0] > windowEnd) break;
    for (const occStart of blockOccurrences) {
      if (occStart > windowEnd) continue;
      const occEnd = new Date(occStart.getTime() + duration);
      if (occEnd >= windowStart) occurrences.push({ startAt: occStart, endAt: occEnd });
      n++;
      if (n >= MAX_OCCURRENCES) break;
    }
  }
  return occurrences;
}

// Expands a recurring event into occurrences overlapping [windowStart, windowEnd].
// Non-recurring events return a single occurrence at their own times. `tz` is the viewer's
// IANA zone; omitted, the server's local time is used.
function expandOccurrences(event, windowStart, windowEnd, tz) {
  const start = new Date(event.startAt);
  const duration = new Date(event.endAt).getTime() - start.getTime();
  const rule = event.recurrenceRule;

  if (!isValidRule(rule)) {
    const end = new Date(event.endAt);
    return start <= windowEnd && end >= windowStart ? [{ startAt: start, endAt: end }] : [];
  }

  if (rule.frequency === 'weekly') return expandWeekly(start, rule, duration, windowStart, windowEnd, tz);

  const occurrences = [];
  for (let i = firstIndex(start, rule, windowStart, tz), n = 0; n < MAX_OCCURRENCES; i++, n++) {
    const occStart = occurrenceAt(start, rule, i, tz);
    if (occStart > windowEnd) break;
    const occEnd = new Date(occStart.getTime() + duration);
    if (occEnd >= windowStart) occurrences.push({ startAt: occStart, endAt: occEnd });
  }
  return occurrences;
}

// The task occurrence closest to `date` — completedDates must hold exact occurrence starts,
// but a client ticking a past day only knows the day, not the expansion's time-of-day (which
// is derived server-side and shifts with DST). Ties go to the earlier occurrence, so a date
// sent at midday lands on that day's occurrence even when it starts at midnight.
// Returns `date` untouched when the task doesn't recur or has no anchor to expand from.
function snapToOccurrence(task, date, tz) {
  const anchor = task.scheduledStart || task.dueDate;
  if (!anchor || !isValidRule(task.recurrenceRule)) return date;
  const shim = { startAt: anchor, endAt: anchor, recurrenceRule: task.recurrenceRule };
  const window = 36 * 3600 * 1000; // a day either side, so the nearest occurrence is always in range
  const found = expandOccurrences(shim, new Date(date.getTime() - window), new Date(date.getTime() + window), tz)
    .map((occ) => occ.startAt)
    .sort((a, b) => Math.abs(a - date) - Math.abs(b - date) || a - b);
  return found[0] || date;
}

// Drops occurrences the user removed from the series. Lives here rather than inline in the
// route so "a skipped day never expands" is testable without a database.
function withoutSkipped(occurrences, skippedDates) {
  if (!skippedDates?.length) return occurrences;
  const skipped = new Set(skippedDates);
  return occurrences.filter((occ) => !skipped.has(occ.startAt.toISOString()));
}

module.exports = {
  expandOccurrences, isValidRule, snapToOccurrence, withoutSkipped,
};
