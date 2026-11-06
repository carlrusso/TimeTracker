// Unit tests for the billing math — the numbers that get invoiced. Run with
// `npm test` (Node's built-in test runner, no dependencies).
//
// Dates are built with `new Date(y, mo-1, d, ...)` and bucketed with localDate,
// both in the machine's local timezone, so these tests pass in any timezone.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  roundQuarterMs,
  summarizeMonth,
  QUARTER_MS,
  rollupWeek,
  summarizeWeek,
  mondayOf,
  weekDays,
  addDays,
  monthRange,
  localDate,
  monthOf,
  canApproveMonth,
} from './billing.js';

// ---- helpers --------------------------------------------------------------

const MIN = 60 * 1000;
const at = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
const hours = (ms) => ms / 3_600_000; // ms -> decimal hours, for readable assertions
// A completed entry that starts at the given local time and lasts `minutes`.
const entry = (projectId, start, minutes) => ({
  projectId,
  startTime: start,
  endTime: start + minutes * MIN,
});

// ---- roundQuarterMs -------------------------------------------------------

test('roundQuarterMs: zero and exact multiples are unchanged', () => {
  assert.equal(roundQuarterMs(0), 0);
  assert.equal(roundQuarterMs(QUARTER_MS), QUARTER_MS); // 15 min
  assert.equal(roundQuarterMs(60 * MIN), 60 * MIN); // 1:00 -> 1.0
  assert.equal(hours(roundQuarterMs(75 * MIN)), 1.25); // 75 min is exactly 5 quarters
});

test('roundQuarterMs: snaps to the nearest 15-minute (0.25 hr) step', () => {
  // The headline example: 1:08 bills as 1.25, 1:06 bills as 1.0.
  assert.equal(hours(roundQuarterMs(68 * MIN)), 1.25);
  assert.equal(hours(roundQuarterMs(66 * MIN)), 1.0);
  // 23 min rounds up to 0.5, 38 min rounds up to 0.75.
  assert.equal(hours(roundQuarterMs(23 * MIN)), 0.5);
  assert.equal(hours(roundQuarterMs(38 * MIN)), 0.75);
});

test('roundQuarterMs: half-step (7.5 min) rounds up, just under rounds to zero', () => {
  assert.equal(hours(roundQuarterMs(7.5 * MIN)), 0.25); // exactly half a step -> up
  assert.equal(roundQuarterMs(7.5 * MIN - 1), 0); // a hair under -> 0
  assert.equal(roundQuarterMs(5 * MIN), 0); // 5 min -> not billable
  assert.equal(roundQuarterMs(1000), 0); // 1 second -> 0
});

// ---- summarizeMonth: per-day rounding -------------------------------------

test('summarizeMonth: one entry bills its rounded time, with the note attached', () => {
  const out = summarizeMonth({
    monthStr: '2026-03',
    entries: [entry(1, at(2026, 3, 10, 9, 0), 68)], // 1:08 -> 1.25
    notes: [{ project_id: 1, date: '2026-03-10', content: 'kickoff call' }],
    names: new Map([[1, 'Acme']]),
    activeIds: new Set([1]),
  });

  assert.equal(out.projects.length, 1);
  assert.equal(out.projects[0].name, 'Acme');
  assert.equal(out.projects[0].daysWorked, 1);
  assert.equal(hours(out.projects[0].billedMs), 1.25);
  assert.equal(hours(out.grandBilledMs), 1.25);

  assert.equal(out.detail.length, 1);
  assert.deepEqual(
    { date: out.detail[0].date, note: out.detail[0].note, hrs: hours(out.detail[0].billedMs) },
    { date: '2026-03-10', note: 'kickoff call', hrs: 1.25 }
  );
});

test('summarizeMonth: bills the SUM of per-day rounding, not the rounded total', () => {
  // Two days of 1:08 each. Per-day: 1:08 -> 1.25, so 1.25 + 1.25 = 2.5 hr billed.
  // The raw total is 2:16 = 2.27 hr, which would round to 2.25 — a different (wrong
  // for this billing model) answer. This is the core invoicing guarantee.
  const out = summarizeMonth({
    monthStr: '2026-03',
    entries: [
      entry(1, at(2026, 3, 10, 9, 0), 68),
      entry(1, at(2026, 3, 11, 9, 0), 68),
    ],
    names: new Map([[1, 'Acme']]),
    activeIds: new Set([1]),
  });

  assert.equal(out.projects[0].daysWorked, 2);
  assert.equal(hours(out.projects[0].billedMs), 2.5);
  assert.equal(hours(out.grandBilledMs), 2.5);
});

test('summarizeMonth: multiple entries on one day sum BEFORE rounding', () => {
  // 20 min + 48 min on the same day = 68 min in one cell -> rounds once to 1.25.
  // (Rounding each entry separately would give 0.25 + 0.75 = 1.0 here, and a
  // 8-min + 8-min day would wrongly bill 0.5 instead of 0.25 — so the single
  // round per day matters.)
  const out = summarizeMonth({
    monthStr: '2026-03',
    entries: [
      entry(1, at(2026, 3, 10, 9, 0), 20),
      entry(1, at(2026, 3, 10, 13, 0), 48),
    ],
    names: new Map([[1, 'Acme']]),
    activeIds: new Set([1]),
  });

  assert.equal(out.projects[0].daysWorked, 1);
  assert.equal(hours(out.projects[0].billedMs), 1.25);
  assert.equal(out.detail.length, 1);
});

// ---- summarizeMonth: thresholds and notes ---------------------------------

test('summarizeMonth: a sub-7.5-min day is not billable but its note survives', () => {
  const out = summarizeMonth({
    monthStr: '2026-03',
    entries: [entry(1, at(2026, 3, 10, 9, 0), 5)], // 5 min -> rounds to 0
    notes: [{ project_id: 1, date: '2026-03-10', content: 'quick sync' }],
    names: new Map([[1, 'Acme']]),
    activeIds: new Set([1]),
  });

  // Nothing billable -> the project is absent from the invoice summary.
  assert.equal(out.projects.length, 0);
  assert.equal(out.grandBilledMs, 0);
  // ...but the activity note is preserved in the detail, at 0.0 hours.
  assert.equal(out.detail.length, 1);
  assert.equal(out.detail[0].note, 'quick sync');
  assert.equal(out.detail[0].billedMs, 0);
});

test('summarizeMonth: daysWorked counts only billable days', () => {
  const out = summarizeMonth({
    monthStr: '2026-03',
    entries: [
      entry(1, at(2026, 3, 10, 9, 0), 68), // billable
      entry(1, at(2026, 3, 11, 9, 0), 5), // rounds away
    ],
    names: new Map([[1, 'Acme']]),
    activeIds: new Set([1]),
  });

  assert.equal(out.projects[0].daysWorked, 1);
  assert.equal(hours(out.projects[0].billedMs), 1.25);
});

test('summarizeMonth: notes outside the month are ignored', () => {
  const out = summarizeMonth({
    monthStr: '2026-03',
    entries: [entry(1, at(2026, 3, 10, 9, 0), 60)],
    notes: [
      { project_id: 1, date: '2026-02-28', content: 'last month' },
      { project_id: 1, date: '2026-04-01', content: 'next month' },
    ],
    names: new Map([[1, 'Acme']]),
    activeIds: new Set([1]),
  });

  assert.equal(out.detail.length, 1);
  assert.equal(out.detail[0].note, ''); // neither stray note attached
});

// ---- summarizeMonth: running timer, ordering, archived --------------------

test('summarizeMonth: the running timer is billed using `now`', () => {
  const start = at(2026, 3, 12, 9, 0);
  const out = summarizeMonth({
    monthStr: '2026-03',
    active: { projectId: 1, startTime: start },
    now: start + 68 * MIN, // 1:08 elapsed
    names: new Map([[1, 'Acme']]),
    activeIds: new Set([1]),
  });

  assert.equal(hours(out.projects[0].billedMs), 1.25);
  assert.equal(out.detail[0].date, '2026-03-12');
});

test('summarizeMonth: a running timer outside the month is ignored', () => {
  const out = summarizeMonth({
    monthStr: '2026-03',
    active: { projectId: 1, startTime: at(2026, 4, 1, 9, 0) },
    now: at(2026, 4, 1, 10, 0),
    names: new Map([[1, 'Acme']]),
    activeIds: new Set([1]),
  });
  assert.equal(out.projects.length, 0);
  assert.equal(out.detail.length, 0);
});

test('summarizeMonth: summary sorts by name, detail sorts by date then name', () => {
  const out = summarizeMonth({
    monthStr: '2026-03',
    entries: [
      entry(2, at(2026, 3, 11, 9, 0), 60), // Beta, later day
      entry(1, at(2026, 3, 10, 9, 0), 60), // Acme, earlier day
      entry(2, at(2026, 3, 10, 9, 0), 60), // Beta, earlier day
    ],
    names: new Map([[1, 'Acme'], [2, 'Beta']]),
    activeIds: new Set([1, 2]),
  });

  assert.deepEqual(out.projects.map((p) => p.name), ['Acme', 'Beta']);
  assert.deepEqual(
    out.detail.map((d) => `${d.date} ${d.name}`),
    ['2026-03-10 Acme', '2026-03-10 Beta', '2026-03-11 Beta']
  );
});

test('summarizeMonth: archived flag and grand total', () => {
  const out = summarizeMonth({
    monthStr: '2026-03',
    entries: [
      entry(1, at(2026, 3, 10, 9, 0), 60), // 1.0
      entry(2, at(2026, 3, 10, 9, 0), 90), // 1.5
    ],
    names: new Map([[1, 'Acme'], [2, 'Beta']]),
    activeIds: new Set([1]), // project 2 is archived
  });

  const byName = Object.fromEntries(out.projects.map((p) => [p.name, p]));
  assert.equal(byName.Acme.archived, false);
  assert.equal(byName.Beta.archived, true);
  assert.equal(hours(out.grandBilledMs), 2.5);
});

test('summarizeMonth: unknown project id falls back to a #id name', () => {
  const out = summarizeMonth({
    monthStr: '2026-03',
    entries: [entry(99, at(2026, 3, 10, 9, 0), 60)],
    names: new Map(),
    activeIds: new Set(),
  });
  assert.equal(out.projects[0].name, '#99');
});

test('summarizeMonth: an empty month yields no projects and a zero total', () => {
  const out = summarizeMonth({ monthStr: '2026-03' });
  assert.deepEqual(out.projects, []);
  assert.deepEqual(out.detail, []);
  assert.equal(out.grandBilledMs, 0);
});

// ---- rollupWeek: round-then-sum -------------------------------------------

// The { startTime, endTime } of an entry starting at h:mi local time on a
// YYYY-MM-DD string, lasting `minutes`. Callers add their own projectId:
//   { projectId: 1, ...startOn('2026-07-02', 8, 0, 60) }
const startOn = (dateStr, h, mi, minutes) => {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const start = at(y, mo, d, h, mi);
  return { startTime: start, endTime: start + minutes * MIN };
};

test('rollupWeek: totals are the SUM of per-day rounding, not the rounded total', () => {
  // The reported bug: two days that round to 6.00h and 0.50h on their own
  // (6.5h round-then-sum), but whose raw sum (6.25h) would round to 6.25.
  const d1 = 352.5 * MIN; // -> 6.00h
  const d2 = 22.5 * MIN; //  -> 0.50h
  const { rowTotals, colTotals, grandTotal } = rollupWeek([[d1, d2, 0, 0, 0, 0, 0]], {
    rounding: true,
  });
  assert.equal(hours(rowTotals[0]), 6.5);
  assert.equal(hours(grandTotal), 6.5);
  assert.equal(hours(colTotals[0]), 6.0);
  assert.equal(hours(colTotals[1]), 0.5);
});

test('rollupWeek: with rounding off, totals are the raw sums', () => {
  const d1 = 352.5 * MIN;
  const d2 = 22.5 * MIN;
  const { rowTotals, grandTotal } = rollupWeek([[d1, d2, 0, 0, 0, 0, 0]], { rounding: false });
  assert.equal(rowTotals[0], d1 + d2);
  assert.equal(grandTotal, d1 + d2);
});

test('rollupWeek: rows, columns, and grand total all reconcile', () => {
  const grid = [
    [8 * MIN, 8 * MIN, 0, 0, 0, 0, 0], // two 8-min days -> 0.25 each
    [23 * MIN, 0, 0, 0, 0, 0, 0], //      23 min -> 0.5
  ];
  const { rowTotals, colTotals, grandTotal } = rollupWeek(grid, { rounding: true });
  assert.equal(hours(rowTotals[0]), 0.5); // 0.25 + 0.25
  assert.equal(hours(rowTotals[1]), 0.5);
  assert.equal(hours(colTotals[0]), 0.75); // 0.25 + 0.5
  assert.equal(hours(colTotals[1]), 0.25);
  // The grand total is consistent whether you add across rows or down columns.
  assert.equal(grandTotal, rowTotals.reduce((a, b) => a + b, 0));
  assert.equal(grandTotal, colTotals.reduce((a, b) => a + b, 0));
  assert.equal(hours(grandTotal), 1.0);
});

test('rollupWeek: an empty grid yields a zero grand total', () => {
  const { rowTotals, colTotals, grandTotal } = rollupWeek([], { rounding: true });
  assert.deepEqual(rowTotals, []);
  assert.deepEqual(colTotals, [0, 0, 0, 0, 0, 0, 0]);
  assert.equal(grandTotal, 0);
});

// ---- summarizeWeek: bucketing, timer, archived ----------------------------

test('summarizeWeek: buckets entries by day and bills round-then-sum', () => {
  const ws = mondayOf('2026-03-11'); // Monday of that week
  const days = weekDays(ws);
  const out = summarizeWeek({
    weekStart: ws,
    entries: [
      { projectId: 1, ...startOn(days[0], 9, 0, 68) }, // Mon 1:08 -> 1.25
      { projectId: 1, ...startOn(days[1], 9, 0, 68) }, // Tue 1:08 -> 1.25
      { projectId: 1, ...startOn(days[2], 9, 0, 5) }, //  Wed 5 min -> 0 (dropped)
      { projectId: 2, ...startOn(days[0], 9, 0, 90) }, // Beta Mon 1.5
    ],
    names: new Map([[1, 'Acme'], [2, 'Beta']]),
    activeIds: new Set([1]), // Beta is archived
  });

  assert.equal(out.weekStart, ws);
  assert.equal(out.weekEnd, days[6]);
  assert.deepEqual(out.projects.map((p) => p.name), ['Acme', 'Beta']);

  const byName = Object.fromEntries(out.projects.map((p) => [p.name, p]));
  assert.equal(byName.Acme.archived, false);
  assert.equal(byName.Beta.archived, true);
  // Raw day cells are preserved for display; totals are round-then-sum.
  assert.equal(byName.Acme.daily[0], 68 * MIN);
  assert.equal(hours(byName.Acme.total), 2.5); // 1.25 + 1.25 + 0
  assert.equal(hours(byName.Beta.total), 1.5);
  assert.equal(hours(out.dailyTotals[0]), 2.75); // Acme 1.25 + Beta 1.5
  assert.equal(hours(out.dailyTotals[1]), 1.25);
  assert.equal(hours(out.grandTotal), 4.0);
});

test('summarizeWeek: bills the running timer using now', () => {
  const ws = mondayOf('2026-03-11');
  const days = weekDays(ws);
  const [y, mo, d] = days[2].split('-').map(Number);
  const start = at(y, mo, d, 9, 0);
  const out = summarizeWeek({
    weekStart: ws,
    active: { projectId: 1, startTime: start },
    now: start + 68 * MIN, // 1:08 elapsed -> 1.25
    names: new Map([[1, 'Acme']]),
    activeIds: new Set([1]),
  });
  assert.equal(out.projects[0].daily[2], 68 * MIN);
  assert.equal(hours(out.projects[0].total), 1.25);
});

test('summarizeWeek: files each note under its project and weekday', () => {
  const ws = mondayOf('2026-03-11');
  const days = weekDays(ws);
  const out = summarizeWeek({
    weekStart: ws,
    entries: [{ projectId: 1, ...startOn(days[0], 9, 0, 180) }],
    notes: [
      { project_id: 1, date: days[0], content: 'refactor workflow' },
      { project_id: 1, date: days[3], content: '' }, // cleared note
      { project_id: 1, date: '2026-03-01', content: 'last week' }, // outside
      { project_id: 3, date: days[1], content: 'unlisted project' }, // archived
    ],
    names: new Map([[1, 'Acme'], [2, 'Beta'], [3, 'Gone']]),
    activeIds: new Set([1, 2]),
  });

  const byName = Object.fromEntries(out.projects.map((p) => [p.name, p]));
  assert.deepEqual(byName.Acme.notes, ['refactor workflow', '', '', '', '', '', '']);
  assert.deepEqual(byName.Beta.notes, ['', '', '', '', '', '', '']);
  // A note alone lists an archived project with no time that week.
  assert.equal(byName.Gone.archived, true);
  assert.deepEqual(byName.Gone.daily, [0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(byName.Gone.notes, ['', 'unlisted project', '', '', '', '', '']);
  assert.equal(out.grandTotal, 3 * 60 * MIN);
});

test('summarizeWeek: entries outside the week are ignored', () => {
  const ws = mondayOf('2026-03-11');
  const out = summarizeWeek({
    weekStart: ws,
    entries: [{ projectId: 1, ...startOn(addDays(ws, 7), 9, 0, 60) }], // next Monday
    names: new Map([[1, 'Acme']]),
    activeIds: new Set([1]),
  });
  assert.equal(out.grandTotal, 0);
});

// ---- weekly ⇄ monthly reconciliation --------------------------------------

test('weekly totals reconcile with the monthly total across a whole month', () => {
  const month = '2026-07';
  // Edge cases, all within July 2026 (Jul 1 = Wed, Jul 31 = Fri):
  const entries = [
    // Straddle: two days rounding to 6.00h and 0.50h (round-then-sum = 6.5h),
    // in the boundary week that starts in June.
    { projectId: 1, ...startOn('2026-07-02', 8, 0, 352.5) },
    { projectId: 1, ...startOn('2026-07-03', 8, 0, 22.5) },
    // Two entries on one day sum before rounding: 4 + 4 = 8 min -> 0.25h.
    { projectId: 2, ...startOn('2026-07-06', 9, 0, 4) },
    { projectId: 2, ...startOn('2026-07-06', 11, 0, 4) },
    // A lone sub-threshold day -> rounds away to 0, not billable.
    { projectId: 2, ...startOn('2026-07-07', 9, 0, 5) },
    // Ordinary days in other weeks.
    { projectId: 1, ...startOn('2026-07-15', 9, 0, 68) }, // 1.25h
    { projectId: 3, ...startOn('2026-07-20', 9, 0, 90) }, // 1.5h
    { projectId: 3, ...startOn('2026-07-31', 9, 0, 23) }, // 0.5h, boundary week
  ];
  const names = new Map([[1, 'Acme'], [2, 'Beta'], [3, 'Gamma']]);
  const activeIds = new Set([1, 2, 3]);

  const monthOut = summarizeMonth({ monthStr: month, entries, names, activeIds });

  // Every Mon–Sun week that overlaps the month.
  const [startMs, endMs] = monthRange(month);
  const lastMonday = mondayOf(localDate(endMs - 1));
  const weeks = [];
  for (let ws = mondayOf(localDate(startMs)); ws <= lastMonday; ws = addDays(ws, 7)) {
    weeks.push(ws);
  }
  assert.equal(weeks.length, 5); // Jun 29, Jul 6, Jul 13, Jul 20, Jul 27

  const weekly = weeks.map((ws) =>
    summarizeWeek({ weekStart: ws, entries, names, activeIds, rounding: true })
  );

  // Grand totals reconcile: the weeks add up to exactly the monthly total.
  const weeklyGrand = weekly.reduce((a, wk) => a + wk.grandTotal, 0);
  assert.equal(weeklyGrand, monthOut.grandBilledMs);
  assert.equal(hours(weeklyGrand), 10.0);

  // ...and they reconcile per project, too.
  const monthlyByName = Object.fromEntries(monthOut.projects.map((p) => [p.name, p.billedMs]));
  const weeklyByName = {};
  for (const wk of weekly) {
    for (const p of wk.projects) weeklyByName[p.name] = (weeklyByName[p.name] ?? 0) + p.total;
  }
  for (const name of Object.keys(monthlyByName)) {
    assert.equal(weeklyByName[name], monthlyByName[name], `project ${name} should reconcile`);
  }
});

test('weekly ⇄ monthly: a week straddling the boundary counts out-of-month days', () => {
  // Jul 31 2026 (Fri) and Aug 1 (Sat) share the Jul 27–Aug 2 week. The week
  // counts both days; July's month total counts only Jul 31. This is why
  // reconciliation is defined over in-month days.
  const entries = [
    { projectId: 1, ...startOn('2026-07-31', 9, 0, 60) }, // July
    { projectId: 1, ...startOn('2026-08-01', 9, 0, 60) }, // August, same week
  ];
  const names = new Map([[1, 'Acme']]);
  const activeIds = new Set([1]);

  const wk = summarizeWeek({
    weekStart: mondayOf('2026-07-31'),
    entries,
    names,
    activeIds,
    rounding: true,
  });
  assert.equal(hours(wk.grandTotal), 2.0); // both days in the week

  const julOnly = entries.filter((e) => localDate(e.startTime).startsWith('2026-07'));
  const monthOut = summarizeMonth({ monthStr: '2026-07', entries: julOnly, names, activeIds });
  assert.equal(hours(monthOut.grandBilledMs), 1.0); // month counts only July 31
});

// ---- monthOf --------------------------------------------------------------

test('monthOf: an entry belongs to the month it STARTED in', () => {
  // 23:00 on 31 Jul -> 02:00 on 1 Aug. The entry bills wholly to July, so the
  // month must come from the start, never the end.
  assert.equal(monthOf(at(2026, 7, 31, 23, 0)), '2026-07');
  assert.equal(monthOf(at(2026, 8, 1, 2, 0)), '2026-08');
});

test('monthOf: month boundaries are inclusive at the start, exclusive at the end', () => {
  assert.equal(monthOf(at(2026, 8, 1, 0, 0)), '2026-08'); // first instant
  assert.equal(monthOf(at(2026, 8, 31, 23, 59)), '2026-08'); // last minute
  assert.equal(monthOf(at(2026, 9, 1, 0, 0)), '2026-09');
});

test('monthOf: agrees with the range summarizeMonth buckets by', () => {
  // Whatever monthOf claims, monthRange must contain it — otherwise a locked
  // month and a billed month could disagree about the same entry.
  const [start, end] = monthRange('2026-07');
  const lastMs = at(2026, 7, 31, 23, 59) + 59_000;
  assert.equal(monthOf(start), '2026-07');
  assert.equal(monthOf(lastMs), '2026-07');
  assert.ok(lastMs < end);
  assert.equal(monthOf(end), '2026-08'); // end is the next month's first instant
});

// ---- canApproveMonth ------------------------------------------------------

test('canApproveMonth: a finished, quiet month can be approved', () => {
  assert.equal(canApproveMonth({ month: '2026-07', now: at(2026, 8, 17, 12) }), null);
});

test('canApproveMonth: refuses the current month', () => {
  // Approving a month you are still working in would freeze a total that the
  // very next timer stop moves — and stopping a timer is never blocked.
  const why = canApproveMonth({ month: '2026-08', now: at(2026, 8, 17, 12) });
  assert.match(why, /once it is over/);
});

test('canApproveMonth: refuses a future month', () => {
  assert.match(canApproveMonth({ month: '2026-09', now: at(2026, 8, 17, 12) }), /once it is over/);
  assert.match(canApproveMonth({ month: '2027-01', now: at(2026, 8, 17, 12) }), /once it is over/);
});

test('canApproveMonth: refuses a finished month that still has a timer running', () => {
  // A timer started 31 Aug and still running on 2 Sep would write end_time into
  // August the moment it stops, moving an already-approved total.
  const why = canApproveMonth({
    month: '2026-08',
    openEntryCount: 1,
    now: at(2026, 9, 2, 10),
  });
  assert.match(why, /still running/);
});

test('canApproveMonth: the month-over rule is checked before the running-timer rule', () => {
  // Both broken at once: say the month is not over, which is the actionable one.
  const why = canApproveMonth({ month: '2026-08', openEntryCount: 1, now: at(2026, 8, 5, 10) });
  assert.match(why, /once it is over/);
});

test('canApproveMonth: a month is approvable on the first instant of the next one', () => {
  assert.equal(canApproveMonth({ month: '2026-08', now: at(2026, 9, 1, 0, 0) }), null);
  // ...but not one minute earlier.
  assert.match(canApproveMonth({ month: '2026-08', now: at(2026, 8, 31, 23, 59) }), /over/);
});

// ---- summarizeDays / daysBetween: arbitrary ranges for the client report ----

test('daysBetween lists an inclusive range across a month end, and [] when reversed', async () => {
  const { daysBetween } = await import('./billing.js');
  assert.deepEqual(daysBetween('2026-10-30', '2026-11-02'), [
    '2026-10-30',
    '2026-10-31',
    '2026-11-01',
    '2026-11-02',
  ]);
  assert.deepEqual(daysBetween('2026-11-02', '2026-11-02'), ['2026-11-02']);
  assert.deepEqual(daysBetween('2026-11-03', '2026-11-02'), []);
});

test('summarizeDays covers a Friday-to-Thursday range and ignores days outside it', async () => {
  const { summarizeDays, daysBetween } = await import('./billing.js');
  const at = (d, h, m = 0) => new Date(2026, 10, d, h, m).getTime();
  const days = daysBetween('2026-11-06', '2026-11-12'); // Fri .. Thu
  const s = summarizeDays({
    days,
    entries: [
      { projectId: 1, startTime: at(5, 9), endTime: at(5, 10) }, // Thu before: out
      { projectId: 1, startTime: at(6, 9), endTime: at(6, 10, 10) }, // Fri: 1:10
      { projectId: 1, startTime: at(12, 9), endTime: at(12, 11) }, // Thu: 2:00
      { projectId: 1, startTime: at(13, 9), endTime: at(13, 10) }, // Fri after: out
    ],
    notes: [
      { project_id: 1, date: '2026-11-06', content: 'development: #1' },
      { project_id: 1, date: '2026-11-13', content: 'out of range' },
    ],
    names: new Map([[1, 'Alpha']]),
    activeIds: new Set([1]),
  });
  assert.deepEqual(s.days, days);
  const [p] = s.projects;
  assert.equal(p.daily.length, 7);
  assert.equal(p.daily[0], 70 * 60000);
  assert.equal(p.daily[6], 120 * 60000);
  assert.deepEqual(p.notes, ['development: #1', '', '', '', '', '', '']);
  assert.equal(s.grandTotal, (75 + 120) * 60000); // 1:10 bills as 1:15
});

test('summarizeDays with no projects returns zeroed totals of the right length', async () => {
  const { summarizeDays } = await import('./billing.js');
  const s = summarizeDays({ days: ['2026-11-06', '2026-11-07', '2026-11-08'] });
  assert.deepEqual(s.projects, []);
  assert.deepEqual(s.dailyTotals, [0, 0, 0]);
  assert.equal(s.grandTotal, 0);
});
