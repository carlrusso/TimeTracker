// Pure geometry for the Track view's day ribbon: turning a day's raw time
// entries into positioned segments, the untracked gaps between them, and the
// hour ticks of the axis they sit on. Like billing.js, entries.js and summary.js
// this module has no DOM or database dependencies, so the fiddly parts — the
// window that expands to fit, midnight clipping, gaps that must not appear
// between back-to-back entries — are unit tested in isolation (see
// timeline.test.js). app.js imports it; nothing here touches `document`.
//
// Everything is in epoch ms and the browser's local timezone, matching the rest
// of the app. Positions come back as percentages (0–100) of the visible window
// so the renderer can drop them straight into `left`/`width` CSS.

export const MINUTE_MS = 60 * 1000;
export const HOUR_MS = 60 * MINUTE_MS;

// The default axis: a working day. Stable from day to day, so a segment's
// position means the same thing on Monday as it does on Friday — but it expands
// (never clips) around anything outside it. See buildDayTimeline.
export const DEFAULT_START_HOUR = 7;
export const DEFAULT_END_HOUR = 19;

// Gaps shorter than this go unlabelled: a two-minute pause between stopping one
// timer and starting the next is not a hole in the day, and labelling it just
// litters the ribbon.
export const GAP_LABEL_MIN_MS = 15 * MINUTE_MS;

// ---- hour arithmetic ------------------------------------------------------
// Stepped with setHours() rather than by adding 3_600_000 so the axis stays
// correct across a DST change, where a local day is 23 or 25 hours long.

// Epoch ms of `hour`:00 on the day containing dayStart. hour = 24 is midnight at
// the end of that day.
export function hourBoundary(dayStart, hour) {
  const d = new Date(dayStart);
  d.setHours(hour, 0, 0, 0);
  return d.getTime();
}

export function floorToHour(ms) {
  const d = new Date(ms);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

export function ceilToHour(ms) {
  const floor = floorToHour(ms);
  if (floor === ms) return ms;
  const d = new Date(floor);
  d.setHours(d.getHours() + 1, 0, 0, 0);
  return d.getTime();
}

function nextHour(ms) {
  const d = new Date(ms);
  d.setHours(d.getHours() + 1, 0, 0, 0);
  return d.getTime();
}

// A day cannot hold more ticks than this; a bound so a corrupt window can never
// spin the loop forever.
const MAX_TICKS = 48;

// ---- the model ------------------------------------------------------------

// Build everything the ribbon needs for one day.
//
//   entries    [{ id, projectId, startTime, endTime }] — endTime null = running.
//              Only entries STARTING on this day, matching the rule the day
//              total uses (see trackedForDay in server.js): time is filed under
//              the day it started on.
//   dayStart   epoch ms of local midnight opening the displayed day
//   dayEnd     epoch ms of local midnight closing it
//   now        epoch ms used to measure a running timer
//   live       whether a running entry counts. False for a past day, where the
//              cards exclude the open entry too (trackedForDay skips rows with
//              no end_time), so including it here would put time on the ribbon
//              that is missing from the total above it.
//
// Segments carry `ms` = the entry's whole duration as counted toward this day,
// including any minutes past midnight, so summing them reproduces the day total.
// `overflowMs` is the part of that which falls outside the axis, which the
// renderer marks rather than silently dropping.
export function buildDayTimeline({
  entries = [],
  dayStart,
  dayEnd,
  now = Date.now(),
  live = true,
  startHour = DEFAULT_START_HOUR,
  endHour = DEFAULT_END_HOUR,
} = {}) {
  const segments = [];

  for (const e of entries) {
    const running = e.endTime == null;
    if (running && !live) continue; // not counted on a past day — see above

    // A running entry ends "now"; a clock that has slipped backwards must not
    // produce a negative-width block.
    const end = running ? Math.max(e.startTime, now) : e.endTime;
    if (!running && end <= e.startTime) continue; // corrupt or zero-length row

    const clipStart = Math.max(e.startTime, dayStart);
    const clipEnd = Math.min(end, dayEnd);
    // A completed entry with nothing inside the day can't be drawn. A running
    // one is kept even at zero width — it is about to grow, and the renderer's
    // minimum width keeps it visible.
    if (!running && clipEnd <= clipStart) continue;

    segments.push({
      id: e.id,
      projectId: e.projectId,
      startTime: e.startTime,
      endTime: running ? null : e.endTime,
      running,
      ms: end - e.startTime,
      overflowMs: Math.max(0, end - dayEnd),
      clipStart,
      clipEnd: Math.max(clipStart, clipEnd),
      overlap: false,
      left: 0,
      width: 0,
    });
  }

  segments.sort((a, b) => a.clipStart - b.clipStart || a.clipEnd - b.clipEnd);

  const firstStart = segments.length ? segments[0].clipStart : null;
  const lastEnd = segments.reduce((max, s) => Math.max(max, s.clipEnd), -Infinity);

  // The window: the default working day, widened to the whole hour around
  // anything outside it, and never spilling past the day's own midnights.
  let windowStart = hourBoundary(dayStart, startHour);
  let windowEnd = hourBoundary(dayStart, endHour);
  if (firstStart != null && firstStart < windowStart) windowStart = floorToHour(firstStart);
  if (segments.length && lastEnd > windowEnd) windowEnd = ceilToHour(lastEnd);
  windowStart = Math.max(windowStart, dayStart);
  windowEnd = Math.min(windowEnd, dayEnd);
  // Guard against a nonsense startHour/endHour pair leaving nothing to draw on.
  if (windowEnd <= windowStart) {
    windowStart = dayStart;
    windowEnd = dayEnd;
  }

  const span = windowEnd - windowStart;
  const pct = (ms) => ((ms - windowStart) / span) * 100;
  const clampPct = (n) => Math.min(100, Math.max(0, n));

  for (const s of segments) {
    s.left = clampPct(pct(s.clipStart));
    s.width = clampPct(pct(s.clipEnd) - pct(s.clipStart));
  }

  // Gaps are INTERIOR only — the stretch before the first entry and after the
  // last are not holes in the day's work, they are outside it. Without that the
  // ribbon would report a five-hour "gap" every morning.
  //
  // The cursor walks the high-water mark rather than the previous entry's end,
  // so an entry nested inside a longer one cannot invent a gap behind it.
  // Overlaps shouldn't exist (writes are rejected as overlapping) but older rows
  // and the reassign path can produce them, and hiding one would hide the data
  // problem worth seeing.
  const gaps = [];
  let cursor = -Infinity;
  for (const s of segments) {
    if (cursor !== -Infinity) {
      if (s.clipStart > cursor) {
        const gap = { startTime: cursor, endTime: s.clipStart, ms: s.clipStart - cursor };
        gap.left = clampPct(pct(gap.startTime));
        gap.width = clampPct(pct(gap.endTime) - pct(gap.startTime));
        gaps.push(gap);
      } else if (s.clipStart < cursor) {
        s.overlap = true;
      }
    }
    cursor = Math.max(cursor, s.clipEnd);
  }

  const ticks = [];
  for (let t = ceilToHour(windowStart); t <= windowEnd && ticks.length < MAX_TICKS; t = nextHour(t)) {
    ticks.push({ ms: t, hour: new Date(t).getHours(), left: clampPct(pct(t)) });
  }

  return {
    windowStart,
    windowEnd,
    segments,
    gaps,
    ticks,
    empty: segments.length === 0,
    firstStart,
    lastEnd: segments.length ? lastEnd : null,
    // Sum of whole entry durations, so this agrees with the day total above the
    // ribbon. With overlapping rows both are counted, exactly as the cards do.
    trackedMs: segments.reduce((sum, s) => sum + s.ms, 0),
    gapMs: gaps.reduce((sum, g) => sum + g.ms, 0),
    overflowMs: segments.reduce((sum, s) => sum + s.overflowMs, 0),
    hasOverlap: segments.some((s) => s.overlap),
  };
}
