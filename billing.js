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
