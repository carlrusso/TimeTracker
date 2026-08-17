import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDayTimeline,
  hourBoundary,
  floorToHour,
  ceilToHour,
  MINUTE_MS,
  HOUR_MS,
} from './public/timeline.js';

// A plain Tuesday with no DST transition, built with local Date constructors so
// the whole file is timezone independent.
const Y = 2026;
const M = 2; // March (0-based)
const D = 10;
const at = (h, m = 0, s = 0) => new Date(Y, M, D, h, m, s, 0).getTime();
const nextDayAt = (h, m = 0) => new Date(Y, M, D + 1, h, m, 0, 0).getTime();
const dayStart = at(0);
const dayEnd = nextDayAt(0);

// buildDayTimeline with this day's bounds already filled in.
const build = (entries, opts = {}) =>
  buildDayTimeline({ entries, dayStart, dayEnd, now: at(12), ...opts });

let nextId = 1;
const entry = (startTime, endTime) => ({
  id: nextId++,
  projectId: 1,
  startTime,
  endTime,
});

const closeTo = (actual, expected, msg) =>
  assert.ok(
    Math.abs(actual - expected) < 0.001,
    `${msg ?? 'value'}: expected ~${expected}, got ${actual}`
  );

// ---- hour arithmetic ------------------------------------------------------

test('hourBoundary resolves an hour on the displayed day', () => {
  assert.equal(hourBoundary(dayStart, 7), at(7));
  assert.equal(hourBoundary(dayStart, 0), dayStart);
});

test('hourBoundary(24) is the midnight that closes the day', () => {
  assert.equal(hourBoundary(dayStart, 24), dayEnd);
});

test('floorToHour and ceilToHour leave an exact hour alone', () => {
  assert.equal(floorToHour(at(9)), at(9));
  assert.equal(ceilToHour(at(9)), at(9));
});

test('floorToHour and ceilToHour bracket a time mid-hour', () => {
  assert.equal(floorToHour(at(9, 30)), at(9));
  assert.equal(ceilToHour(at(9, 30)), at(10));
});

// ---- the default window ---------------------------------------------------

test('an empty day still renders the default working window', () => {
  const tl = build([]);
  assert.equal(tl.empty, true);
  assert.deepEqual(tl.segments, []);
  assert.deepEqual(tl.gaps, []);
  assert.equal(tl.windowStart, at(7));
  assert.equal(tl.windowEnd, at(19));
  assert.equal(tl.trackedMs, 0);
  assert.equal(tl.firstStart, null);
  assert.equal(tl.lastEnd, null);
});

test('a day inside working hours keeps the default window', () => {
  const tl = build([entry(at(9), at(17))]);
  assert.equal(tl.windowStart, at(7));
  assert.equal(tl.windowEnd, at(19));
});

test('the window expands down to the whole hour for an early start', () => {
  const tl = build([entry(at(5, 30), at(9))]);
  assert.equal(tl.windowStart, at(5));
  assert.equal(tl.windowEnd, at(19));
});

test('the window expands up to the whole hour for a late finish', () => {
  const tl = build([entry(at(9), at(20, 15))]);
  assert.equal(tl.windowStart, at(7));
  assert.equal(tl.windowEnd, at(21));
});

test('the window never spills past the day it is showing', () => {
  const tl = build([entry(at(0, 15), at(23, 50))]);
  assert.equal(tl.windowStart, dayStart);
  assert.equal(tl.windowEnd, dayEnd);
});

// ---- positioning ----------------------------------------------------------

test('a segment is positioned as a percentage of the window', () => {
  const [seg] = build([entry(at(9), at(10, 30))]).segments;
  // 7:00–19:00 is a 12-hour window: 9:00 sits 2/12 in, and 90 min is 1.5/12 wide.
  closeTo(seg.left, (2 / 12) * 100, 'left');
  closeTo(seg.width, (1.5 / 12) * 100, 'width');
  assert.equal(seg.ms, 90 * MINUTE_MS);
  assert.equal(seg.overflowMs, 0);
  assert.equal(seg.running, false);
});

test('a segment filling the window spans it exactly', () => {
  const [seg] = build([entry(at(7), at(19))]).segments;
  closeTo(seg.left, 0, 'left');
  closeTo(seg.width, 100, 'width');
});

test('segments come back in start order however they arrive', () => {
  const tl = build([entry(at(14), at(15)), entry(at(9), at(10))]);
  assert.deepEqual(
    tl.segments.map((s) => s.startTime),
    [at(9), at(14)]
  );
});

test('hour ticks cover the window and land on the hour', () => {
  const tl = build([]);
  assert.equal(tl.ticks.length, 13); // 7:00 through 19:00 inclusive
  assert.equal(tl.ticks[0].hour, 7);
  assert.equal(tl.ticks.at(-1).hour, 19);
  closeTo(tl.ticks[0].left, 0, 'first tick');
  closeTo(tl.ticks.at(-1).left, 100, 'last tick');
});

// ---- gaps -----------------------------------------------------------------

test('back-to-back entries leave no gap', () => {
  const tl = build([entry(at(9), at(10)), entry(at(10), at(11))]);
  assert.deepEqual(tl.gaps, []);
  assert.equal(tl.gapMs, 0);
});

test('a break between entries becomes a gap', () => {
  const tl = build([entry(at(9), at(10)), entry(at(11, 30), at(12))]);
  assert.equal(tl.gaps.length, 1);
  assert.equal(tl.gaps[0].startTime, at(10));
  assert.equal(tl.gaps[0].endTime, at(11, 30));
  assert.equal(tl.gaps[0].ms, 90 * MINUTE_MS);
  assert.equal(tl.gapMs, 90 * MINUTE_MS);
  closeTo(tl.gaps[0].left, (3 / 12) * 100, 'gap left');
  closeTo(tl.gaps[0].width, (1.5 / 12) * 100, 'gap width');
});

test('the time before the first entry and after the last are not gaps', () => {
  const tl = build([entry(at(9), at(10))]);
  assert.deepEqual(tl.gaps, []);
  assert.equal(tl.firstStart, at(9));
  assert.equal(tl.lastEnd, at(10));
});

test('several breaks produce several gaps', () => {
  const tl = build([entry(at(9), at(10)), entry(at(11), at(12)), entry(at(14), at(15))]);
  assert.equal(tl.gaps.length, 2);
  assert.equal(tl.gapMs, 3 * HOUR_MS);
});

// ---- overlapping rows -----------------------------------------------------

test('an overlapping entry is flagged, not hidden', () => {
  const tl = build([entry(at(9), at(11)), entry(at(10), at(12))]);
  assert.equal(tl.segments.length, 2);
  assert.equal(tl.segments[0].overlap, false);
  assert.equal(tl.segments[1].overlap, true);
  assert.equal(tl.hasOverlap, true);
  assert.deepEqual(tl.gaps, []);
});

test('an entry nested inside a longer one cannot invent a gap behind it', () => {
  // The short entry ends before the long one does, so a cursor tracking the
  // previous end rather than the high-water mark would report 10:30–13:00 idle.
  const tl = build([entry(at(9), at(14)), entry(at(10), at(10, 30)), entry(at(13), at(13, 30))]);
  assert.deepEqual(tl.gaps, []);
  assert.equal(tl.hasOverlap, true);
});

// ---- midnight -------------------------------------------------------------

test('an overnight entry is clipped at midnight and its overflow reported', () => {
  const tl = build([entry(at(23), nextDayAt(0, 30))]);
  const [seg] = tl.segments;
  assert.equal(seg.ms, 90 * MINUTE_MS); // whole entry — what the day total counts
  assert.equal(seg.overflowMs, 30 * MINUTE_MS); // the part off the end of the axis
  assert.equal(seg.clipEnd, dayEnd);
  assert.equal(tl.overflowMs, 30 * MINUTE_MS);
  assert.equal(tl.windowEnd, dayEnd);
  closeTo(seg.left + seg.width, 100, 'clipped right edge');
});

test('tracked time sums the whole of every entry, overflow included', () => {
  const tl = build([entry(at(9), at(10)), entry(at(23), nextDayAt(1))]);
  assert.equal(tl.trackedMs, 3 * HOUR_MS);
});

// ---- the running timer ----------------------------------------------------

test('a running entry grows to now', () => {
  const tl = build([entry(at(9), null)], { now: at(11, 15) });
  const [seg] = tl.segments;
  assert.equal(seg.running, true);
  assert.equal(seg.endTime, null);
  assert.equal(seg.ms, 135 * MINUTE_MS);
  assert.equal(seg.clipEnd, at(11, 15));
  assert.equal(tl.trackedMs, 135 * MINUTE_MS);
});

test('a running entry is left out when the day is not live', () => {
  // Viewing a past day: the cards exclude an open entry (the day total only sums
  // completed rows), so the ribbon must too or the two disagree.
  const tl = build([entry(at(9), at(10)), entry(at(14), null)], { live: false });
  assert.equal(tl.segments.length, 1);
  assert.equal(tl.trackedMs, HOUR_MS);
});

test('a running entry survives a clock that has slipped backwards', () => {
  const tl = build([entry(at(9), null)], { now: at(8) });
  const [seg] = tl.segments;
  assert.equal(seg.ms, 0);
  assert.equal(seg.width, 0);
});

test('a running entry past midnight is clipped like any other', () => {
  const tl = build([entry(at(23), null)], { now: nextDayAt(2) });
  const [seg] = tl.segments;
  assert.equal(seg.ms, 3 * HOUR_MS);
  assert.equal(seg.overflowMs, 2 * HOUR_MS);
  assert.equal(seg.clipEnd, dayEnd);
});

// ---- degenerate rows ------------------------------------------------------

test('a zero-length or reversed entry is dropped', () => {
  const tl = build([entry(at(9), at(9)), entry(at(11), at(10))]);
  assert.equal(tl.empty, true);
});

test('a sub-minute entry still produces a segment', () => {
  // Too narrow to see at this scale, but it exists and is clickable — the
  // renderer gives every segment a minimum pixel width.
  const tl = build([entry(at(9), at(9, 0, 40))]);
  assert.equal(tl.segments.length, 1);
  assert.equal(tl.segments[0].ms, 40 * 1000);
  assert.ok(tl.segments[0].width > 0);
});

test('a window with no room falls back to the whole day', () => {
  const tl = build([], { startHour: 19, endHour: 7 });
  assert.equal(tl.windowStart, dayStart);
  assert.equal(tl.windowEnd, dayEnd);
});

// ---- daylight saving ------------------------------------------------------
// A local day is 23 or 25 hours long around a transition. The axis is stepped
// with setHours() rather than by adding milliseconds so it cannot drift; these
// assertions hold in any timezone, with or without a transition on the date.

test('the axis stays on whole hours across a DST boundary', () => {
  // Second Sunday in March — the US spring-forward date, when 2am does not exist.
  const dstStart = new Date(2026, 2, 8, 0, 0, 0, 0).getTime();
  const dstEnd = new Date(2026, 2, 9, 0, 0, 0, 0).getTime();
  const on = (h, m = 0) => new Date(2026, 2, 8, h, m, 0, 0).getTime();

  const tl = buildDayTimeline({
    entries: [entry(on(1), on(1, 30)), entry(on(22), on(22, 30))],
    dayStart: dstStart,
    dayEnd: dstEnd,
    now: on(23),
  });

  assert.equal(tl.windowStart, on(1));
  assert.equal(tl.windowEnd, on(23));
  for (const t of tl.ticks) {
    const d = new Date(t.ms);
    assert.equal(d.getMinutes(), 0, `tick at ${d} is not on the hour`);
    assert.equal(d.getSeconds(), 0);
  }
  const times = tl.ticks.map((t) => t.ms);
  assert.deepEqual(times, [...times].sort((a, b) => a - b), 'ticks must ascend');
  assert.equal(new Set(times).size, times.length, 'ticks must not repeat');
});

test('midnight closes the day even when that day is 23 or 25 hours long', () => {
  for (const [y, m, d] of [
    [2026, 2, 8], // spring forward (US)
    [2026, 10, 1], // fall back (US)
  ]) {
    const start = new Date(y, m, d, 0, 0, 0, 0).getTime();
    const end = new Date(y, m, d + 1, 0, 0, 0, 0).getTime();
    assert.equal(hourBoundary(start, 24), end);
  }
});
