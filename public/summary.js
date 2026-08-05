// Pure view math for the browser: the quantities the Summary table displays and
// the calendar-day resolution the reassign panel needs. Like billing.js and
// entries.js this module has no DOM or database dependencies, so the arithmetic
// that kept drifting out of agreement with the screen is unit tested in
// isolation (see summary.test.js). app.js imports it; nothing here touches
// `document` or `localStorage`.

export const MINUTE_MS = 60 * 1000;
export const QUARTER_MS = 15 * MINUTE_MS;

// Quarter-hour (15-minute) rounding. Mirrors roundQuarterMs() in billing.js —
// that one bills, this one displays, and they must agree.
export function roundQuarter(ms) {
  return Math.round(ms / QUARTER_MS) * QUARTER_MS;
}

// ---- summary totals -------------------------------------------------------

// The amount a single cell actually *shows*, as epoch ms. This is the whole
// point of the module: the Summary table never displays raw milliseconds, so
// totals computed from raw milliseconds disagree with the cells they sit under.
//
//   rounding on   cells show decimal hours rounded to a quarter → quantize the same way
//   rounding off  cells show H:MM, so the seconds are not on screen → to the nearest minute
//
// The H:MM case rounds to NEAREST rather than flooring so the discrepancies
// cancel out instead of accumulating: flooring hides up to 59s per cell and
// always downwards, which left a week's total several minutes light. Callers
// must format this value rather than the raw one, or the cells go back to
// disagreeing with the totals (see summaryCell in app.js).
//
// Non-positive or non-numeric input collapses to 0, matching the dash the table
// renders for an empty cell.
export function displayMs(ms, rounding) {
  if (!(ms > 0)) return 0;
  return rounding ? roundQuarter(ms) : Math.round(ms / MINUTE_MS) * MINUTE_MS;
}

// Row, column and grand totals for the Summary table, computed by SUMMING THE
// DISPLAYED CELL VALUES rather than by totalling raw time and quantizing once at
// the end. Those two are not the same number — 1:37 + 4:26 shows as 1.75 + 4.50
// when rounding, but the raw sum rounds to 6.00 — and a table whose total
// contradicts the figures above it is worse than one that is a minute light.
// This is the same rule billing.js applies per day before summing a month.
//
//   projects  [{ daily: [ms, ...] }]  one entry per day, in column order
//   dayCount  number of day columns (rows shorter than this count as 0)
//   rounding  whether the "Round to ¼ hr" toggle is on
//
// Returns { rowTotals, dailyTotals, grandTotal }, all in ms and all already
// quantized, so formatting them again is a no-op.
export function summaryTotals(projects, dayCount, rounding) {
  const cell = (ms) => displayMs(ms, rounding);

  const rowTotals = projects.map((p) =>
    (p.daily || []).slice(0, dayCount).reduce((a, ms) => a + cell(ms), 0)
  );

  const dailyTotals = Array.from({ length: dayCount }, (_, i) =>
    projects.reduce((a, p) => a + cell(p.daily?.[i]), 0)
  );

  // Summing the columns and summing the rows give the same number (both are the
  // sum of every quantized cell), so either is a valid grand total.
  return { rowTotals, dailyTotals, grandTotal: dailyTotals.reduce((a, b) => a + b, 0) };
}

// ---- clock times within an entry ------------------------------------------

// Local "YYYY-MM-DD" for an epoch ms.
export function localDateStr(ms) {
  const d = new Date(ms);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

// Local "HH:MM:SS" for an epoch ms.
export function msToTimeStr(ms) {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

// Combine a "YYYY-MM-DD" day with a "HH:MM[:SS]" clock string into epoch ms
// (local time).
export function timeStrToMs(dateStr, timeStr) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const [h, mi, s = 0] = timeStr.split(':').map(Number);
  return new Date(y, mo - 1, d, h, mi, s, 0).getTime();
}

// Every calendar day an entry touches, as "YYYY-MM-DD", first to last. Stepped
// with setDate() so it stays correct across a DST change (adding 24h would skip
// or repeat a day), and bounded so a corrupt endTime cannot spin forever.
const MAX_ENTRY_DAYS = 400;
function daysSpanned(entry) {
  const last = localDateStr(entry.endTime);
  const cursor = new Date(entry.startTime);
  cursor.setHours(0, 0, 0, 0);
  const days = [];
  for (let i = 0; i < MAX_ENTRY_DAYS; i++) {
    const day = localDateStr(cursor.getTime());
    days.push(day);
    if (day >= last) break; // YYYY-MM-DD sorts chronologically
    cursor.setDate(cursor.getDate() + 1);
  }
  return days;
}

// A time input hands back a bare clock time, which is ambiguous for an entry
// that crosses midnight: "00:30" on a block running 23:30 → 00:30 belongs to the
// FOLLOWING day, not the day the entry is filed under. Try that clock time on
// every day the entry spans — a timer left running over a weekend covers several
// — and take the first that lands inside the entry. Fall back to the start day
// when none does, so an out-of-range time is still reported against a sensible
// date and gets rejected on its merits rather than silently dragged in bounds.
export function resolveEntryTime(entry, timeStr) {
  const candidates = daysSpanned(entry).map((d) => timeStrToMs(d, timeStr));
  const inside = candidates.find((ms) => ms >= entry.startTime && ms <= entry.endTime);
  return inside ?? candidates[0];
}

// The bounds a time input round-trips to differ from a timer-started entry's
// real bounds, which carry millisecond precision the input cannot represent — so
// a value straight out of msToTimeStr() lands just outside the entry and would
// be rejected. Snap anything within a second to the entry's true edge, which
// also makes the prefilled defaults read as "the whole entry".
export const SNAP_MS = 1000;

// Resolve the start/end clock strings from the entry editor into epoch ms. The
// entry is filed under `dateStr`, so the start always belongs to that day — but
// an end at or before the start means the block runs past midnight, so the end
// rolls to the next day. Stepped with a calendar day (not +24h) so it stays
// right across a DST change.
//
// `rolled` tells the caller a next-day end was inferred: turning a typo'd end
// time into a ~24-hour entry is exactly the kind of silent damage a billing app
// must not do, so the caller confirms before creating an overnight entry that
// was not one already.
//
// endStr null/empty (a running entry) yields endTime null.
export function resolveEntryEdit(dateStr, startStr, endStr) {
  const startTime = timeStrToMs(dateStr, startStr);
  if (!endStr) return { startTime, endTime: null, rolled: false };

  let endTime = timeStrToMs(dateStr, endStr);
  const rolled = endTime <= startTime;
  if (rolled) {
    const [y, mo, d] = dateStr.split('-').map(Number);
    const [h, mi, s = 0] = endStr.split(':').map(Number);
    endTime = new Date(y, mo - 1, d + 1, h, mi, s, 0).getTime();
  }
  return { startTime, endTime, rolled };
}

// Whether an entry already ran past midnight — used to decide if a rolled end
// time is preserving an existing overnight block or inventing a new one.
export function isOvernight(entry) {
  if (!entry || entry.endTime == null) return false;
  return localDateStr(entry.endTime) !== localDateStr(entry.startTime);
}

// Read a from/to pair of clock strings as an epoch-ms range inside `entry`.
// Returns null when either side is blank or the entry is still running (an open
// block has no end, so there is no range to carve out of it).
export function resolveEntryRange(entry, fromStr, toStr) {
  if (!fromStr || !toStr) return null;
  if (!entry || entry.endTime == null) return null;

  let from = resolveEntryTime(entry, fromStr);
  let to = resolveEntryTime(entry, toStr);
  if (Math.abs(from - entry.startTime) < SNAP_MS) from = entry.startTime;
  if (Math.abs(to - entry.endTime) < SNAP_MS) to = entry.endTime;
  return { from, to };
}
