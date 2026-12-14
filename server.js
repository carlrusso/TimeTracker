import express from 'express';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { db, DB_PATH } from './db.js';
import {
  localDate,
  monthRange,
  roundQuarterMs,
  summarizeMonth,
  mondayOf,
  weekDays,
  summarizeWeek,
  summarizeDays,
  daysBetween,
  monthOf,
  canApproveMonth,
} from './billing.js';
import {
  planReassign,
  findOverlap,
  guardRange,
  findCovering,
  monthsTouchedByReassign,
} from './entries.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 4321;
// Listen on loopback only by default: the app has no login, so binding every
// interface would let anyone on the same network read and edit your time.
// Set HOST=0.0.0.0 to deliberately expose it (e.g. to reach it from a phone).
const HOST = process.env.HOST || '127.0.0.1';

const app = express();
app.use(express.json());
app.use(express.static(join(__dirname, 'public')));

// The browser imports the shared billing math (rollupWeek) as an ES module.
// billing.js lives at the project root, outside the static public/ dir.
app.get('/billing.js', (req, res) => {
  res.type('application/javascript').sendFile(join(__dirname, 'billing.js'));
});

// ---- date helpers (all in the server's local timezone) -------------------
// localDate and monthRange live in billing.js so the billing math can be unit
// tested without booting the server; the rest stay here.

// [startOfDay, startOfNextDay) in epoch ms for a YYYY-MM-DD string.
function dayRange(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const start = new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
  const end = new Date(y, m - 1, d + 1, 0, 0, 0, 0).getTime();
  return [start, end];
}

function isValidDate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

// Month numbers are checked, not just counted: a bare \d{2} accepts '2026-00'
// and '2025-13', which monthRange() happily resolves to a real adjacent month.
// Approving one used to succeed and store a row under a key monthOf() can never
// produce — a lock that reported success while protecting nothing.
function isValidMonth(s) {
  return typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
}


function msToHMS(ms) {
  const t = Math.floor(ms / 1000);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// ---- overlap guard --------------------------------------------------------

// Reject a write that would make a stretch of time count twice. Returns an error
// message naming the clash, or null when the range is clear. `ignoreIds` skips
// the row being edited, which would otherwise always collide with itself.
//
// Not applied to reassign: planReassign's outputs partition the original span
// exactly, so a reassign leaves total occupied time unchanged and cannot create
// an overlap. Checking it there would only reject reassigns of entries that
// already overlapped — blocking the very edit that would clean them up.
function overlapError({ startTime, endTime }, ignoreIds = []) {
  const clash = findOverlap(
    { startTime, endTime },
    stmt.entriesTouching.all(endTime, startTime),
    { ignoreIds }
  );
  if (!clash) return null;
  const clock = (ms) =>
    new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const when = clash.endTime == null ? `${clock(clash.startTime)}, still running` :
    `${clock(clash.startTime)}–${clock(clash.endTime)}`;
  let msg = `That time overlaps an existing entry: ${clash.projectName} on ${localDate(clash.startTime)} (${when}).`;
  // Say so when the entry in the way is itself locked. A month-straddling entry
  // in an approved month can block a legitimate write in the open month next to
  // it, and the only fix — trimming that entry — is refused too. Without this
  // the user is left circling a dead end with no idea where the exit is.
  const clashMonth = monthOf(clash.startTime);
  if (stmt.getApprovedMonth.get(clashMonth)) {
    msg += ` That entry is in ${monthName(clashMonth)}, which has been approved — unlock it in the Month view to change it.`;
  }
  return msg;
}

// ---- month approval guard -------------------------------------------------

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

// "August 2026" for a YYYY-MM string, for error messages the user has to act on.
function monthName(monthStr) {
  const [y, m] = monthStr.split('-').map(Number);
  return `${MONTH_NAMES[m - 1]} ${y}`;
}

// Reject a write that would change a month already sent out for invoicing.
// Returns an error message naming the month, or null when every month is open.
//
// `months` is every month the write lands in — usually one, but an edit that
// moves an entry across a month boundary, or a reassign that reshapes a
// month-straddling entry, touches two. Both have to be open for the write to be
// safe, since either total could move.
// `verb` completes the sentence "so you can't ___." — pass a full phrase
// naming what is being refused, e.g. 'delete this entry'.
function lockError(months, verb = 'change this') {
  const locked = [...new Set(months)].sort().filter((m) => stmt.getApprovedMonth.get(m));
  if (locked.length === 0) return null;
  const which = locked.map(monthName).join(' and ');
  return `${which} ${locked.length > 1 ? 'have' : 'has'} been approved for invoicing, so ` +
    `you can't ${verb}. Unlock ${locked.length > 1 ? 'them' : 'it'} in the Month view first.`;
}

function csvField(value) {
  const s = String(value ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// ---- prepared statements --------------------------------------------------

const stmt = {
  activeEntry: db.prepare(
    `SELECT id, project_id AS projectId, start_time AS startTime
       FROM time_entries WHERE end_time IS NULL
      ORDER BY start_time DESC LIMIT 1`
  ),
  stopAllOpen: db.prepare(`UPDATE time_entries SET end_time = ? WHERE end_time IS NULL`),
  listProjects: db.prepare(
    `SELECT id, name, color FROM projects WHERE archived = 0 ORDER BY name COLLATE NOCASE`
  ),
  insertProject: db.prepare(`INSERT INTO projects (name, created_at) VALUES (?, ?)`),
  archiveProject: db.prepare(`UPDATE projects SET archived = 1 WHERE id = ?`),
  setProjectColor: db.prepare(`UPDATE projects SET color = ? WHERE id = ?`),
  renameProject: db.prepare(`UPDATE projects SET name = ? WHERE id = ?`),
  projectExists: db.prepare(`SELECT id FROM projects WHERE id = ? AND archived = 0`),
  // Completed time on a given day per project (excludes the running entry).
  trackedForDay: db.prepare(
    `SELECT project_id AS projectId, COALESCE(SUM(end_time - start_time), 0) AS ms
       FROM time_entries
      WHERE end_time IS NOT NULL AND start_time >= ? AND start_time < ?
      GROUP BY project_id`
  ),
  // Every entry STARTING on a given day, across all projects — the raw material
  // for the Track view's day ribbon. Same window as trackedForDay, so the ribbon
  // is filed by the same day-attribution rule as the total it sits under, and
  // likewise restricted to non-archived projects: an archived project's time is
  // already absent from the cards and the day total. A running entry (end_time
  // NULL) is included; the client decides whether it counts (only on today).
  entriesForDay: db.prepare(
    `SELECT e.id, e.project_id AS projectId, e.start_time AS startTime,
            e.end_time AS endTime
       FROM time_entries e JOIN projects p ON p.id = e.project_id
      WHERE p.archived = 0 AND e.start_time >= ? AND e.start_time < ?
      ORDER BY e.start_time`
  ),
  notesForDay: db.prepare(
    `SELECT project_id AS projectId, content FROM notes WHERE date = ?`
  ),
  upsertNote: db.prepare(
    `INSERT INTO notes (project_id, date, content, updated_at)
          VALUES (?, ?, ?, ?)
     ON CONFLICT(project_id, date)
     DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`
  ),
  insertEntry: db.prepare(
    `INSERT INTO time_entries (project_id, start_time, created_at) VALUES (?, ?, ?)`
  ),
  // Archived (soft-deleted) projects, with a summary of what would be lost.
  listArchived: db.prepare(
    `SELECT p.id, p.name,
            (SELECT COUNT(*) FROM time_entries e WHERE e.project_id = p.id) AS entryCount,
            (SELECT COALESCE(SUM(end_time - start_time), 0) FROM time_entries e
               WHERE e.project_id = p.id AND e.end_time IS NOT NULL) AS totalMs,
            (SELECT COUNT(*) FROM notes n WHERE n.project_id = p.id) AS noteCount
       FROM projects p
      WHERE p.archived = 1
      ORDER BY p.name COLLATE NOCASE`
  ),
  restoreProject: db.prepare(`UPDATE projects SET archived = 0 WHERE id = ?`),
  hardDeleteProject: db.prepare(`DELETE FROM projects WHERE id = ?`),
  // Individual time entries (for manual editing).
  entriesForProjectDay: db.prepare(
    `SELECT id, start_time AS startTime, end_time AS endTime
       FROM time_entries
      WHERE project_id = ? AND start_time >= ? AND start_time < ?
      ORDER BY start_time`
  ),
  getEntry: db.prepare(
    `SELECT id, project_id AS projectId, start_time AS startTime, end_time AS endTime
       FROM time_entries WHERE id = ?`
  ),
  reassignEntry: db.prepare(`UPDATE time_entries SET project_id = ? WHERE id = ?`),
  insertManualEntry: db.prepare(
    `INSERT INTO time_entries (project_id, start_time, end_time, created_at) VALUES (?, ?, ?, ?)`
  ),
  updateEntry: db.prepare(`UPDATE time_entries SET start_time = ?, end_time = ? WHERE id = ?`),
  deleteEntry: db.prepare(`DELETE FROM time_entries WHERE id = ?`),
  // Candidates that might overlap [?start, ?end) — across every project, since
  // double-counted time on two projects is the thing worth catching. A running
  // entry (end_time NULL) is always a candidate; findOverlap() bounds it at now.
  entriesTouching: db.prepare(
    `SELECT e.id, e.project_id AS projectId, e.start_time AS startTime,
            e.end_time AS endTime, p.name AS projectName
       FROM time_entries e JOIN projects p ON p.id = e.project_id
      WHERE e.start_time < ? AND (e.end_time IS NULL OR e.end_time > ?)`
  ),
  stopOpenForProject: db.prepare(
    `UPDATE time_entries SET end_time = ? WHERE end_time IS NULL AND project_id = ?`
  ),
  // For the weekly summary and CSV export.
  entriesInRange: db.prepare(
    `SELECT project_id AS projectId, start_time AS startTime, end_time AS endTime
       FROM time_entries
      WHERE end_time IS NOT NULL AND start_time >= ? AND start_time < ?`
  ),
  allProjects: db.prepare(`SELECT id, name FROM projects`),
  allCompletedEntries: db.prepare(
    `SELECT project_id, start_time, end_time FROM time_entries WHERE end_time IS NOT NULL`
  ),
  allNotes: db.prepare(`SELECT project_id, date, content FROM notes`),
  notesInRange: db.prepare(
    `SELECT project_id, date, content FROM notes WHERE date >= ? AND date <= ?`
  ),
  // ---- month approval ----
  getApprovedMonth: db.prepare(
    `SELECT month, approved_at AS approvedAt, billed_ms AS billedMs
       FROM approved_months WHERE month = ?`
  ),
  // Idempotent: approving an already-approved month is a no-op, not a primary
  // key violation (which the error handler would turn into a 500).
  approveMonth: db.prepare(
    `INSERT INTO approved_months (month, approved_at, billed_ms) VALUES (?, ?, ?)
     ON CONFLICT(month) DO NOTHING`
  ),
  unapproveMonth: db.prepare(`DELETE FROM approved_months WHERE month = ?`),
  // Counted over a range rather than read off stmt.activeEntry: that statement
  // is LIMIT 1 ordered by start_time DESC, so an orphaned open row inside the
  // month being approved would be invisible behind a newer one somewhere else.
  // stopAllOpen is deliberately plural — nothing guarantees a single open entry.
  openEntriesInRange: db.prepare(
    `SELECT COUNT(*) AS n FROM time_entries
      WHERE end_time IS NULL AND start_time >= ? AND start_time < ?`
  ),
  noteContent: db.prepare(`SELECT content FROM notes WHERE project_id = ? AND date = ?`),
  // Months in which a project still holds data — for the purge guard.
  projectEntryStarts: db.prepare(
    `SELECT start_time AS startTime FROM time_entries WHERE project_id = ?`
  ),
  projectNoteDates: db.prepare(`SELECT date FROM notes WHERE project_id = ?`),
};

// ---- API ------------------------------------------------------------------

// Full snapshot for a given day (defaults to today).
app.get('/api/state', (req, res) => {
  const date = isValidDate(req.query.date) ? req.query.date : localDate(Date.now());
  const [start, end] = dayRange(date);

  const projects = stmt.listProjects.all();

  const trackedByProject = new Map();
  for (const row of stmt.trackedForDay.all(start, end)) {
    trackedByProject.set(row.projectId, row.ms);
  }
  const notesByProject = new Map();
  for (const row of stmt.notesForDay.all(date)) {
    notesByProject.set(row.projectId, row.content);
  }

  // Whether this day sits in an approved month, so the Track view can show why
  // its controls are inert instead of just presenting dead buttons.
  const approved = stmt.getApprovedMonth.get(date.slice(0, 7));

  res.json({
    date,
    today: date === localDate(Date.now()),
    locked: approved ? { month: date.slice(0, 7), at: approved.approvedAt } : null,
    activeEntry: stmt.activeEntry.get() ?? null,
    // Individual entries for the day ribbon. Sent alongside the per-project
    // totals rather than from a route of their own so that every existing
    // refresh — start, stop, edit, delete, reassign — keeps the ribbon in step
    // with the cards without a second fetch to remember.
    entries: stmt.entriesForDay.all(start, end),
    projects: projects.map((p) => ({
      id: p.id,
      name: p.name,
      color: p.color ?? null,
      trackedMs: trackedByProject.get(p.id) ?? 0,
      note: notesByProject.get(p.id) ?? '',
    })),
  });
});

app.post('/api/projects', (req, res) => {
  const name = (req.body?.name ?? '').trim();
  if (!name) return res.status(400).json({ error: 'Project name is required.' });
  const info = stmt.insertProject.run(name, Date.now());
  res.status(201).json({ id: info.lastInsertRowid, name });
});

// Set (or clear) a project's color. Pass null/"" to remove the color.
app.put('/api/projects/:id/color', (req, res) => {
  const id = Number(req.params.id);
  if (!stmt.projectExists.get(id)) return res.status(404).json({ error: 'Project not found.' });
  const raw = req.body?.color;
  const color = raw === null || raw === undefined || raw === '' ? null : String(raw);
  if (color !== null && !/^#[0-9a-fA-F]{6}$/.test(color)) {
    return res.status(400).json({ error: 'Color must be a #rrggbb hex value.' });
  }
  stmt.setProjectColor.run(color, id);
  res.json({ ok: true });
});

// Rename a project. Existing time entries and notes stay attached (they
// reference the project by id), so all tracked history is preserved.
app.put('/api/projects/:id/name', (req, res) => {
  const id = Number(req.params.id);
  if (!stmt.projectExists.get(id)) return res.status(404).json({ error: 'Project not found.' });
  const name = (req.body?.name ?? '').trim();
  if (!name) return res.status(400).json({ error: 'Project name is required.' });
  stmt.renameProject.run(name, id);
  res.json({ ok: true, name });
});

// Soft delete: move a project to the archive (keeps all its data).
app.delete('/api/projects/:id', (req, res) => {
  const id = Number(req.params.id);
  stmt.stopOpenForProject.run(Date.now(), id); // don't leave a hidden timer running
  stmt.archiveProject.run(id);
  res.json({ ok: true });
});

// List archived (soft-deleted) projects.
app.get('/api/archived', (req, res) => {
  res.json({ projects: stmt.listArchived.all() });
});

// Restore an archived project back into the active list.
app.post('/api/projects/:id/restore', (req, res) => {
  stmt.restoreProject.run(Number(req.params.id));
  res.json({ ok: true });
});

// Hard delete: permanently remove a project and all its entries + notes.
app.delete('/api/projects/:id/purge', (req, res) => {
  const id = Number(req.params.id);
  // ON DELETE CASCADE takes every entry and note this project ever had, in every
  // month at once — the single most destructive thing the app can do. Refuse
  // while any of it belongs to a month that has already been invoiced.
  const months = [
    ...stmt.projectEntryStarts.all(id).map((e) => monthOf(e.startTime)),
    ...stmt.projectNoteDates.all(id).map((n) => n.date.slice(0, 7)),
  ];
  const locked = lockError(months, 'delete this project');
  if (locked) return res.status(409).json({ error: locked });

  stmt.hardDeleteProject.run(id);
  res.json({ ok: true });
});

// ---- time entries (manual editing) ---------------------------------------

// List a project's time entries for a given day.
app.get('/api/projects/:id/entries', (req, res) => {
  const date = isValidDate(req.query.date) ? req.query.date : localDate(Date.now());
  const [start, end] = dayRange(date);
  res.json({ entries: stmt.entriesForProjectDay.all(Number(req.params.id), start, end) });
});

// Add a manual (completed) entry.
app.post('/api/projects/:id/entries', (req, res) => {
  const projectId = Number(req.params.id);
  if (!stmt.projectExists.get(projectId)) {
    return res.status(404).json({ error: 'Project not found.' });
  }
  const startTime = Number(req.body?.startTime);
  const endTime = Number(req.body?.endTime);
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) {
    return res.status(400).json({ error: 'Start and end times are required.' });
  }
  if (endTime <= startTime) {
    return res.status(400).json({ error: 'End time must be after start time.' });
  }
  const locked = lockError([monthOf(startTime)], 'add time to it');
  if (locked) return res.status(409).json({ error: locked });

  const clash = overlapError({ startTime, endTime });
  if (clash) return res.status(409).json({ error: clash });

  const info = stmt.insertManualEntry.run(projectId, startTime, endTime, Date.now());
  res.status(201).json({ id: info.lastInsertRowid });
});

// Edit a time entry. A null/omitted endTime keeps the entry running.
app.put('/api/entries/:id', (req, res) => {
  const id = Number(req.params.id);
  const existing = stmt.getEntry.get(id);
  if (!existing) return res.status(404).json({ error: 'Entry not found.' });

  const startTime = Number(req.body?.startTime);
  if (!Number.isFinite(startTime)) {
    return res.status(400).json({ error: 'A valid start time is required.' });
  }
  const raw = req.body?.endTime;
  const endTime = raw === null || raw === undefined ? null : Number(raw);
  if (endTime !== null) {
    if (!Number.isFinite(endTime)) return res.status(400).json({ error: 'Invalid end time.' });
    if (endTime <= startTime) {
      return res.status(400).json({ error: 'End time must be after start time.' });
    }
  }
  // Both ends of the move have to be open: the month this entry is billed to
  // now, and the month it would be billed to afterwards. Naming them separately
  // matters — moving time OUT of an approved month and INTO one are different
  // mistakes, and one generic message for both reads like a bug.
  //
  // Only the start time is consulted, on either side, because an entry bills
  // wholly to the month it starts in. Stretching an entry's END forward into a
  // later month adds that time to the earlier month's total, not the later
  // one's — so a locked following month is correctly no obstacle.
  const wasIn = monthOf(existing.startTime);
  const goesTo = monthOf(startTime);
  const locked =
    wasIn === goesTo
      ? lockError([wasIn], 'change this entry')
      : lockError([wasIn], 'move this entry out of it') ??
        lockError([goesTo], 'move this entry into it');
  if (locked) return res.status(409).json({ error: locked });

  // Guard the stretch this write actually claims. A running entry is NOT exempt:
  // it has already covered [startTime, now), so back-dating a timer across the
  // morning's entries double-counts that time just as surely as a completed
  // entry would. guardRange() returns null when nothing is claimed yet.
  const guarded = guardRange({ startTime, endTime });
  if (guarded) {
    const clash = overlapError(guarded, [id]);
    if (clash) return res.status(409).json({ error: clash });
  }
  stmt.updateEntry.run(startTime, endTime, id);
  res.json({ ok: true });
});

// Delete a time entry.
app.delete('/api/entries/:id', (req, res) => {
  const id = Number(req.params.id);
  const entry = stmt.getEntry.get(id);
  // Deliberately idempotent: a row that is already gone is a success, not a 404.
  // The lookup exists only to find the month to check — a double-click, or an
  // entry a reassign removed in another tab, must not start erroring.
  if (!entry) return res.json({ ok: true });

  const locked = lockError([monthOf(entry.startTime)], 'delete this entry');
  if (locked) return res.status(409).json({ error: locked });

  stmt.deleteEntry.run(id);
  res.json({ ok: true });
});

// Reassign some or all of an entry's time to another project — for time tracked
// against the wrong project, or a meeting that wandered into another topic.
// Omit from/to to move the whole block; pass a sub-range to carve just that part
// out and leave the rest where it is. planReassign() (entries.js) works out the
// writes; they are applied in one transaction so a middle split can't half-fail.
app.post('/api/entries/:id/reassign', (req, res) => {
  const id = Number(req.params.id);
  const entry = stmt.getEntry.get(id);
  if (!entry) return res.status(404).json({ error: 'Entry not found.' });

  const projectId = Number(req.body?.projectId);
  if (!stmt.projectExists.get(projectId)) {
    return res.status(404).json({ error: 'Target project not found.' });
  }

  // Checked in two phases. The entry's own month first, before planReassign
  // runs: planReassign throws its own 400s (e.g. "already assigned to this
  // project"), which would otherwise mask the lock with a message that sends
  // the user off fixing the wrong thing.
  const locked = lockError([monthOf(entry.startTime)], 'reassign this time');
  if (locked) return res.status(409).json({ error: locked });

  let plan;
  try {
    plan = planReassign(entry, { projectId, from: req.body?.from, to: req.body?.to });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  // Then the months the plan actually writes into. A partial reassign reshapes
  // the original row, and the reshaped start can land in a different month than
  // the entry started in — see monthsTouchedByReassign in entries.js.
  const lockedByPlan = lockError(monthsTouchedByReassign(entry, plan), 'reassign this time');
  if (lockedByPlan) return res.status(409).json({ error: lockedByPlan });

  const apply = db.transaction(() => {
    if (plan.moveWhole) {
      stmt.reassignEntry.run(projectId, id);
      return;
    }
    const now = Date.now();
    stmt.updateEntry.run(plan.updateOriginal.startTime, plan.updateOriginal.endTime, id);
    stmt.insertManualEntry.run(projectId, plan.insertMoved.startTime, plan.insertMoved.endTime, now);
    if (plan.insertRemainder) {
      stmt.insertManualEntry.run(
        entry.projectId,
        plan.insertRemainder.startTime,
        plan.insertRemainder.endTime,
        now
      );
    }
  });
  apply();

  res.json({ ok: true, movedMs: plan.movedMs, remainingMs: plan.remainingMs });
});

// Start timing a project. Stops any currently-running timer first.
app.post('/api/projects/:id/start', (req, res) => {
  const projectId = Number(req.params.id);
  if (!stmt.projectExists.get(projectId)) {
    return res.status(404).json({ error: 'Project not found.' });
  }
  const now = Date.now();
  // A starting timer claims no time yet, but every second it runs from here is
  // double-counted if some entry already covers this moment. Checked before
  // stopping the current timer so a rejection changes nothing.
  //
  // `now` is threaded through rather than letting findOverlap read the clock
  // again: the timer already running is bounded by whatever instant the check
  // uses, and a second, later reading would put its end AFTER the instant being
  // tested — so it would report itself as covering now and refuse to let you
  // switch projects. Same clock reading everywhere, or the guard fights the app.
  const covering = findCovering(now, stmt.entriesTouching.all(now + 1, now), { now });
  if (covering) {
    return res.status(409).json({
      error: `A ${covering.projectName} entry already covers right now. Fix or delete it before starting a timer.`,
    });
  }
  stmt.stopAllOpen.run(now);
  stmt.insertEntry.run(projectId, now, now);
  res.json({ activeEntry: stmt.activeEntry.get() ?? null });
});

// Stop whatever timer is running.
app.post('/api/stop', (req, res) => {
  stmt.stopAllOpen.run(Date.now());
  res.json({ ok: true });
});

// Save the note for a project on a given day.
app.put('/api/projects/:id/note', (req, res) => {
  const projectId = Number(req.params.id);
  const date = req.body?.date;
  if (!isValidDate(date)) return res.status(400).json({ error: 'Valid date required.' });
  const content = String(req.body?.content ?? '');

  // A write that changes nothing is allowed through even on an approved month.
  // The unload beacon fires for every project with a pending note timer —
  // including ones where the text was typed and then undone — and a 409 there
  // is invisible to the client, so this removes the common spurious rejection
  // without letting any actual edit past.
  const stored = stmt.noteContent.get(projectId, date)?.content ?? '';
  if (content === stored) return res.json({ ok: true });

  const locked = lockError([date.slice(0, 7)], 'change this note');
  if (locked) return res.status(409).json({ error: locked });

  stmt.upsertNote.run(projectId, date, content, Date.now());
  res.json({ ok: true });
});

// ---- monthly billing summary ----------------------------------------------

// Fetch a month's rows from the database and hand them to summarizeMonth(), the
// pure aggregator in billing.js. All the billing arithmetic lives (and is tested)
// there; this wrapper just supplies the data.
function monthlyBilling(monthStr) {
  const [startMs, endMs] = monthRange(monthStr);
  return summarizeMonth({
    monthStr,
    entries: stmt.entriesInRange.all(startMs, endMs),
    active: stmt.activeEntry.get(),
    notes: stmt.allNotes.all(),
    names: new Map(stmt.allProjects.all().map((p) => [p.id, p.name])),
    activeIds: new Set(stmt.listProjects.all().map((p) => p.id)),
    now: Date.now(),
  });
}

// The approval state of a month, as the Month view needs it. `drifted` compares
// the total frozen at approval against what the same month bills now: if they
// disagree, something changed an approved month and the badge says so rather
// than letting a silently different number go out on the next invoice.
function approvalState(month, billedNow) {
  const row = stmt.getApprovedMonth.get(month);
  if (!row) return null;
  return {
    at: row.approvedAt,
    billedMs: row.billedMs,
    drifted: row.billedMs !== billedNow,
  };
}

app.get('/api/summary/month', (req, res) => {
  const month = isValidMonth(req.query.month)
    ? req.query.month
    : localDate(Date.now()).slice(0, 7);
  const billing = monthlyBilling(month);
  res.json({
    month,
    today: localDate(Date.now()),
    ...billing,
    approved: approvalState(month, billing.grandBilledMs),
    canApprove: canApproveMonth({
      month,
      openEntryCount: stmt.openEntriesInRange.get(...monthRange(month)).n,
    }),
  });
});

// ---- month approval --------------------------------------------------------

// Approve (lock) a month once it has been invoiced. Freezes the total alongside
// the flag so drift can be detected later.
app.post('/api/months/:month/approve', (req, res) => {
  const month = req.params.month;
  if (!isValidMonth(month)) return res.status(400).json({ error: 'Valid month required.' });

  const [startMs, endMs] = monthRange(month);
  const why = canApproveMonth({
    month,
    openEntryCount: stmt.openEntriesInRange.get(startMs, endMs).n,
  });
  if (why) return res.status(409).json({ error: why });

  const billedMs = monthlyBilling(month).grandBilledMs;
  stmt.approveMonth.run(month, Date.now(), billedMs);
  res.json({ ok: true, approved: approvalState(month, billedMs) });
});

// Unlock a month so it can be corrected. Idempotent: unlocking a month that was
// never approved is a success, so a double-click can't produce an error.
app.delete('/api/months/:month/approve', (req, res) => {
  const month = req.params.month;
  if (!isValidMonth(month)) return res.status(400).json({ error: 'Valid month required.' });
  stmt.unapproveMonth.run(month);
  res.json({ ok: true, approved: null });
});

// ---- weekly summary -------------------------------------------------------

// Per-project, per-day totals for the week containing ?week=YYYY-MM-DD. Returns
// raw (unrounded) day cells and raw totals; the client applies quarter-hour
// rounding at display time (round-then-sum) via the shared rollupWeek, so it can
// re-render on the rounding toggle without refetching.
app.get('/api/summary', (req, res) => {
  const base = isValidDate(req.query.week) ? req.query.week : localDate(Date.now());
  const weekStart = mondayOf(base);
  const days = weekDays(weekStart);
  const [startMs] = dayRange(days[0]);
  const [, endMs] = dayRange(days[6]);

  const summary = summarizeWeek({
    weekStart,
    entries: stmt.entriesInRange.all(startMs, endMs),
    active: stmt.activeEntry.get() ?? null,
    notes: stmt.notesInRange.all(days[0], days[6]),
    names: new Map(stmt.allProjects.all().map((p) => [p.id, p.name])),
    activeIds: new Set(stmt.listProjects.all().map((p) => p.id)),
    now: Date.now(),
    rounding: false, // raw sums; the client rounds for display
  });

  res.json({ today: localDate(Date.now()), ...summary });
});

// ---- client report ---------------------------------------------------------

// The Summary's per-project, per-day grid for any ?from=YYYY-MM-DD&to=YYYY-MM-DD
// (inclusive), so a client report can run Friday to Thursday instead of being
// tied to Monday-to-Sunday weeks. Raw ms per day; report.js bills them.
const MAX_REPORT_DAYS = 366;

app.get('/api/report', (req, res) => {
  const { from, to } = req.query;
  if (!isValidDate(from) || !isValidDate(to)) {
    return res.status(400).json({ error: 'Valid from and to dates required.' });
  }
  // Check the span arithmetically before listing days, so a typo'd year can't
  // make the server walk thousands of years one day at a time.
  const utc = (d) => Date.UTC(...d.split('-').map((v, i) => Number(v) - (i === 1 ? 1 : 0)));
  const span = Math.round((utc(to) - utc(from)) / 86400000) + 1;
  if (span < 1) return res.status(400).json({ error: 'The start date is after the end date.' });
  if (span > MAX_REPORT_DAYS) {
    return res.status(400).json({ error: `Pick a range of at most ${MAX_REPORT_DAYS} days.` });
  }
  const days = daysBetween(from, to);
  const [startMs] = dayRange(from);
  const [, endMs] = dayRange(to);

  const report = summarizeDays({
    days,
    entries: stmt.entriesInRange.all(startMs, endMs),
    active: stmt.activeEntry.get() ?? null,
    notes: stmt.notesInRange.all(from, to),
    names: new Map(stmt.allProjects.all().map((p) => [p.id, p.name])),
    activeIds: new Set(stmt.listProjects.all().map((p) => p.id)),
    now: Date.now(),
    rounding: true,
  });

  res.json({ from, to, today: localDate(Date.now()), ...report });
});

// ---- CSV export -----------------------------------------------------------

// One row per project per day (with time and/or a note). Optional ?from&?to.
app.get('/api/export.csv', (req, res) => {
  const from = isValidDate(req.query.from) ? req.query.from : null;
  const to = isValidDate(req.query.to) ? req.query.to : null;
  const inRange = (d) => (!from || d >= from) && (!to || d <= to);

  // When ?round=1, round each row's duration to the nearest quarter hour,
  // matching the "Round to ¼ hr" toggle in the UI (rounding is per project-day).
  const round = req.query.round === '1' || req.query.round === 'true';
  const reportMs = (ms) => (round ? roundQuarterMs(ms) : ms);

  const names = new Map(stmt.allProjects.all().map((p) => [p.id, p.name]));
  const rows = new Map(); // `${date}|${pid}` -> { date, pid, ms, note }
  const keyFor = (date, pid) => {
    const k = `${date}|${pid}`;
    if (!rows.has(k)) rows.set(k, { date, pid, ms: 0, note: '' });
    return rows.get(k);
  };

  for (const e of stmt.allCompletedEntries.all()) {
    const date = localDate(e.start_time);
    if (inRange(date)) keyFor(date, e.project_id).ms += e.end_time - e.start_time;
  }
  for (const n of stmt.allNotes.all()) {
    if (n.content && inRange(n.date)) keyFor(n.date, n.project_id).note = n.content;
  }

  const sorted = [...rows.values()].sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      (names.get(a.pid) || '').localeCompare(names.get(b.pid) || '')
  );

  // The H:M:S "Duration" column is dropped when rounding is on: a quarter-hour
  // value is fully conveyed by the decimal "Hours" column, and the seconds-precise
  // duration would just contradict the rounding.
  const lines = [round ? 'Date,Project,Hours,Note' : 'Date,Project,Duration,Hours,Note'];
  for (const r of sorted) {
    const ms = reportMs(r.ms);
    const fields = [
      r.date,
      csvField(names.get(r.pid) || `#${r.pid}`),
      ...(round ? [] : [msToHMS(ms)]),
      (ms / 3600000).toFixed(2),
      csvField(r.note),
    ];
    lines.push(fields.join(','));
  }

  const fname = from && to ? `timetracker_${from}_to_${to}.csv` : 'timetracker_all.csv';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
  res.send('﻿' + lines.join('\r\n')); // BOM so Excel reads UTF-8
});

// One row per project for ?month=YYYY-MM, with hours billed as the sum of each
// day's rounded-to-quarter-hour time. Built for pasting into an invoice.
app.get('/api/export-month.csv', (req, res) => {
  const month = isValidMonth(req.query.month)
    ? req.query.month
    : localDate(Date.now()).slice(0, 7);
  const { projects, grandBilledMs } = monthlyBilling(month);

  const lines = ['Month,Project,Days Worked,Hours'];
  for (const p of projects) {
    lines.push(
      [month, csvField(p.name), p.daysWorked, (p.billedMs / 3600000).toFixed(2)].join(',')
    );
  }
  lines.push(['', csvField('Total'), '', (grandBilledMs / 3600000).toFixed(2)].join(','));

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="timetracker_${month}.csv"`);
  res.send('﻿' + lines.join('\r\n')); // BOM so Excel reads UTF-8
});

// One row per project per day for ?month=YYYY-MM, including the daily note — the
// detailed activity breakdown that backs the monthly invoice. Hours are billed
// rounded per day, matching the summary.
app.get('/api/export-month-detail.csv', (req, res) => {
  const month = isValidMonth(req.query.month)
    ? req.query.month
    : localDate(Date.now()).slice(0, 7);
  const { detail } = monthlyBilling(month);

  const lines = ['Date,Project,Hours,Note'];
  for (const d of detail) {
    lines.push(
      [
        d.date,
        csvField(d.name),
        (d.billedMs / 3600000).toFixed(2),
        csvField(d.note),
      ].join(',')
    );
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="timetracker_${month}_detail.csv"`);
  res.send('﻿' + lines.join('\r\n')); // BOM so Excel reads UTF-8
});

// Both the per-project summary and the daily detail in a single file, as two
// labelled sections separated by a blank row. One download for the whole invoice.
app.get('/api/export-month-combined.csv', (req, res) => {
  const month = isValidMonth(req.query.month)
    ? req.query.month
    : localDate(Date.now()).slice(0, 7);
  const { projects, grandBilledMs, detail } = monthlyBilling(month);
  const hours = (ms) => (ms / 3600000).toFixed(2);

  const lines = [`TimeTracker monthly report,${month}`, ''];

  lines.push('Summary', 'Project,Days Worked,Hours');
  for (const p of projects) {
    lines.push([csvField(p.name), p.daysWorked, hours(p.billedMs)].join(','));
  }
  lines.push([csvField('Total'), '', hours(grandBilledMs)].join(','));

  lines.push('', 'Daily detail', 'Date,Project,Hours,Note');
  for (const d of detail) {
    lines.push([d.date, csvField(d.name), hours(d.billedMs), csvField(d.note)].join(','));
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="timetracker_${month}_report.csv"`);
  res.send('﻿' + lines.join('\r\n')); // BOM so Excel reads UTF-8
});

// Map SQLite lock contention to a clean 503 instead of an unhandled 500. Because
// every DB call here is synchronous, a SQLITE_BUSY thrown in a route handler is
// caught by Express and routed here.
app.use((err, req, res, next) => {
  if (err && (err.code === 'SQLITE_BUSY' || err.code === 'SQLITE_BUSY_SNAPSHOT')) {
    return res
      .status(503)
      .json({ error: 'Database is busy — another process may be writing. Try again.' });
  }
  console.error(err);
  res.status(500).json({ error: 'Internal server error.' });
});

function portInUse() {
  console.error(
    `\n  ✗ Port ${PORT} is already in use — another TimeTracker (or the live preview) is\n` +
      `    probably running. Stop it, or start this one elsewhere:  PORT=4322 npm start\n`
  );
  process.exit(1);
}

// Knock before binding. macOS lets this process bind 127.0.0.1:PORT even while
// another one holds the port on every interface (an older copy, or one started
// with HOST=0.0.0.0), so EADDRINUSE alone would let two servers share data.db.
const portTaken = await new Promise((resolve) => {
  const probe = net.connect({ host: '127.0.0.1', port: PORT });
  probe.once('connect', () => {
    probe.destroy();
    resolve(true);
  });
  probe.once('error', () => resolve(false));
});
if (portTaken) portInUse();

const server = app.listen(PORT, HOST, () => {
  const shown = HOST === '127.0.0.1' ? 'localhost' : HOST;
  console.log(`\n  ⏱  TimeTracker running at  http://${shown}:${PORT}`);
  console.log(`     database: ${DB_PATH}\n`);
});

// Fail loudly (and with advice) instead of dumping an unhandled EADDRINUSE stack.
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') portInUse();
  throw err;
});

// Clean shutdown: stop accepting connections, then close the database so the WAL
// is checkpointed back into the main file (prevents the WAL from growing
// unbounded across restarts, which is what unclean Ctrl-C kills were doing).
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n  ${signal} received — shutting down…`);
  server.close(() => {
    db.close();
    process.exit(0);
  });
  // Don't wait forever on a stuck connection.
  setTimeout(() => {
    db.close();
    process.exit(0);
  }, 2000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
