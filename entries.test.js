// Unit tests for the reassignment split math — the arithmetic that decides which
// rows get rewritten when time moves between projects. Run with `npm test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planReassign } from './entries.js';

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
