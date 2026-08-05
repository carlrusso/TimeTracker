import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MINUTE_MS,
  QUARTER_MS,
  displayMs,
  summaryTotals,
  localDateStr,
  msToTimeStr,
  timeStrToMs,
  resolveEntryTime,
  resolveEntryRange,
  resolveEntryEdit,
  isOvernight,
} from './public/summary.js';

const min = (n) => n * MINUTE_MS;
const hm = (h, m = 0) => min(h * 60 + m);

// ---- displayMs ------------------------------------------------------------

test('rounding on: a cell quantizes to the nearest quarter hour', () => {
  assert.equal(displayMs(hm(1, 37), true), hm(1, 30)); // 1:37 → 1.50
  assert.equal(displayMs(hm(4, 26), true), hm(4, 30)); // 4:26 → 4.50
  assert.equal(displayMs(hm(1, 8), true), hm(1, 15));
  assert.equal(displayMs(hm(1, 6), true), hm(1, 0));
});

test('rounding off: a cell goes to the NEAREST minute, matching H:MM', () => {
  assert.equal(displayMs(min(2) + 40_000, false), min(3)); // 2:40 → "0:03"
  assert.equal(displayMs(min(2) + 20_000, false), min(2)); // 2:20 → "0:02"
  assert.equal(displayMs(59_000, false), min(1)); // just under a minute counts as one
  assert.equal(displayMs(29_000, false), 0); // under half a minute rounds away
});

// Rounding to nearest rather than flooring is what keeps a week's total honest:
// flooring loses up to 59s per cell and never gains, so the error accumulates in
// one direction. Nearest-minute errors cancel.
test('rounding off: nearest-minute error stays bounded across many cells', () => {
  const raw = Array.from({ length: 20 }, (_, i) => min(30) + i * 3_000); // 0..57s of change
  const rawTotal = raw.reduce((a, b) => a + b, 0);
  const shownTotal = raw.reduce((a, b) => a + displayMs(b, false), 0);
  assert.ok(Math.abs(shownTotal - rawTotal) <= min(1), 'nearest-minute drift stays under a minute');
  // Flooring the same cells would have run over 9 minutes light.
  const flooredTotal = raw.reduce((a, b) => a + Math.floor(b / MINUTE_MS) * MINUTE_MS, 0);
  assert.ok(rawTotal - flooredTotal > min(9));
});

test('empty, negative and non-numeric cells collapse to zero', () => {
  for (const rounding of [true, false]) {
    assert.equal(displayMs(0, rounding), 0);
    assert.equal(displayMs(-5000, rounding), 0);
    assert.equal(displayMs(undefined, rounding), 0);
    assert.equal(displayMs(NaN, rounding), 0);
  }
});

// ---- summaryTotals --------------------------------------------------------

// The regression that prompted this module: the user's own week, where the
// rounded cells read 1.75 + 4.50 under a column total of 6.00.
test('rounding on: column total equals the sum of the rounded cells', () => {
  // The two cells display as 1:37 and 4:26 unrounded, 1.75 and 4.50 rounded.
  // (1:37:40 is past the 1:37:30 tipping point, which is why it rounds UP to
  // 1.75 while the floored "1:37" on screen looks like it should go down.)
  const a = hm(1, 37) + 40_000;
  const b = hm(4, 26);
  assert.equal(displayMs(a, true), hm(1, 45)); // 1.75
  assert.equal(displayMs(b, true), hm(4, 30)); // 4.50

  const { dailyTotals, grandTotal } = summaryTotals([{ daily: [a] }, { daily: [b] }], 1, true);
  assert.equal(dailyTotals[0], hm(6, 15)); // 6.25 = 1.75 + 4.50
  assert.equal(grandTotal, hm(6, 15));
  // The old behaviour: quantizing the raw total once at the end gave 6.00,
  // contradicting the two cells above it. That is the bug this guards.
  assert.equal(displayMs(a + b, true), hm(6, 0));
});

test('rounding off: column total equals the sum of the H:MM cells', () => {
  // Cells of 2:35:40, 1:12:40 and 2:12:40 each show one minute up: 2:36 + 1:13 +
  // 2:13 = 6:02, which is what the footer must read.
  const projects = [
    { daily: [min(155) + 40_000] },
    { daily: [min(72) + 40_000] },
    { daily: [min(132) + 40_000] },
  ];
  const { dailyTotals } = summaryTotals(projects, 1, false);
  assert.equal(dailyTotals[0], min(156 + 73 + 133));
  // And the footer stays within a minute of the true raw sum (6:02:00 here).
  const raw = min(155 + 72 + 132) + 3 * 40_000;
  assert.ok(Math.abs(dailyTotals[0] - raw) <= min(1));
});

test('row totals sum the displayed cells across the week', () => {
  const projects = [{ daily: [hm(2, 15), hm(5), hm(4, 26), hm(3), hm(6, 23), 0, 0] }];
  const { rowTotals } = summaryTotals(projects, 7, true);
  // 2.25 + 5.00 + 4.50 + 3.00 + 6.50 = 21.25, not the raw 21:04 → 21.00
  assert.equal(rowTotals[0], hm(21, 15));
});

test('rows and columns agree with the grand total', () => {
  const projects = [
    { daily: [hm(1, 37), hm(2, 3), 0] },
    { daily: [hm(4, 26), 0, hm(0, 22)] },
    { daily: [0, hm(1, 8), hm(3, 51)] },
  ];
  for (const rounding of [true, false]) {
    const { rowTotals, dailyTotals, grandTotal } = summaryTotals(projects, 3, rounding);
    assert.equal(rowTotals.reduce((a, b) => a + b, 0), grandTotal);
    assert.equal(dailyTotals.reduce((a, b) => a + b, 0), grandTotal);
  }
});

test('totals are already quantized, so re-quantizing them changes nothing', () => {
  const projects = [{ daily: [hm(1, 37), hm(4, 26)] }, { daily: [hm(0, 8), hm(2, 3)] }];
  for (const rounding of [true, false]) {
    const { rowTotals, dailyTotals, grandTotal } = summaryTotals(projects, 2, rounding);
    for (const ms of [...rowTotals, ...dailyTotals, grandTotal]) {
      assert.equal(displayMs(ms, rounding), ms);
    }
  }
});

test('a project with no time totals zero rather than NaN', () => {
  const { rowTotals, dailyTotals, grandTotal } = summaryTotals([{ daily: [] }], 3, true);
  assert.equal(rowTotals[0], 0);
  assert.deepEqual(dailyTotals, [0, 0, 0]);
  assert.equal(grandTotal, 0);
});

test('days beyond the column count are ignored', () => {
  const projects = [{ daily: [hm(1), hm(1), hm(1)] }];
  assert.equal(summaryTotals(projects, 2, true).rowTotals[0], hm(2));
});

test('a whole quarter-hour week survives rounding untouched', () => {
  const projects = [{ daily: [QUARTER_MS * 3, QUARTER_MS * 5] }];
  assert.equal(summaryTotals(projects, 2, true).grandTotal, QUARTER_MS * 8);
});

// ---- clock times ----------------------------------------------------------

test('date and time strings round-trip through epoch ms', () => {
  const ms = new Date(2026, 7, 3, 23, 30, 15).getTime();
  assert.equal(localDateStr(ms), '2026-08-03');
  assert.equal(msToTimeStr(ms), '23:30:15');
  assert.equal(timeStrToMs('2026-08-03', '23:30:15'), ms);
});

test('a time string omitting seconds is read as :00', () => {
  assert.equal(timeStrToMs('2026-08-03', '09:05'), new Date(2026, 7, 3, 9, 5, 0).getTime());
});

// The bug: an entry filed under Aug 3 that ends after midnight on Aug 4.
const overnight = {
  startTime: new Date(2026, 7, 3, 23, 30, 0).getTime(),
  endTime: new Date(2026, 7, 4, 0, 30, 0).getTime(),
};

test("an overnight entry's end time resolves to the following day", () => {
  assert.equal(resolveEntryTime(overnight, '00:30:00'), overnight.endTime);
  assert.equal(resolveEntryTime(overnight, '23:30:00'), overnight.startTime);
  // A time in the middle of the block, on either side of midnight.
  assert.equal(resolveEntryTime(overnight, '23:45:00'), new Date(2026, 7, 3, 23, 45).getTime());
  assert.equal(resolveEntryTime(overnight, '00:15:00'), new Date(2026, 7, 4, 0, 15).getTime());
});

test('the prefilled defaults of an overnight entry describe the whole entry', () => {
  const range = resolveEntryRange(
    overnight,
    msToTimeStr(overnight.startTime),
    msToTimeStr(overnight.endTime)
  );
  assert.deepEqual(range, { from: overnight.startTime, to: overnight.endTime });
});

test('a partial range inside an overnight entry stays inside it', () => {
  const range = resolveEntryRange(overnight, '23:45:00', '00:15:00');
  assert.equal(range.from, new Date(2026, 7, 3, 23, 45).getTime());
  assert.equal(range.to, new Date(2026, 7, 4, 0, 15).getTime());
  assert.ok(range.from >= overnight.startTime && range.to <= overnight.endTime);
  assert.ok(range.to > range.from);
});

test('a same-day entry resolves against its own day', () => {
  const entry = {
    startTime: new Date(2026, 7, 3, 9, 0, 0).getTime(),
    endTime: new Date(2026, 7, 3, 17, 0, 0).getTime(),
  };
  const range = resolveEntryRange(entry, '10:00:00', '11:30:00');
  assert.equal(range.from, new Date(2026, 7, 3, 10, 0).getTime());
  assert.equal(range.to, new Date(2026, 7, 3, 11, 30).getTime());
});

test('sub-second entry bounds snap to the entry, so defaults mean the whole entry', () => {
  // A timer-started entry carries ms precision a time input cannot represent.
  const entry = {
    startTime: new Date(2026, 7, 3, 9, 0, 0).getTime() + 431,
    endTime: new Date(2026, 7, 3, 17, 0, 0).getTime() + 907,
  };
  const range = resolveEntryRange(entry, msToTimeStr(entry.startTime), msToTimeStr(entry.endTime));
  assert.deepEqual(range, { from: entry.startTime, to: entry.endTime });
});

test('a blank input or a running entry yields no range', () => {
  const entry = { startTime: Date.now(), endTime: Date.now() + 60_000 };
  assert.equal(resolveEntryRange(entry, '', '10:00:00'), null);
  assert.equal(resolveEntryRange(entry, '10:00:00', ''), null);
  assert.equal(resolveEntryRange({ startTime: Date.now(), endTime: null }, '1:00', '2:00'), null);
});

test('a timer left running for days can be split on a middle day', () => {
  // Started Friday 17:00, stopped Monday 09:00 — Saturday and Sunday are neither
  // the start day nor the end day, but must still be reachable.
  const entry = {
    startTime: new Date(2026, 7, 7, 17, 0, 0).getTime(), // Fri Aug 7
    endTime: new Date(2026, 7, 10, 9, 0, 0).getTime(), // Mon Aug 10
  };
  assert.equal(resolveEntryTime(entry, '12:00:00'), new Date(2026, 7, 8, 12, 0).getTime()); // Sat
  const range = resolveEntryRange(entry, '18:00:00', '12:00:00');
  assert.equal(range.from, new Date(2026, 7, 7, 18, 0).getTime()); // Fri 18:00
  assert.equal(range.to, new Date(2026, 7, 8, 12, 0).getTime()); // Sat 12:00
  assert.ok(range.to > range.from);
});

test('spanning a DST change does not skip or repeat a day', () => {
  // US spring-forward 2026 is Mar 8; a naive +24h step would drift off the days,
  // leaving the middle day unreachable. (Only meaningful in a DST timezone; in
  // UTC this still passes, it just is not exercising the hazard.)
  const entry = {
    startTime: new Date(2026, 2, 7, 22, 0, 0).getTime(),
    endTime: new Date(2026, 2, 9, 10, 0, 0).getTime(),
  };
  assert.equal(resolveEntryTime(entry, '12:00:00'), new Date(2026, 2, 8, 12, 0).getTime());
  assert.equal(resolveEntryTime(entry, '23:00:00'), new Date(2026, 2, 7, 23, 0).getTime());
});

test('an ambiguous clock time resolves to its earliest match in the entry', () => {
  // A bare time input cannot say WHICH day it means, so on a multi-day entry a
  // time that is inside on more than one day takes the first. Documented rather
  // than incidental: the alternative (guessing a later day) would silently move
  // time the user cannot see.
  const entry = {
    startTime: new Date(2026, 2, 7, 22, 0, 0).getTime(),
    endTime: new Date(2026, 2, 9, 10, 0, 0).getTime(),
  };
  assert.equal(resolveEntryTime(entry, '09:00:00'), new Date(2026, 2, 8, 9, 0).getTime());
});

test('a time outside the entry falls back to the start day and stays out of range', () => {
  // 03:00 is in neither the Aug 3 nor the Aug 4 portion of the block; it must not
  // be silently dragged inside, so the server still rejects it on its merits.
  const resolved = resolveEntryTime(overnight, '03:00:00');
  assert.equal(resolved, new Date(2026, 7, 3, 3, 0).getTime());
  assert.ok(resolved < overnight.startTime);
});

// ---- editing an entry's times ---------------------------------------------

test('a normal edit keeps both times on the entry\'s own day', () => {
  const r = resolveEntryEdit('2026-08-03', '09:00:00', '17:00:00');
  assert.equal(r.startTime, new Date(2026, 7, 3, 9, 0).getTime());
  assert.equal(r.endTime, new Date(2026, 7, 3, 17, 0).getTime());
  assert.equal(r.rolled, false);
});

test('an end before the start rolls to the next day and is flagged', () => {
  const r = resolveEntryEdit('2026-08-03', '23:30:00', '00:30:00');
  assert.equal(r.startTime, new Date(2026, 7, 3, 23, 30).getTime());
  assert.equal(r.endTime, new Date(2026, 7, 4, 0, 30).getTime());
  assert.equal(r.rolled, true);
  assert.equal(r.endTime - r.startTime, 60 * MINUTE_MS);
});

test('an end equal to the start rolls a full day rather than saving nothing', () => {
  const r = resolveEntryEdit('2026-08-03', '09:00:00', '09:00:00');
  assert.equal(r.rolled, true);
  assert.equal(r.endTime - r.startTime, 24 * 60 * MINUTE_MS);
});

test('rolling the end over a DST boundary uses a calendar day, not 24h', () => {
  // Mar 8 2026 is US spring-forward: 23:00 Mar 7 → 01:00 Mar 8 is only 1h, not 2h.
  const r = resolveEntryEdit('2026-03-07', '23:00:00', '01:00:00');
  assert.equal(r.endTime, new Date(2026, 2, 8, 1, 0).getTime());
  assert.equal(r.rolled, true);
});

test('a running entry gets no end time and never rolls', () => {
  const r = resolveEntryEdit('2026-08-03', '09:00:00', null);
  assert.equal(r.endTime, null);
  assert.equal(r.rolled, false);
  assert.equal(resolveEntryEdit('2026-08-03', '09:00:00', '').endTime, null);
});

test('isOvernight distinguishes a rolled entry from a same-day one', () => {
  assert.equal(
    isOvernight({
      startTime: new Date(2026, 7, 3, 23, 30).getTime(),
      endTime: new Date(2026, 7, 4, 0, 30).getTime(),
    }),
    true
  );
  assert.equal(
    isOvernight({
      startTime: new Date(2026, 7, 3, 9, 0).getTime(),
      endTime: new Date(2026, 7, 3, 17, 0).getTime(),
    }),
    false
  );
  // A running entry has no end, so it is not overnight yet.
  assert.equal(isOvernight({ startTime: Date.now(), endTime: null }), false);
  assert.equal(isOvernight(null), false);
});

test('an overnight entry edited back to same-day does not roll', () => {
  const r = resolveEntryEdit('2026-08-03', '23:30:00', '23:45:00');
  assert.equal(r.rolled, false);
  assert.equal(r.endTime, new Date(2026, 7, 3, 23, 45).getTime());
});
