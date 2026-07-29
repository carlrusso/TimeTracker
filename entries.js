// Pure time-entry surgery: working out what rows to write when some or all of a
// tracked block is reassigned to another project. Like billing.js this module has
// no database or server dependencies, so the tricky part — carving a range out of
// the middle of an entry without losing or duplicating a millisecond — is unit
// tested in isolation (see entries.test.js).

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
