// The client report: hours and daily notes for a chosen set of projects over a
// chosen run of days (e.g. Friday to Thursday), as paste-ready text and as CSV.
// Built from the /api/report payload — the Summary's per-project, per-day grid
// for that range — so it is billed exactly as the Summary and Month views are.
//
// Hours are always billed hours — each project-day rounded to the nearest
// quarter hour, then summed — whatever the "Round to ¼ hr" toggle says, so a
// month of weekly reports adds up to that month's invoice. Like summary.js this
// module is pure: no DOM, no fetch, unit tested in report.test.js.

import { roundQuarter } from './summary.js';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const HOUR_MS = 3600000;

export const hours = (ms) => (ms / HOUR_MS).toFixed(2);

// "2026-11-02" → "Nov 2"
function shortDate(dateStr) {
  const [, m, d] = dateStr.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}`;
}

// "2026-11-02" → "Mon". Worked out from the date, since a range needn't start
// on a Monday.
function weekday(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return WEEKDAYS[(new Date(y, m - 1, d).getDay() + 6) % 7];
}

// "Nov 6 – 12, 2026", "Oct 30 – Nov 5, 2026", "Dec 29, 2026 – Jan 4, 2027",
// or just "Nov 6, 2026" for a single day.
export function rangeLabel(start, end) {
  const [sy, sm] = start.split('-').map(Number);
  const [ey, em, ed] = end.split('-').map(Number);
  if (start === end) return `${shortDate(start)}, ${sy}`;
  if (sy !== ey) return `${shortDate(start)}, ${sy} – ${shortDate(end)}, ${ey}`;
  const right = sm === em ? `${ed}, ${ey}` : `${shortDate(end)}, ${ey}`;
  return `${shortDate(start)} – ${right}`;
}

// The projects a report can be built from: those with any time or a note in
// the range. The Summary also lists idle active projects; a client report has
// nothing to say about them.
export function reportableProjects(summary) {
  return summary.projects.filter(
    (p) => p.daily.some((ms) => ms > 0) || p.notes.some(Boolean)
  );
}

// The selected projects' days, billed. A day is listed when it has billed time
// or a note; a few stray minutes that round to zero with no note are dropped,
// since they bill nothing and say nothing. Projects keep the Summary's order
// (by name); a selected project with nothing to list is left out.
export function buildReport(summary, projectIds) {
  const wanted = new Set(projectIds);
  const projects = [];
  for (const p of summary.projects) {
    if (!wanted.has(p.id)) continue;
    const days = [];
    summary.days.forEach((date, i) => {
      const billedMs = roundQuarter(p.daily[i] > 0 ? p.daily[i] : 0);
      const note = p.notes[i] || '';
      if (billedMs > 0 || note) days.push({ date, weekday: weekday(date), billedMs, note });
    });
    if (!days.length) continue;
    const totalMs = days.reduce((sum, d) => sum + d.billedMs, 0);
    projects.push({ id: p.id, name: p.name, totalMs, days });
  }
  return {
    from: summary.days[0],
    to: summary.days[summary.days.length - 1],
    projects,
    totalMs: projects.reduce((sum, p) => sum + p.totalMs, 0),
  };
}

// Paste-ready plain text, e.g.
//
//   Hours & activity: Nov 6 – 12, 2026
//
//   Alpha Client: 5.50 h
//     Fri Nov 6 · 2.50 h · development: data seeding for #123
//     Mon Nov 9 · 3.00 h · call: with Bob
//
// A grand total is added only when there is more than one project, where it
// says something the per-project totals don't.
export function reportText(report) {
  const lines = [`Hours & activity: ${rangeLabel(report.from, report.to)}`];
  if (!report.projects.length) {
    lines.push('', 'No time or notes for this client in these dates.');
    return lines.join('\n');
  }
  for (const p of report.projects) {
    lines.push('', `${p.name}: ${hours(p.totalMs)} h`);
    for (const d of p.days) {
      const head = `  ${d.weekday} ${shortDate(d.date)} · ${hours(d.billedMs)} h`;
      // A note typed over several lines would break out of the indented
      // layout, so its line breaks become spaces here (the CSV keeps them).
      const note = d.note.replace(/\s*[\r\n]+\s*/g, ' ').trim();
      lines.push(note ? `${head} · ${note}` : head);
    }
  }
  if (report.projects.length > 1) lines.push('', `Total: ${hours(report.totalMs)} h`);
  return lines.join('\n');
}

function csvField(value) {
  const s = String(value ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Same columns as the Month view's daily detail, plus a closing total row.
export function reportCsv(report) {
  const lines = ['Date,Project,Hours,Note'];
  for (const p of report.projects) {
    for (const d of p.days) {
      lines.push([d.date, csvField(p.name), hours(d.billedMs), csvField(d.note)].join(','));
    }
  }
  lines.push(['', 'Total', hours(report.totalMs), ''].join(','));
  return lines.join('\r\n');
}

// "timetracker_report_2026-11-06_to_2026-11-12.csv", with the project's name
// slipped in when the report covers just one ("..._report_alpha-client_...").
export function reportFilename(report) {
  const only =
    report.projects.length === 1
      ? report.projects[0].name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
      : '';
  const tag = only ? `_${only}` : '';
  return `timetracker_report${tag}_${report.from}_to_${report.to}.csv`;
}

// "2026-11-05" + 1 → "2026-11-06", in local calendar days.
function nextDay(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const n = new Date(y, m - 1, d + 1);
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
}

// The dates the report opens on. Reports pick up where the last one sent
// (copied or downloaded) left off and run through today, so sending every
// Thursday night gives Friday-to-Thursday with no gaps or overlaps, and a late
// or early send just stretches or shrinks the next one. Reopening on the day
// it was sent (nothing new to cover yet) shows that last report again. With no
// report sent yet, it is the week on screen in the Summary, up to today.
//
// The end is never after today: there is nothing to report yet for days that
// haven't happened, and a future end would be remembered as "sent" and make
// the next report skip real days.
//
//   lastSent   { from, to } | null
//   week       { from, to } the Summary's week
//   today      "YYYY-MM-DD"
export function defaultRange({ lastSent, week, today }) {
  let range;
  if (!lastSent) range = week;
  else {
    const from = nextDay(lastSent.to);
    range = from <= today ? { from, to: today } : lastSent;
  }
  return clampRange(range, today);
}

// Pull a range's end back to today if it runs past it, and its start with it
// if the whole range is in the future.
export function clampRange({ from, to }, today) {
  const end = to > today ? today : to;
  return { from: from > end ? end : from, to: end };
}
