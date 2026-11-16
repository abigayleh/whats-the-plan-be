process.env.TZ = 'UTC'; // the deployed host

import recurrence from '../src/lib/recurrence.js';
import occurrenceDates from '../src/lib/occurrenceDates.js';
import zonedTime from '../src/lib/zonedTime.js';

const { expandOccurrences, snapToOccurrence } = recurrence;
const { toggleOccurrenceDate, resolveOccurrenceDates, occurrenceOnDay } = occurrenceDates;
const { isValidTimeZone } = zonedTime;
const TORONTO = 'America/Toronto';

// The calendar day an instant falls on for someone in `tz`, e.g. 'Mon 16'.
const dayIn = (date, tz) => new Intl.DateTimeFormat('en-US', {
  timeZone: tz, weekday: 'short', day: 'numeric',
}).format(date);

// Weekly on Mondays, dated Monday 19 Oct 2026 at Toronto midnight (EDT, so 04:00Z).
const mondays = {
  startAt: new Date('2026-10-19T04:00:00Z'),
  endAt: new Date('2026-10-19T04:00:00Z'),
  recurrenceRule: { frequency: 'weekly', interval: 1, daysOfWeek: [1] },
};

describe('expanding for a Toronto user on a UTC server', () => {
  it('keeps a Monday to-do on Mondays after the clocks go back', () => {
    const occ = expandOccurrences(mondays, new Date('2026-11-08T00:00:00Z'), new Date('2026-11-24T00:00:00Z'), TORONTO);
    expect(occ.map((o) => dayIn(o.startAt, TORONTO))).toEqual(['9 Mon', '16 Mon', '23 Mon']);
  });

  it('snaps a tick sent for Monday onto Monday', () => {
    const task = { dueDate: mondays.startAt, recurrenceRule: mondays.recurrenceRule };
    const noonMonday = new Date('2026-11-16T17:00:00Z'); // noon EST
    expect(dayIn(snapToOccurrence(task, noonMonday, TORONTO), TORONTO)).toBe('16 Mon');
  });

  it('keeps an evening to-do on the weekday picked, though UTC is already on the next one', () => {
    // Mon/Wed 9pm Toronto = Tue/Thu 02:00Z.
    const evenings = {
      startAt: new Date('2026-11-03T02:00:00Z'),
      endAt: new Date('2026-11-03T02:30:00Z'),
      recurrenceRule: { frequency: 'weekly', interval: 1, daysOfWeek: [1, 3] },
    };
    const occ = expandOccurrences(evenings, new Date('2026-11-08T00:00:00Z'), new Date('2026-11-15T00:00:00Z'), TORONTO);
    expect(occ.map((o) => dayIn(o.startAt, TORONTO))).toEqual(['9 Mon', '11 Wed']);
    for (const o of occ) expect(o.startAt.getUTCHours()).toBe(2);
  });

  it('keeps a bi-weekly rule on alternate weeks', () => {
    const fortnightly = { ...mondays, recurrenceRule: { ...mondays.recurrenceRule, interval: 2 } };
    const occ = expandOccurrences(fortnightly, new Date('2026-11-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'), TORONTO);
    expect(occ.map((o) => dayIn(o.startAt, TORONTO))).toEqual(['2 Mon', '16 Mon', '30 Mon']);
  });

  it('keeps a daily to-do at Toronto midnight across the clock change', () => {
    const daily = { ...mondays, recurrenceRule: { frequency: 'daily', interval: 1 } };
    const occ = expandOccurrences(daily, new Date('2026-10-31T00:00:00Z'), new Date('2026-11-03T00:00:00Z'), TORONTO);
    expect(occ.map((o) => o.startAt.toISOString())).toEqual([
      '2026-10-31T04:00:00.000Z', '2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z',
    ]);
  });

  it('keeps a monthly to-do on the same date of the month', () => {
    const monthly = { ...mondays, recurrenceRule: { frequency: 'monthly', interval: 1 } };
    const occ = expandOccurrences(monthly, new Date('2026-11-01T00:00:00Z'), new Date('2027-01-31T00:00:00Z'), TORONTO);
    expect(occ.map((o) => dayIn(o.startAt, TORONTO))).toEqual(['19 Thu', '19 Sat', '19 Tue']);
  });

  it('behaves as before when no zone is given', () => {
    const occ = expandOccurrences(mondays, new Date('2026-11-08T00:00:00Z'), new Date('2026-11-17T00:00:00Z'));
    expect(occ.map((o) => o.startAt.toISOString())).toEqual(['2026-11-09T04:00:00.000Z', '2026-11-16T04:00:00.000Z']);
  });
});

describe('ticking a Toronto user’s repeat on a UTC server', () => {
  const task = { dueDate: mondays.startAt, recurrenceRule: mondays.recurrenceRule };
  const monday = new Date('2026-11-16T05:00:00Z'); // Toronto midnight, EST

  it('ticks and unticks the Monday it was sent for', () => {
    const ticked = toggleOccurrenceDate(task, [], monday, TORONTO);
    expect(ticked).toEqual([monday.toISOString()]);
    expect(toggleOccurrenceDate(task, ticked, monday, TORONTO)).toEqual([]);
  });

  // Ticks written before this fix sit an hour early (Sunday 11pm in Toronto). They must still
  // count for the Monday they were meant for, and unticking must clear them.
  const oldTick = '2026-11-16T04:00:00.000Z';

  it('still reads a tick stored under the old UTC expansion', () => {
    const done = resolveOccurrenceDates(task, [oldTick], new Date('2026-11-15T00:00:00Z'), new Date('2026-11-22T00:00:00Z'), TORONTO);
    expect(done.has(monday.toISOString())).toBe(true);
  });

  it('clears that old tick when the Monday is unticked', () => {
    expect(toggleOccurrenceDate(task, [oldTick], monday, TORONTO)).toEqual([]);
  });

  it('ignores ticks far outside the window being read', () => {
    const done = resolveOccurrenceDates(task, ['2026-10-19T04:00:00.000Z'], new Date('2026-11-15T00:00:00Z'), new Date('2026-11-22T00:00:00Z'), TORONTO);
    expect(done.size).toBe(0);
  });

  it('resolves a Monday to its Toronto occurrence when the schedule is remapped', () => {
    expect(occurrenceOnDay(task, new Date('2026-11-16T17:00:00Z'), TORONTO)).toEqual(monday);
    expect(occurrenceOnDay(task, new Date('2026-11-15T17:00:00Z'), TORONTO)).toBeNull();
  });
});

describe('isValidTimeZone', () => {
  it('accepts IANA zones and rejects anything else', () => {
    expect(isValidTimeZone(TORONTO)).toBe(true);
    for (const bad of [undefined, '', 'Not/AZone', 42, 'x'.repeat(65)]) expect(isValidTimeZone(bad)).toBe(false);
  });
});

