// Unit tests for the reassignment split math — the arithmetic that decides which
// rows get rewritten when time moves between projects. Run with `npm test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planReassign,
  findOverlap,
  overlaps,
  guardRange,
  findCovering,
  monthsTouchedByReassign,
} from './entries.js';

const MIN = 60 * 1000;
const at = (h, mi = 0) => new Date(2026, 6, 29, h, mi, 0, 0).getTime(); // 29 Jul 2026, local

// A two-hour entry on project 1: 10:00 → 12:00.
const base = () => ({ id: 7, projectId: 1, startTime: at(10), endTime: at(12) });

// ---- whole-entry moves ----------------------------------------------------

test('no range given: moves the whole entry by re-pointing it', () => {
  const p = planReassign(base(), { projectId: 2 });
  assert.equal(p.moveWhole, true);
  assert.equal(p.updateOriginal, null);
  assert.equal(p.insertMoved, null);
  assert.equal(p.insertRemainder, null);
  assert.equal(p.movedMs, 120 * MIN);
  assert.equal(p.remainingMs, 0);
});

test('range covering the entry exactly is treated as a whole move', () => {
  const p = planReassign(base(), { projectId: 2, from: at(10), to: at(12) });
  assert.equal(p.moveWhole, true);
  assert.equal(p.updateOriginal, null);
  assert.equal(p.movedMs, 120 * MIN);
});

// ---- partial moves -------------------------------------------------------

test('leading slice: original starts later, moved slice is inserted', () => {
  const p = planReassign(base(), { projectId: 2, from: at(10), to: at(10, 30) });
  assert.equal(p.moveWhole, false);
  assert.deepEqual(p.updateOriginal, { startTime: at(10, 30), endTime: at(12) });
  assert.deepEqual(p.insertMoved, { startTime: at(10), endTime: at(10, 30) });
  assert.equal(p.insertRemainder, null);
  assert.equal(p.movedMs, 30 * MIN);
  assert.equal(p.remainingMs, 90 * MIN);
});

test('trailing slice: original ends earlier', () => {
  const p = planReassign(base(), { projectId: 2, from: at(11, 30), to: at(12) });
  assert.equal(p.moveWhole, false);
  assert.deepEqual(p.updateOriginal, { startTime: at(10), endTime: at(11, 30) });
  assert.deepEqual(p.insertMoved, { startTime: at(11, 30), endTime: at(12) });
  assert.equal(p.insertRemainder, null);
  assert.equal(p.movedMs, 30 * MIN);
  assert.equal(p.remainingMs, 90 * MIN);
});

test('middle slice: original keeps the head and gains a row for the tail', () => {
  const p = planReassign(base(), { projectId: 2, from: at(10, 45), to: at(11, 15) });
  assert.equal(p.moveWhole, false);
  assert.deepEqual(p.updateOriginal, { startTime: at(10), endTime: at(10, 45) });
  assert.deepEqual(p.insertRemainder, { startTime: at(11, 15), endTime: at(12) });
  assert.deepEqual(p.insertMoved, { startTime: at(10, 45), endTime: at(11, 15) });
  assert.equal(p.movedMs, 30 * MIN);
  assert.equal(p.remainingMs, 90 * MIN);
});

// Every plan must conserve time: what moves plus what stays equals the original.
test('all split shapes conserve the entry total', () => {
  const ranges = [
    [at(10), at(10, 30)],
    [at(11, 30), at(12)],
    [at(10, 45), at(11, 15)],
    [at(10), at(12)],
  ];
  for (const [from, to] of ranges) {
    const p = planReassign(base(), { projectId: 2, from, to });
    assert.equal(p.movedMs + p.remainingMs, 120 * MIN, `range ${from}-${to}`);

    // The rows the plan writes must cover the original span with no overlap.
    const spans = [p.insertMoved, p.updateOriginal, p.insertRemainder].filter(Boolean);
    if (spans.length) {
      const covered = spans.reduce((a, s) => a + (s.endTime - s.startTime), 0);
      assert.equal(covered, 120 * MIN, `coverage for range ${from}-${to}`);
    }
  }
});

// ---- running entries -----------------------------------------------------

test('a running entry can be moved whole', () => {
  const running = { id: 8, projectId: 1, startTime: at(10), endTime: null };
  const p = planReassign(running, { projectId: 2 });
  assert.equal(p.moveWhole, true);
  assert.equal(p.updateOriginal, null);
});

test('a running entry cannot be split', () => {
  const running = { id: 8, projectId: 1, startTime: at(10), endTime: null };
  assert.throws(() => planReassign(running, { projectId: 2, from: at(10), to: at(10, 30) }), /running timer/);
});

// ---- rejections ----------------------------------------------------------

test('rejects a missing or non-numeric target project', () => {
  assert.throws(() => planReassign(base(), {}), /target project/);
  assert.throws(() => planReassign(base(), { projectId: NaN }), /target project/);
});

test('rejects moving time to the project it is already on', () => {
  assert.throws(() => planReassign(base(), { projectId: 1 }), /already assigned/);
});

test('rejects an inverted or empty range', () => {
  assert.throws(() => planReassign(base(), { projectId: 2, from: at(11), to: at(11) }), /must be after/);
  assert.throws(() => planReassign(base(), { projectId: 2, from: at(11), to: at(10) }), /must be after/);
});

test('rejects a range reaching outside the entry', () => {
  assert.throws(() => planReassign(base(), { projectId: 2, from: at(9), to: at(11) }), /inside the entry/);
  assert.throws(() => planReassign(base(), { projectId: 2, from: at(11), to: at(13) }), /inside the entry/);
});

// Half a range must not fall through to "move the whole entry" — that would move
// far more time than the caller asked for.
test('rejects a half-specified range', () => {
  assert.throws(() => planReassign(base(), { projectId: 2, from: at(10, 30) }), /both a start and an end/);
  assert.throws(() => planReassign(base(), { projectId: 2, to: at(10, 30) }), /both a start and an end/);
  assert.throws(
    () => planReassign(base(), { projectId: 2, from: at(10, 30), to: null }),
    /both a start and an end/
  );
});

test('rejects unparseable range bounds', () => {
  assert.throws(() => planReassign(base(), { projectId: 2, from: 'x', to: at(11) }), /Invalid start or end/);
});

test('rejects a missing entry', () => {
  assert.throws(() => planReassign(null, { projectId: 2 }), /not found/);
});

// ---- overlap detection ----------------------------------------------------

// Reuses the `at()` helper defined at the top of this file.
const entry = (id, startTime, endTime, projectId = 1) => ({
  id,
  projectId,
  startTime,
  endTime,
  projectName: `P${projectId}`,
});

test('touching entries do not overlap', () => {
  // The single most important case: stopping one timer and starting another
  // produces these constantly, as does splitting an entry.
  assert.equal(overlaps(at(9), at(10), at(10), at(11)), false);
  assert.equal(overlaps(at(10), at(11), at(9), at(10)), false);
  assert.equal(findOverlap({ startTime: at(10), endTime: at(11) }, [entry(1, at(9), at(10))]), null);
});

test('genuinely shared time overlaps, in either direction', () => {
  assert.equal(overlaps(at(9), at(11), at(10), at(12)), true);
  assert.equal(overlaps(at(10), at(12), at(9), at(11)), true);
  // Fully contained, both ways round.
  assert.equal(overlaps(at(9), at(12), at(10), at(11)), true);
  assert.equal(overlaps(at(10), at(11), at(9), at(12)), true);
});

test('a one-second sliver still counts as an overlap', () => {
  // The real database had several of these, from timers stopped and restarted.
  const existing = [entry(1, at(13), at(14) + 1000)];
  const clash = findOverlap({ startTime: at(14), endTime: at(15) }, existing);
  assert.equal(clash?.id, 1);
});

test('overlaps are detected across different projects', () => {
  const existing = [entry(1, at(9), at(11), 1)];
  const clash = findOverlap({ startTime: at(10), endTime: at(12) }, existing, {});
  assert.equal(clash?.projectId, 1);
});

test('the entry being edited is ignored, so it cannot clash with itself', () => {
  const existing = [entry(7, at(9), at(11))];
  assert.equal(findOverlap({ startTime: at(9), endTime: at(11) }, existing, { ignoreIds: [7] }), null);
  // ...but a different entry at the same time still clashes.
  assert.equal(
    findOverlap({ startTime: at(9), endTime: at(11) }, existing, { ignoreIds: [8] })?.id,
    7
  );
});

test('a running entry is bounded by now, not treated as infinite', () => {
  const existing = [entry(1, at(9), null)];
  const now = at(12);
  // Before now: shares time with what the timer has already covered.
  assert.equal(findOverlap({ startTime: at(10), endTime: at(11) }, existing, { now })?.id, 1);
  // After now: the timer has not covered that ground yet, so no clash.
  assert.equal(findOverlap({ startTime: at(13), endTime: at(14) }, existing, { now }), null);
});

test('a zero-length or inverted range clashes with nothing', () => {
  const existing = [entry(1, at(9), at(17))];
  assert.equal(findOverlap({ startTime: at(10), endTime: at(10) }, existing), null);
  assert.equal(findOverlap({ startTime: at(11), endTime: at(10) }, existing), null);
});

test('an empty schedule never clashes', () => {
  assert.equal(findOverlap({ startTime: at(9), endTime: at(10) }, []), null);
  assert.equal(findOverlap({ startTime: at(9), endTime: at(10) }), null);
});

// This property is why the reassign endpoint deliberately skips the overlap
// check: whatever planReassign emits covers exactly the span the original entry
// covered, no more and no less, so it cannot introduce a new clash.
test('a reassign partitions the original span, so it adds no overlap', () => {
  const S = at(9);
  const E = at(17);
  const cases = [
    { from: S, to: at(11) }, // leading slice
    { from: at(15), to: E }, // trailing slice
    { from: at(11), to: at(13) }, // middle slice
  ];
  for (const { from, to } of cases) {
    const plan = planReassign({ id: 1, projectId: 1, startTime: S, endTime: E }, {
      projectId: 2,
      from,
      to,
    });
    const pieces = [plan.updateOriginal, plan.insertRemainder, plan.insertMoved].filter(Boolean);
    // Every piece sits inside the original span...
    for (const p of pieces) assert.ok(p.startTime >= S && p.endTime <= E);
    // ...they add up to it exactly...
    const covered = pieces.reduce((a, p) => a + (p.endTime - p.startTime), 0);
    assert.equal(covered, E - S);
    // ...and none of them overlaps another.
    for (let i = 0; i < pieces.length; i++) {
      for (let j = i + 1; j < pieces.length; j++) {
        assert.equal(
          overlaps(pieces[i].startTime, pieces[i].endTime, pieces[j].startTime, pieces[j].endTime),
          false
        );
      }
    }
  }
});

// ---- what a write claims --------------------------------------------------

test('a completed entry claims exactly its own span', () => {
  const r = guardRange({ startTime: at(9), endTime: at(11) }, at(15));
  assert.deepEqual(r, { startTime: at(9), endTime: at(11) });
});

// The regression this exists for: a running entry was exempt from the overlap
// check, so back-dating a timer swallowed earlier entries silently.
test('a running entry claims the time it has already covered', () => {
  const r = guardRange({ startTime: at(9), endTime: null }, at(12));
  assert.deepEqual(r, { startTime: at(9), endTime: at(12) });
  // ...and that claim collides with an entry sitting in the middle of it.
  const existing = [entry(1, at(10), at(11))];
  assert.equal(findOverlap(r, existing, { now: at(12) })?.id, 1);
});

test('a timer just started, or dated in the future, claims nothing', () => {
  assert.equal(guardRange({ startTime: at(12), endTime: null }, at(12)), null);
  assert.equal(guardRange({ startTime: at(14), endTime: null }, at(12)), null);
  // Nothing claimed means nothing to reject.
  assert.equal(findOverlap({ startTime: at(9), endTime: at(9) }, [entry(1, at(8), at(17))]), null);
});

test('a running entry does not claim time it has not reached', () => {
  const r = guardRange({ startTime: at(9), endTime: null }, at(12));
  // An entry entirely after now is untouched by the running timer.
  assert.equal(findOverlap(r, [entry(1, at(13), at(14))], { now: at(12) }), null);
});

// ---- starting a timer -----------------------------------------------------

test('an entry spanning this moment blocks starting a timer', () => {
  const existing = [entry(1, at(9), at(17))];
  assert.equal(findCovering(at(12), existing)?.id, 1);
});

test('the moment a block ends is free, so back-to-back timers are fine', () => {
  // Half-open again: an entry ending at 12:00 does not cover 12:00.
  assert.equal(findCovering(at(12), [entry(1, at(9), at(12))]), null);
  // And one starting at 12:00 does cover it.
  assert.equal(findCovering(at(12), [entry(1, at(12), at(13))])?.id, 1);
});

test('the currently-running timer never blocks starting another', () => {
  // It is bounded at now, and [start, now) does not contain now — otherwise
  // switching projects would be impossible.
  assert.equal(findCovering(at(12), [entry(1, at(9), null)], { now: at(12) }), null);
});

// The race this pins down: findCovering used to leave `now` to findOverlap's
// own Date.now(). That reading lands AFTER the instant being probed, so the
// already-running timer's bound extended past it and it reported itself as
// covering the present — turning an ordinary "switch projects mid-timer" into a
// 409, but only once a millisecond happened to elapse between the two readings.
// Omitting opts entirely must be safe, because that is how callers will write it.
test('a running timer never covers the instant probed, even with no opts', () => {
  // at(12) is in the past relative to the real clock, so a stray Date.now()
  // inside findOverlap would extend the running entry past it and match.
  assert.equal(findCovering(at(12), [entry(1, at(9), null)]), null);
  // The same holds for the exact instant the timer started.
  assert.equal(findCovering(at(9), [entry(1, at(9), null)]), null);
});

test('an explicit now still wins over the probed instant', () => {
  // Bounding at 13:00 means the timer HAS covered 12:00 by then.
  assert.equal(findCovering(at(12), [entry(1, at(9), null)], { now: at(13) })?.id, 1);
});

test('a completed entry still blocks the instant it covers, opts or not', () => {
  assert.equal(findCovering(at(12), [entry(1, at(9), at(17))])?.id, 1);
  assert.equal(findCovering(at(12), [entry(1, at(9), at(12))]), null); // half-open
});

// ---- months touched by a reassign -----------------------------------------
//
// These guard the month-approval lock. The subtle case is that a PARTIAL
// reassign reshapes the original row, and the reshaped start time can land in a
// different month than the original did — so the months a reassign writes into
// are not simply the entry's own month.

// An entry that straddles a month boundary: 23:00 on 31 Jul -> 02:00 on 1 Aug.
// It bills wholly to July, because an entry belongs to the month it started in.
const straddler = () => ({
  id: 9,
  projectId: 1,
  startTime: new Date(2026, 6, 31, 23, 0, 0, 0).getTime(),
  endTime: new Date(2026, 7, 1, 2, 0, 0, 0).getTime(),
});
const jul31 = (h, mi = 0) => new Date(2026, 6, 31, h, mi, 0, 0).getTime();
const aug1 = (h, mi = 0) => new Date(2026, 7, 1, h, mi, 0, 0).getTime();

test('whole move: only the entry\'s own month is touched', () => {
  const e = straddler();
  const plan = planReassign(e, { projectId: 2 });
  assert.deepEqual(monthsTouchedByReassign(e, plan), ['2026-07']);
});

test('leading slice: the original row migrates INTO the next month', () => {
  // Move 23:00–00:30 away. What is left of the original starts 1 Aug 00:30, so
  // 1.5h moves off July's invoice and onto August's. Both months are written to.
  const e = straddler();
  const plan = planReassign(e, { projectId: 2, from: jul31(23), to: aug1(0, 30) });
  assert.equal(plan.updateOriginal.startTime, aug1(0, 30));
  assert.deepEqual(monthsTouchedByReassign(e, plan), ['2026-07', '2026-08']);
});

test('trailing slice: the moved row lands in the next month', () => {
  // The original keeps its July start; the carved-out slice starts in August.
  const e = straddler();
  const plan = planReassign(e, { projectId: 2, from: aug1(0, 30), to: aug1(2) });
  assert.equal(plan.updateOriginal.startTime, jul31(23));
  assert.equal(plan.insertMoved.startTime, aug1(0, 30));
  assert.deepEqual(monthsTouchedByReassign(e, plan), ['2026-07', '2026-08']);
});

test('middle split: the remainder row can land in the next month', () => {
  // Carve out 23:30–00:30. Original keeps 23:00–23:30 (July); the remainder row
  // starts 1 Aug 00:30 (August); the moved slice starts in July.
  const e = straddler();
  const plan = planReassign(e, { projectId: 2, from: jul31(23, 30), to: aug1(0, 30) });
  assert.equal(plan.insertRemainder.startTime, aug1(0, 30));
  assert.deepEqual(monthsTouchedByReassign(e, plan), ['2026-07', '2026-08']);
});

test('an entry wholly inside one month never reports another', () => {
  const e = base(); // 10:00–12:00 on 29 Jul
  for (const plan of [
    planReassign(e, { projectId: 2 }),
    planReassign(e, { projectId: 2, from: at(10), to: at(11) }),
    planReassign(e, { projectId: 2, from: at(11), to: at(12) }),
    planReassign(e, { projectId: 2, from: at(10, 30), to: at(11, 30) }),
  ]) {
    assert.deepEqual(monthsTouchedByReassign(e, plan), ['2026-07']);
  }
});

test('the returned months are unique and sorted', () => {
  const e = straddler();
  const plan = planReassign(e, { projectId: 2, from: jul31(23, 30), to: aug1(0, 30) });
  const months = monthsTouchedByReassign(e, plan);
  assert.deepEqual(months, [...new Set(months)].sort());
});
