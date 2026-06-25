// Unit tests for the billing math — the numbers that get invoiced. Run with
// `npm test` (Node's built-in test runner, no dependencies).
//
// Dates are built with `new Date(y, mo-1, d, ...)` and bucketed with localDate,
// both in the machine's local timezone, so these tests pass in any timezone.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roundQuarterMs, summarizeMonth, QUARTER_MS } from './billing.js';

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
