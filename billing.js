// Pure billing math: time-bucketing, quarter-hour rounding, and the monthly
// aggregation. This module has no database or server dependencies on purpose —
// these are the numbers that get invoiced, so they are unit-tested in isolation
// (see billing.test.js). server.js fetches rows from SQLite and hands them to
// summarizeMonth(); all the arithmetic lives here.

// ---- date helpers (all in the server's local timezone) --------------------

export function localDate(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// [startOfMonth, startOfNextMonth) in epoch ms for a YYYY-MM string.
export function monthRange(monthStr) {
  const [y, m] = monthStr.split('-').map(Number);
  const start = new Date(y, m - 1, 1, 0, 0, 0, 0).getTime();
  const end = new Date(y, m, 1, 0, 0, 0, 0).getTime();
  return [start, end];
}

// The "YYYY-MM" an instant falls in. An entry belongs to the month it STARTED
// in — the same rule summarizeMonth() buckets by — so an entry running from
// 11pm on Jul 31 to 2am on Aug 1 bills entirely to July.
export function monthOf(ms) {
  return localDate(ms).slice(0, 7);
}

// ---- month approval -------------------------------------------------------

// Whether a month can be approved (locked for invoicing). Returns null when it
// can, or the reason it cannot.
//
// Two rules, both there to keep an approved total from moving afterwards.
// Starting and stopping a timer are deliberately never blocked — blocking a
// stop would strand a timer with no way to turn it off — so instead a month is
// only approvable once no timer can still write into it: the month must be over,
// and nothing in it may still be running.
export function canApproveMonth({ month, openEntryCount = 0, now = Date.now() }) {
  if (month >= monthOf(now)) {
    return 'A month can only be approved once it is over.';
  }
  if (openEntryCount > 0) {
    return 'A timer is still running in that month. Stop it before approving.';
  }
  return null;
}

// ---- rounding -------------------------------------------------------------

// Quarter-hour (15-minute) rounding — the unit used for billing. Mirrors the
// client helper in app.js. A day under ~7.5 minutes rounds away to zero.
export const QUARTER_MS = 15 * 60 * 1000;
export function roundQuarterMs(ms) {
  return Math.round(ms / QUARTER_MS) * QUARTER_MS;
}

// ---- monthly aggregation --------------------------------------------------

// Aggregate a month's raw time entries + notes into per-project billed totals
// and a per-project-per-day detail breakdown. Time is billed as the sum of each
// day's time rounded INDEPENDENTLY to the nearest quarter hour — rounding
// per day, then summing, NOT rounding the monthly total. Each detail row carries
// the day's note so it can stand alone as the breakdown attached to an invoice.
//
//   monthStr   "YYYY-MM"
//   entries    [{ projectId, startTime, endTime }]  completed entries (ms epoch)
//   active     { projectId, startTime } | null      the running timer, if any
//   notes      [{ project_id, date, content }]       date is "YYYY-MM-DD"
//   names      Map(projectId -> name)
//   activeIds  Set(projectId) of non-archived projects (for the archived flag)
//   now        epoch ms used to measure the running timer's duration
export function summarizeMonth({
  monthStr,
  entries = [],
  active = null,
  notes = [],
  names = new Map(),
  activeIds = new Set(),
  now = Date.now(),
}) {
  const [startMs, endMs] = monthRange(monthStr);
  const firstDate = localDate(startMs);
  const lastDate = localDate(endMs - 1);

  // `${pid}|${date}` -> { pid, date, ms, note }
  const cells = new Map();
  const cellFor = (pid, date) => {
    const k = `${pid}|${date}`;
    if (!cells.has(k)) cells.set(k, { pid, date, ms: 0, note: '' });
    return cells.get(k);
  };

  for (const e of entries) {
    cellFor(e.projectId, localDate(e.startTime)).ms += e.endTime - e.startTime;
  }
  if (active && active.startTime >= startMs && active.startTime < endMs) {
    cellFor(active.projectId, localDate(active.startTime)).ms += now - active.startTime;
  }
  for (const n of notes) {
    if (n.content && n.date >= firstDate && n.date <= lastDate) {
      cellFor(n.project_id, n.date).note = n.content;
    }
  }

  const nameOf = (pid) => names.get(pid) || `#${pid}`;

  // Per-project totals: sum of each billable day. Only projects with billable
  // time in the month appear on an invoice summary.
  const totals = new Map(); // pid -> { billedMs, daysWorked }
  for (const c of cells.values()) {
    const billed = roundQuarterMs(c.ms);
    if (billed <= 0) continue; // a day under ~7.5 min rounds away — not billable
    const t = totals.get(c.pid) || { billedMs: 0, daysWorked: 0 };
    t.billedMs += billed;
    t.daysWorked += 1;
    totals.set(c.pid, t);
  }

  const projects = [...totals.entries()]
    .map(([pid, t]) => ({
      id: pid,
      name: nameOf(pid),
      archived: !activeIds.has(pid),
      daysWorked: t.daysWorked,
      billedMs: t.billedMs,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  // Daily detail: a row per project-day that has billable time or a note,
  // chronological, with same-day rows grouped by project name.
  const detail = [...cells.values()]
    .map((c) => ({
      date: c.date,
      projectId: c.pid,
      name: nameOf(c.pid),
      billedMs: roundQuarterMs(c.ms),
      note: c.note,
    }))
    .filter((d) => d.billedMs > 0 || d.note)
    .sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));

  return {
    projects,
    grandBilledMs: projects.reduce((a, p) => a + p.billedMs, 0),
    detail,
  };
}

// ---- weekly aggregation ---------------------------------------------------

// Shift a YYYY-MM-DD string by n days (local time).
export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return localDate(new Date(y, m - 1, d + n).getTime());
}

// Monday of the week containing dateStr (weeks run Mon–Sun).
export function mondayOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dow = (new Date(y, m - 1, d).getDay() + 6) % 7; // 0=Mon … 6=Sun
  return addDays(dateStr, -dow);
}

// Every YYYY-MM-DD date from `from` to `to`, inclusive; [] when from > to.
export function daysBetween(from, to) {
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  return days;
}

// The seven YYYY-MM-DD dates (Mon..Sun) of the week starting at weekStart.
export function weekDays(weekStart) {
  return Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
}

// Round-then-sum rollup shared by the weekly Summary view and its tests. Given
// each project's raw per-day ms (a 7-length array), it rounds every day
// INDEPENDENTLY to the nearest quarter hour (when `rounding`) and then sums —
// the same rule summarizeMonth uses — so the row totals, per-day column totals,
// and grand total all reconcile with the rounded day cells. With `rounding`
// false every value is a raw sum, so totals match the unrounded view.
export function rollupWeek(dailyByProject, { rounding = true } = {}) {
  const bill = (ms) => (rounding ? roundQuarterMs(ms) : ms);
  const dayCount = dailyByProject[0]?.length ?? 7;
  const colTotals = new Array(dayCount).fill(0);
  const rowTotals = dailyByProject.map((daily) =>
    daily.reduce((sum, ms, i) => {
      const billed = bill(ms);
      colTotals[i] += billed;
      return sum + billed;
    }, 0)
  );
  const grandTotal = rowTotals.reduce((a, b) => a + b, 0);
  return { rowTotals, colTotals, grandTotal };
}

// Aggregate a week's raw entries (+ the running timer) into a per-project,
// per-day grid with billed totals. Mirrors summarizeMonth's inputs. The server
// builds the API payload from this; the client re-runs rollupWeek on the raw
// `daily` grid when the rounding toggle flips (it re-renders without refetching).
//
//   weekStart  "YYYY-MM-DD" Monday of the week
//   entries    [{ projectId, startTime, endTime }]  completed entries (ms epoch)
//   active     { projectId, startTime } | null      the running timer, if any
//   notes      [{ project_id, date, content }]       date is "YYYY-MM-DD"
//   names      Map(projectId -> name)
//   activeIds  Set(projectId) of non-archived projects (for the archived flag)
//   now        epoch ms used to measure the running timer's duration
//   rounding   quarter-hour round each day before summing the totals
//
// Each project also carries `notes`, a 7-slot array of that day's note ('' when
// none). A note alone lists its project, as it does in the Month view's daily
// detail, so an archived project with a note but no time that week still shows.
export function summarizeWeek({ weekStart, ...rest }) {
  const { days, ...summary } = summarizeDays({ days: weekDays(weekStart), ...rest });
  return { weekStart, weekEnd: days[6], days, ...summary };
}

// The same per-project, per-day grid for any run of consecutive days — the
// client report's "Friday to Thursday" ranges as well as Monday-to-Sunday weeks.
// `days` is the list of YYYY-MM-DD dates to cover; entries and notes outside it
// are ignored. Returns { days, projects, dailyTotals, grandTotal }.
export function summarizeDays({
  days,
  entries = [],
  active = null,
  notes = [],
  names = new Map(),
  activeIds = new Set(),
  now = Date.now(),
  rounding = true,
}) {
  const dayCount = days.length;
  const zeros = () => new Array(dayCount).fill(0);
  const blanks = () => new Array(dayCount).fill('');
  const dayIndex = new Map(days.map((d, i) => [d, i]));

  const dailyByPid = new Map(); // pid -> ms[dayCount]
  const bump = (pid, ms, dateStr) => {
    const i = dayIndex.get(dateStr);
    if (i === undefined) return; // outside the range
    if (!dailyByPid.has(pid)) dailyByPid.set(pid, zeros());
    dailyByPid.get(pid)[i] += ms;
  };

  for (const e of entries) bump(e.projectId, e.endTime - e.startTime, localDate(e.startTime));
  if (active) bump(active.projectId, now - active.startTime, localDate(active.startTime));

  const notesByPid = new Map(); // pid -> string[dayCount]
  for (const n of notes) {
    const i = dayIndex.get(n.date);
    if (i === undefined || !n.content) continue;
    if (!notesByPid.has(n.project_id)) notesByPid.set(n.project_id, blanks());
    notesByPid.get(n.project_id)[i] = n.content;
  }

  const nameOf = (pid) => names.get(pid) || `#${pid}`;
  const includeIds = new Set([...activeIds, ...dailyByPid.keys(), ...notesByPid.keys()]);
  const projects = [...includeIds]
    .map((pid) => ({
      id: pid,
      name: nameOf(pid),
      archived: !activeIds.has(pid),
      daily: dailyByPid.get(pid) || zeros(),
      notes: notesByPid.get(pid) || blanks(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const { rowTotals, colTotals, grandTotal } = projects.length
    ? rollupWeek(
        projects.map((p) => p.daily),
        { rounding }
      )
    : { rowTotals: [], colTotals: zeros(), grandTotal: 0 };
  projects.forEach((p, i) => (p.total = rowTotals[i]));

  return { days, projects, dailyTotals: colTotals, grandTotal };
}
