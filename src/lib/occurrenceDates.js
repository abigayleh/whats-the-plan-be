const { expandOccurrences, isValidRule, snapToOccurrence } = require('./recurrence');
const { addDays, startOfDay, isSameDay } = require('./zonedTime');

// Stored completedDates/skippedDates are exact occurrence instants, but every reader — the
// client especially — thinks in calendar days. These helpers keep the two in step. `tz` is
// the viewer's zone (see zonedTime.js); omitted, the server's local time is used.

const DAY_MS = 86400000;

// The occurrence instant falling on the same calendar day as `date`, or null when the series
// doesn't recur that day. A non-recurring task has no occurrences to resolve against.
function occurrenceOnDay(task, date, tz) {
  const anchor = task.scheduledStart || task.dueDate;
  if (!anchor || !isValidRule(task.recurrenceRule)) return null;
  const shim = { startAt: anchor, endAt: anchor, recurrenceRule: task.recurrenceRule };
  const dayStart = startOfDay(date, tz);
  const found = expandOccurrences(shim, dayStart, new Date(addDays(dayStart, 1, tz) - 1), tz)
    .map((occ) => occ.startAt)
    .filter((occ) => isSameDay(occ, date, tz));
  return found[0] || null;
}

// Re-anchors stored instants onto a changed schedule: a day that still recurs keeps its tick
// at the new instant, a day that no longer recurs is dropped. Without this, moving a recurring
// to-do's date orphans every completion it had — they point at instants that aren't
// occurrences any more, so the day silently un-completes.
function remapOccurrenceDates(isoDates, task, tz) {
  if (!Array.isArray(isoDates) || !isoDates.length) return [];
  const remapped = isoDates
    .map((iso) => occurrenceOnDay(task, new Date(iso), tz))
    .filter(Boolean)
    .map((date) => date.toISOString());
  return [...new Set(remapped)];
}

// A stored instant belongs to the occurrence it snaps to — not an exact string or same-day
// match, so one written under an older expansion (another zone, a clock change) still counts.
function matchesOccurrence(task, occurrence, tz) {
  const iso = occurrence.toISOString();
  return (stored) => snapToOccurrence(task, new Date(stored), tz).toISOString() === iso;
}

// Adds or removes `occurrence`, clearing every stored instant that belongs to it.
function toggleOccurrenceDate(task, isoDates, occurrence, tz) {
  const current = Array.isArray(isoDates) ? isoDates : [];
  const isThis = matchesOccurrence(task, occurrence, tz);
  if (current.some(isThis)) return current.filter((d) => !isThis(d));
  return [...current, occurrence.toISOString()];
}

// The stored instants near [start, end], each resolved to the occurrence ISO it belongs to —
// what the calendar checks its expanded occurrences against.
function resolveOccurrenceDates(task, isoDates, start, end, tz) {
  const from = start.getTime() - 2 * DAY_MS;
  const to = end.getTime() + 2 * DAY_MS;
  return new Set((isoDates || [])
    .map((iso) => new Date(iso))
    .filter((date) => date >= from && date <= to)
    .map((date) => snapToOccurrence(task, date, tz).toISOString()));
}

module.exports = {
  occurrenceOnDay, remapOccurrenceDates, matchesOccurrence, toggleOccurrenceDate, resolveOccurrenceDates,
};
