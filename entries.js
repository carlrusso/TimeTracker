// Pure time-entry surgery: working out what rows to write when some or all of a
// tracked block is reassigned to another project. Like billing.js this module has
// no database or server dependencies, so the tricky part — carving a range out of
// the middle of an entry without losing or duplicating a millisecond — is unit
// tested in isolation (see entries.test.js).

import { monthOf } from './billing.js';

// Work out the database writes needed to reassign the range [from, to) of an
// entry to another project. Omit from/to to move the whole entry.
//
//   entry      { id, projectId, startTime, endTime }  endTime null = still running
//   projectId  the project the carved-out range moves to
//   from, to   epoch ms bounds of the range to move; default to the whole entry
//
// Returns a plan:
//   {
//     movedMs,               duration reassigned to the target project
//     remainingMs,           duration left on the original project
//     moveWhole,             true when the entry itself just changes project
//     updateOriginal,        { startTime, endTime } | null  — reshape the original row
//     insertRemainder,       { startTime, endTime } | null  — extra row for a middle split
//     insertMoved,           { startTime, endTime } | null  — the new row on the target
//   }
//
// Exactly one of moveWhole / insertMoved describes where the moved time ends up:
// moving the whole entry re-points the existing row, while a partial move keeps
// the original row on its project and inserts the moved slice on the target.
//
// Throws an Error (message suitable for a 400) on any invalid request.
export function planReassign(entry, { projectId, from, to } = {}) {
  if (!entry) throw new Error('Entry not found.');
  if (!Number.isFinite(projectId)) throw new Error('A target project is required.');
  if (projectId === entry.projectId) {
    throw new Error('That time is already assigned to this project.');
  }

  const running = entry.endTime == null;
  const hasFrom = from !== undefined && from !== null;
  const hasTo = to !== undefined && to !== null;
  // Half a range is a mistake, not a whole-entry move — say so rather than
  // silently reassigning more time than the caller meant to move.
  if (hasFrom !== hasTo) {
    throw new Error('Moving part of an entry needs both a start and an end time.');
  }
  const partial = hasFrom && hasTo;

  // A running entry has no end, so there is no range to carve out of it — only
  // the whole (still open) block can change project.
  if (running) {
    if (partial) {
      throw new Error('A running timer can only be moved whole. Stop it first to split it.');
    }
    return {
      movedMs: 0, // unknowable until the timer stops
      remainingMs: 0,
      moveWhole: true,
      updateOriginal: null,
      insertRemainder: null,
      insertMoved: null,
    };
  }

  const { startTime: S, endTime: E } = entry;

  if (!partial) {
    return {
      movedMs: E - S,
      remainingMs: 0,
      moveWhole: true,
      updateOriginal: null,
      insertRemainder: null,
      insertMoved: null,
    };
  }

  const F = Number(from);
  const T = Number(to);
  if (!Number.isFinite(F) || !Number.isFinite(T)) {
    throw new Error('Invalid start or end time for the time being moved.');
  }
  if (T <= F) throw new Error('The end of the moved time must be after its start.');
  if (F < S || T > E) {
    throw new Error('The time being moved must fall inside the entry.');
  }

  const atStart = F === S;
  const atEnd = T === E;

  // The whole span: no remainder, so re-point the existing row rather than
  // deleting and re-inserting it (keeps the entry's id and created_at).
  if (atStart && atEnd) {
    return {
      movedMs: E - S,
      remainingMs: 0,
      moveWhole: true,
      updateOriginal: null,
      insertRemainder: null,
      insertMoved: null,
    };
  }

  const plan = {
    movedMs: T - F,
    remainingMs: E - S - (T - F),
    moveWhole: false,
    updateOriginal: null,
    insertRemainder: null,
    insertMoved: { startTime: F, endTime: T },
  };

  if (atStart) {
    plan.updateOriginal = { startTime: T, endTime: E }; // leading slice moves
  } else if (atEnd) {
    plan.updateOriginal = { startTime: S, endTime: F }; // trailing slice moves
  } else {
    // Middle slice: the original keeps the head and gains a second row for the tail.
    plan.updateOriginal = { startTime: S, endTime: F };
    plan.insertRemainder = { startTime: T, endTime: E };
  }

  return plan;
}

// Every month a reassign writes into, as a sorted array of "YYYY-MM" strings.
// Used to refuse a reassign that would touch an approved month.
//
// This is NOT just the entry's own month, and that is the whole reason the
// function exists. An entry is billed to the month it started in, but a partial
// reassign RESHAPES the original row — and a reshaped start time can land in a
// different month than the original one did.
//
// Concretely, with an entry running Jul 31 23:00 -> Aug 1 02:00 (billed wholly
// to July), moving its leading slice away leaves updateOriginal.startTime at
// Aug 1 00:30: the original row migrates out of July and onto August's invoice.
// A middle split puts insertRemainder there too. Collapsing this back to
// monthOf(entry.startTime) reopens exactly that hole.
export function monthsTouchedByReassign(entry, plan) {
  const months = new Set([monthOf(entry.startTime)]);
  for (const write of [plan.updateOriginal, plan.insertRemainder, plan.insertMoved]) {
    if (write) months.add(monthOf(write.startTime));
  }
  return [...months].sort();
}

// ---- overlap detection ----------------------------------------------------

// Two tracked blocks conflict when they genuinely share time. Intervals are
// treated as HALF-OPEN, [start, end): a block that ends at exactly the moment
// the next begins does not overlap it. That is not a nicety — stopping one timer
// and starting another produces touching entries constantly, and splitting an
// entry (planReassign above) produces them by construction, so a closed-interval
// test would reject the app's own normal output.
export function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

// The stretch of time a write actually claims, for overlap purposes.
//
// A completed entry claims [startTime, endTime). A RUNNING one claims
// [startTime, now) — the time it has already covered, which counts every bit as
// much as a completed entry's. That is the difference between rejecting a
// back-dated timer that swallows this morning's work and letting it through.
// Time the timer has not reached yet belongs to nobody, so it is not claimed.
//
// Returns null when nothing is claimed yet: a timer started this instant, or one
// dated in the future, has covered no ground and can clash with nothing.
export function guardRange({ startTime, endTime }, now = Date.now()) {
  const end = endTime ?? now;
  return end > startTime ? { startTime, endTime: end } : null;
}

// The entry, if any, already covering the instant `at`. A timer about to start
// claims no time yet, so it has no range to guard — but if some entry already
// covers this moment, every second the new timer runs is double-counted.
//
// A running entry is bounded at `at` by default, NOT at a freshly read clock.
// Reading the clock again here would place the already-running timer's end after
// the instant being probed, so it would report itself as covering `at` and
// refuse to let the user switch projects — a race that only shows up once a
// millisecond happens to elapse between the two readings. Callers may still pass
// an explicit `now`, but the default is the one that cannot surprise them.
export function findCovering(at, existing, opts = {}) {
  return findOverlap({ startTime: at, endTime: at + 1 }, existing, { now: at, ...opts });
}

// The first entry in `existing` that overlaps [startTime, endTime), or null.
// The check is deliberately across ALL projects, not just one: time counted
// twice on two different projects is the double-billing this exists to prevent.
//
//   candidate  { startTime, endTime }   the range about to be written
//   existing   [{ id, projectId, startTime, endTime, projectName }]
//   ignoreIds  ids to skip — the row being edited, which always "overlaps" itself
//   now        bounds a still-running entry, which has occupied [start, now) so far
export function findOverlap({ startTime, endTime }, existing = [], { ignoreIds = [], now = Date.now() } = {}) {
  if (!(endTime > startTime)) return null; // zero-length range touches nothing
  const skip = new Set(ignoreIds);
  for (const e of existing) {
    if (skip.has(e.id)) continue;
    const end = e.endTime == null ? now : e.endTime;
    if (!(end > e.startTime)) continue; // a timer started in the future, or a bad row
    if (overlaps(startTime, endTime, e.startTime, end)) return e;
  }
  return null;
}
