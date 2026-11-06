// Totals come from the shared round-then-sum rollup in billing.js — the same
// code the server and the monthly view run, so the Summary reconciles with the
// invoice. summary.js holds the view-only math with no billing meaning:
// what a cell displays, and resolving clock times inside an entry.
import { rollupWeek } from '/billing.js';
import {
  roundQuarter,
  displayMs,
  msToTimeStr,
  resolveEntryRange,
  resolveEntryEdit,
  isOvernight,
} from './summary.js';
import { buildDayTimeline, GAP_LABEL_MIN_MS } from './timeline.js';
import { NOTE_TYPES, formatNoteEntry, appendNoteEntry } from './notes.js';
import {
  reportableProjects,
  buildReport,
  reportText,
  reportCsv,
  reportFilename,
  rangeLabel,
  defaultRange,
} from './report.js';

// ---- tiny helpers ---------------------------------------------------------

const $ = (sel) => document.querySelector(sel);
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Preset palette used by the project color picker in the Manage view.
const PROJECT_COLORS = [
  '#5b9cff', '#36c275', '#f6c343', '#fb923c',
  '#ff5c5c', '#f472b6', '#c084fc', '#2dd4bf',
];

function todayStr() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

function addDays(dateStr, n) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const nd = new Date(y, mo - 1, d + n);
  const mm = String(nd.getMonth() + 1).padStart(2, '0');
  const dd = String(nd.getDate()).padStart(2, '0');
  return `${nd.getFullYear()}-${mm}-${dd}`;
}

// ---- quarter-hour rounding ------------------------------------------------
// When the "Round to ¼ hr" toggle is on, every displayed/exported duration is
// rounded independently to the nearest 15 minutes (1:08 → 1:15 = 1.25, 1:06 → 1:00).

let roundingEnabled = localStorage.getItem('roundingEnabled') === '1';

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// Hours:minutes, for compact table cells. Returns '' for zero.
function formatHM(ms) {
  if (ms <= 0) return '';
  const total = Math.floor(ms / 60000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

// Decimal hours to two places (e.g. "1.25"); '' for zero so callers can show a
// placeholder. Two places so quarter-hour steps (0.25, 0.75) display exactly.
// Used when the "Round to ¼ hr" toggle is on.
function formatHours(ms) {
  if (ms <= 0) return '';
  return (ms / 3600000).toFixed(2);
}

// Time text honoring the rounding toggle: decimal hours (rounded to a quarter)
// when the toggle is on, otherwise the raw clock format. trackTime is the big
// tracker timer (H:MM:SS when off, so it stays exact to the second).
function trackTime(ms) {
  return roundingEnabled ? formatHours(roundQuarter(ms)) || '0.00' : formatDuration(ms);
}

// A compact Summary table cell. It formats the value displayMs() says is on
// screen — NOT the raw one — so a cell and the totals below and beside it are
// always quantized identically and therefore always add up. Zero renders as ''
// so the table can show a dash.
function summaryCell(ms) {
  const shown = displayMs(ms, roundingEnabled);
  return roundingEnabled ? formatHours(shown) : formatHM(shown);
}

// Compact form for archive summaries, e.g. "2h 14m".
function formatShort(ms) {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m`;
  return `${total}s`;
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  return res.json();
}

// ---- state ----------------------------------------------------------------

let selectedDate = todayStr();
let selectedWeek = todayStr(); // any date within the week shown in the summary
let selectedMonth = todayStr().slice(0, 7); // YYYY-MM shown in the billing view
let currentView = 'tracker';
let state = { date: selectedDate, today: true, activeEntry: null, projects: [], entries: [] };
let summary = null; // last loaded summary payload (for export range)
const expandedNoteRows = new Set(); // project ids whose Summary notes are open
const pendingNoteTimers = new Map(); // projectId -> { timer, date }
const noteDrafts = new Map(); // projectId -> { date, type, issue, text } in the note composer
let modalProjectId = null; // project whose entries are open in the editor

// ---- view switching -------------------------------------------------------

function showView(name) {
  currentView = name;
  $('#trackerView').hidden = name !== 'tracker';
  $('#summaryView').hidden = name !== 'summary';
  $('#monthView').hidden = name !== 'month';
  $('#manageView').hidden = name !== 'manage';
  $('#dayControls').hidden = name !== 'tracker';
  // Rounding applies to Track & Summary; the Month view is always billed rounded.
  $('#roundControl').hidden = name === 'manage' || name === 'month';
  $('#navTracker').classList.toggle('active', name === 'tracker');
  $('#navSummary').classList.toggle('active', name === 'summary');
  $('#navMonth').classList.toggle('active', name === 'month');
  $('#navManage').classList.toggle('active', name === 'manage');

  if (name === 'tracker') load();
  else if (name === 'summary') loadSummary();
  else if (name === 'month') loadMonth();
  else loadManage();
}

// ---- daily tracking view --------------------------------------------------

async function load() {
  await flushNotes();
  state = await api('GET', `/api/state?date=${selectedDate}`);
  $('#dateInput').value = state.date;
  // When viewing a past/future day, make "Today" stand out as the way back.
  const todayBtn = $('#todayBtn');
  todayBtn.classList.toggle('away', !state.today);
  todayBtn.title = state.today ? '' : 'Jump back to today';
  updateRunningUi();
  render();
}

function liveDelta() {
  if (state.today && state.activeEntry) return Date.now() - state.activeEntry.startTime;
  return 0;
}

function projectLiveMs(p) {
  const isActive = state.activeEntry && state.activeEntry.projectId === p.id;
  return p.trackedMs + (isActive && state.today ? liveDelta() : 0);
}

// The day total has to add up to the per-project figures listed above it. With
// rounding on each card shows its own quarter-hour figure, so the total sums
// those rather than rounding the raw sum — cards of 1.75 and 4.50 must total
// 6.25, not the 6.00 the raw 6:03:40 would round to. With rounding off the cards
// show exact H:MM:SS, so the raw sum already agrees with them.
function dayTotalMs() {
  return state.projects.reduce(
    (sum, p) => sum + (roundingEnabled ? displayMs(projectLiveMs(p), true) : projectLiveMs(p)),
    0
  );
}

function tick() {
  if (currentView !== 'tracker' || !state.activeEntry) return;
  for (const p of state.projects) {
    const el = document.querySelector(`.project[data-id="${p.id}"] .project-time`);
    if (el) el.textContent = trackTime(projectLiveMs(p));
  }
  $('#dayTotal').textContent = trackTime(dayTotalMs());
  updateTimeline();
}

// Favicon: blue clock when idle, green when a timer is running.
function faviconDataUri(fill, stroke, hand) {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
    `<circle cx="16" cy="16" r="13" fill="${fill}" stroke="${stroke}" stroke-width="2"/>` +
    `<circle cx="16" cy="16" r="1.7" fill="${hand}"/>` +
    `<line x1="16" y1="16" x2="16" y2="8.5" stroke="${hand}" stroke-width="2.4" stroke-linecap="round"/>` +
    `<line x1="16" y1="16" x2="21" y2="18" stroke="${hand}" stroke-width="2.4" stroke-linecap="round"/>` +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}
const FAVICON_IDLE = faviconDataUri('#5b9cff', '#3a82ff', '#0b1f3d');
const FAVICON_RUNNING = faviconDataUri('#22c55e', '#16a34a', '#0b3d1f');

// Reflect the running timer across the whole window: green frame, green day
// total, and a green favicon (blue when idle).
function updateRunningUi() {
  const running = !!(state && state.activeEntry);
  document.body.classList.toggle('timer-running', running);
  const link = document.querySelector('link[rel="icon"]');
  if (link) link.setAttribute('href', running ? FAVICON_RUNNING : FAVICON_IDLE);
}

function render() {
  const wrap = $('#projects');
  wrap.innerHTML = '';
  $('#empty').hidden = state.projects.length > 0;
  $('#dayTotal').textContent = trackTime(dayTotalMs());

  // Say why this day's controls are inert. Greyed-out buttons with no
  // explanation read as a bug rather than as a deliberate lock.
  const banner = $('#dayLockBanner');
  banner.hidden = !state.locked;
  if (state.locked) {
    banner.textContent =
      `🔒 ${monthLabel(state.locked.month)} was approved on ${stampLabel(state.locked.at)}. ` +
      `Its time and notes are read-only — unlock it in the 📅 Month view to make changes.`;
  }

  for (const p of state.projects) {
    const isActive = state.activeEntry && state.activeEntry.projectId === p.id;
    const card = document.createElement('div');
    card.className = 'project' + (isActive ? ' running' : '');
    card.dataset.id = p.id;
    if (p.color) {
      card.dataset.color = '';
      card.style.setProperty('--project-color', p.color);
    }
    card.innerHTML = `
      <div class="project-top">
        <h2 class="project-name"></h2>
        <span class="project-time">${trackTime(projectLiveMs(p))}</span>
      </div>
      <div class="project-actions">
        ${
          state.today
            ? `<button class="toggle ${isActive ? 'running' : 'start'}">${isActive ? 'Stop' : 'Start'}</button>`
            : ''
        }
        <button class="edit-btn" title="Edit time entries">🕑 Edit</button>
        <button class="nc-toggle" type="button" title="Add a note entry" aria-label="Add a note entry" aria-expanded="false" aria-controls="compose-${p.id}">+</button>
      </div>
      <div class="note-wrap">
        <textarea placeholder="What did you accomplish on this project today?"></textarea>
        <span class="saved-tag">Saved ✓</span>
      </div>
      <div class="note-compose" id="compose-${p.id}" hidden>
        <select class="nc-type" aria-label="Note type">
          <option value="">Type…</option>
          ${NOTE_TYPES.map((t) => `<option value="${t}">${t}</option>`).join('')}
        </select>
        <span class="nc-issue-wrap"><input class="nc-issue" type="text" inputmode="numeric" pattern="[0-9]*" placeholder="issue" aria-label="GitHub issue number (optional)" autocomplete="off" /></span>
        <input class="nc-text" type="text" placeholder="Details (optional)" aria-label="Details (optional)" autocomplete="off" />
        <button class="nc-add" type="button" disabled>Add</button>
        <p class="nc-preview" hidden></p>
      </div>`;

    card.querySelector('.project-name').textContent = p.name;
    const ta = card.querySelector('textarea');
    ta.value = p.note;
    // On an approved day the note is read-only. Disabling it also stops any
    // note timer being scheduled, so the unload beacon — which cannot see a
    // rejection — never has a doomed write to send.
    if (state.locked) {
      ta.readOnly = true;
      ta.title = 'This month has been approved — unlock it in the Month view to edit.';
    }

    if (state.today) {
      card.querySelector('.toggle').addEventListener('click', () => toggle(p.id, isActive));
    }
    card.querySelector('.edit-btn').addEventListener('click', () => openEntryModal(p));

    if (!state.locked) {
      ta.addEventListener('input', () => scheduleNoteSave(p.id, ta));
      ta.addEventListener('blur', () => {
        const date = pendingNoteTimers.get(p.id)?.date ?? selectedDate;
        saveNote(p.id, ta.value, null, date).catch((err) =>
          console.error('Note save failed:', err)
        );
      });
      wireNoteComposer(card, p.id, ta);
    } else {
      card.querySelector('.note-compose').remove();
      card.querySelector('.nc-toggle').remove();
    }

    wrap.appendChild(card);
  }

  renderTimeline();
}

// ---- day timeline ---------------------------------------------------------
// A ribbon under the cards showing when each project was worked on and where the
// day has holes in it. The geometry is worked out by buildDayTimeline() in
// timeline.js; everything here is DOM.
//
// It deliberately ignores the "Round to ¼ hr" toggle. Rounding is a billing
// quantization — drawing a segment at its rounded width would put it out of step
// with the axis it sits on and with the segments beside it, so the ribbon always
// shows real clock time and says so when the toggle is on.

let timelineModel = null; // last built model, for the per-second update

// [startOfDay, startOfNextDay) in epoch ms for the day on screen.
function dayBounds() {
  const [y, m, d] = selectedDate.split('-').map(Number);
  return [new Date(y, m - 1, d, 0, 0, 0, 0).getTime(), new Date(y, m - 1, d + 1, 0, 0, 0, 0).getTime()];
}

function buildTimeline() {
  const [dayStart, dayEnd] = dayBounds();
  return buildDayTimeline({
    entries: state.entries ?? [],
    dayStart,
    dayEnd,
    now: Date.now(),
    // Only today counts an open entry, matching the cards: the day total sums
    // completed rows plus the live delta, and the live delta is today-only.
    live: state.today,
  });
}

function clockLabel(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

// Compact hour label for the axis: "9", "12p", "12a".
function hourLabel(h) {
  if (h === 0 || h === 24) return '12a';
  if (h === 12) return '12p';
  return String(h % 12 || 12);
}

// The tooltip (and screen-reader label) for one segment. Rebuilt on every tick
// for the running one, whose duration is climbing.
function segmentTitle(seg, name) {
  const when = seg.running
    ? `${clockLabel(seg.startTime)} – now`
    : `${clockLabel(seg.startTime)} – ${clockLabel(seg.endTime)}`;
  const extra =
    (seg.overflowMs > 0 ? ` · runs ${formatShort(seg.overflowMs)} into the next day` : '') +
    (seg.overlap ? ' · overlaps another entry' : '');
  return `${name} · ${when} (${formatShort(seg.ms)})${extra}`;
}

function describeSegment(el, seg, name) {
  el.title = segmentTitle(seg, name);
  el.setAttribute('aria-label', el.title);
}

function renderTimeline() {
  const host = $('#dayTimeline');
  host.hidden = state.projects.length === 0;
  if (host.hidden) return;

  const model = buildTimeline();
  timelineModel = model;

  const byId = new Map(state.projects.map((p) => [p.id, p]));
  const axis = $('#tlAxis');
  const track = $('#tlTrack');
  axis.innerHTML = '';
  track.innerHTML = '';
  $('#tlEmpty').hidden = !model.empty;

  // Every hour on a normal working day; every second hour once the window has
  // stretched wide enough that the labels would collide.
  const hours = (model.windowEnd - model.windowStart) / 3600000;
  const step = hours > 14 ? 2 : 1;

  for (const t of model.ticks) {
    if (t.hour % step !== 0) continue;
    const label = document.createElement('span');
    label.className = 'tl-tick' + (t.hour === 12 ? ' noon' : '');
    label.style.left = `${t.left}%`;
    label.textContent = hourLabel(t.hour);
    axis.appendChild(label);

    const line = document.createElement('span');
    line.className = 'tl-line';
    line.style.left = `${t.left}%`;
    track.appendChild(line);
  }

  // Gaps first, so a segment always wins the pixel where they meet.
  for (const gap of model.gaps) {
    const el = document.createElement('span');
    el.className = 'tl-gap';
    el.style.left = `${gap.left}%`;
    el.style.width = `${gap.width}%`;
    if (gap.ms >= GAP_LABEL_MIN_MS) el.textContent = formatShort(gap.ms);
    el.title = `Nothing tracked · ${clockLabel(gap.startTime)} – ${clockLabel(gap.endTime)} (${formatShort(gap.ms)})`;
    track.appendChild(el);
  }

  for (const seg of model.segments) {
    const project = byId.get(seg.projectId);
    const name = project ? project.name : 'Unknown project';

    // A <button> so the segment is focusable and reachable from the keyboard;
    // the class strips the button chrome.
    const el = document.createElement('button');
    el.type = 'button';
    el.className =
      'tl-seg' +
      (project?.color ? '' : ' uncolored') +
      (seg.running ? ' running' : '') +
      (seg.overflowMs > 0 ? ' overflow' : '') +
      (seg.overlap ? ' overlap' : '');
    el.dataset.id = seg.id;
    el.style.left = `${seg.left}%`;
    el.style.width = `${seg.width}%`;
    if (project?.color) el.style.setProperty('--seg-color', project.color);

    describeSegment(el, seg, name);

    // Own element so CSS can ellipsize it independently of the ⚠/› markers.
    const label = document.createElement('span');
    label.className = 'tl-seg-label';
    label.textContent = name;
    el.appendChild(label);

    if (project) el.addEventListener('click', () => openEntryModal(project));
    track.appendChild(el);
  }

  renderTimelineSummary(model);
}

// The one-line readout beside the heading. Built from generated text only — no
// project names — so innerHTML is safe here.
function renderTimelineSummary(model) {
  const el = $('#tlSummary');
  if (model.empty) {
    el.textContent = '';
    return;
  }

  const parts = [
    `Tracked ${formatShort(model.trackedMs)}`,
    `${clockLabel(model.firstStart)} – ${
      model.segments.some((s) => s.running) ? 'now' : clockLabel(model.lastEnd)
    }`,
  ];
  if (model.gaps.length) {
    parts.push(
      `${model.gaps.length} gap${model.gaps.length === 1 ? '' : 's'}, ${formatShort(model.gapMs)} untracked`
    );
  }
  if (model.overflowMs > 0) parts.push(`${formatShort(model.overflowMs)} past midnight`);
  // The cards above show quarter-hour figures while the ribbon shows the clock,
  // so say which is which rather than let the two look like a discrepancy.
  if (roundingEnabled) parts.push('actual times');

  el.textContent = parts.join(' · ');
  if (model.hasOverlap) {
    const warn = document.createElement('span');
    warn.className = 'tl-warn';
    warn.textContent = ' · ⚠ overlapping entries';
    el.appendChild(warn);
  }
}

// Per-second update while a timer runs. Rebuilding the whole ribbon every tick
// would throw away hover and focus, so the common case just stretches the
// running segment; a full re-render happens only when the shape changes — the
// window growing past 7pm, or a gap opening up.
function updateTimeline() {
  if ($('#dayTimeline').hidden) return;
  const next = buildTimeline();
  const prev = timelineModel;
  if (
    !prev ||
    prev.windowStart !== next.windowStart ||
    prev.windowEnd !== next.windowEnd ||
    prev.segments.length !== next.segments.length ||
    prev.gaps.length !== next.gaps.length
  ) {
    return renderTimeline();
  }

  timelineModel = next;
  const running = next.segments.find((s) => s.running);
  if (running) {
    const el = document.querySelector(`#tlTrack .tl-seg[data-id="${running.id}"]`);
    if (el) {
      el.style.width = `${running.width}%`;
      const project = state.projects.find((p) => p.id === running.projectId);
      describeSegment(el, running, project ? project.name : 'Unknown project');
    }
  }
  renderTimelineSummary(next);
}

async function toggle(projectId, isActive) {
  try {
    if (isActive) await api('POST', '/api/stop');
    else await api('POST', `/api/projects/${projectId}/start`);
  } catch (err) {
    return alert(err.message);
  }
  await load();
}

// ---- manage view ----------------------------------------------------------

async function loadManage() {
  const [active, archived] = await Promise.all([
    api('GET', '/api/state'),
    api('GET', '/api/archived'),
  ]);

  const activeWrap = $('#activeList');
  activeWrap.innerHTML = '';
  $('#activeEmpty').hidden = active.projects.length > 0;
  for (const p of active.projects) {
    const row = document.createElement('div');
    row.className = 'manage-row';
    row.innerHTML = `
      <span class="manage-name"></span>
      <div class="swatches" role="group" aria-label="Project color"></div>
      <button class="rename-btn ghost">Rename</button>
      <button class="archive-btn ghost">Archive</button>`;
    row.querySelector('.manage-name').textContent = p.name;
    renderSwatches(row.querySelector('.swatches'), p);
    row.querySelector('.rename-btn').addEventListener('click', () => renameProject(p));
    row.querySelector('.archive-btn').addEventListener('click', () => archiveProject(p));
    activeWrap.appendChild(row);
  }

  const archWrap = $('#archivedList');
  archWrap.innerHTML = '';
  $('#archivedEmpty').hidden = archived.projects.length > 0;
  for (const p of archived.projects) {
    const row = document.createElement('div');
    row.className = 'manage-row archived';
    row.innerHTML = `
      <div class="manage-info">
        <span class="manage-name"></span>
        <span class="manage-meta"></span>
      </div>
      <button class="restore-btn">Restore</button>
      <button class="purge-btn">Delete permanently</button>`;
    row.querySelector('.manage-name').textContent = p.name;
    row.querySelector('.manage-meta').textContent =
      `${formatShort(p.totalMs)} · ${p.entryCount} ${p.entryCount === 1 ? 'entry' : 'entries'} · ${p.noteCount} ${p.noteCount === 1 ? 'note' : 'notes'}`;
    row.querySelector('.restore-btn').addEventListener('click', () => restoreProject(p));
    row.querySelector('.purge-btn').addEventListener('click', () => purgeProject(p));
    archWrap.appendChild(row);
  }
}

async function addProject(name) {
  await api('POST', '/api/projects', { name });
  await loadManage();
}

// Rename keeps the same project id, so all tracked time and notes stay attached.
async function renameProject(p) {
  const name = prompt('Rename project', p.name)?.trim();
  if (!name || name === p.name) return;
  await api('PUT', `/api/projects/${p.id}/name`, { name });
  await Promise.all([loadManage(), load()]);
}

// Build the row of color swatches (plus a "no color" option) for a project.
function renderSwatches(container, project) {
  container.innerHTML = '';
  const current = project.color ?? null;

  const makeSwatch = (color) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'swatch' + (current === color ? ' selected' : '');
    if (color) {
      btn.style.background = color;
      btn.title = 'Set color';
      btn.setAttribute('aria-label', `Set color ${color}`);
    } else {
      btn.classList.add('swatch-none');
      btn.title = 'No color';
      btn.setAttribute('aria-label', 'No color');
    }
    btn.addEventListener('click', () => setProjectColor(project, color));
    return btn;
  };

  container.appendChild(makeSwatch(null)); // clear/none
  for (const color of PROJECT_COLORS) container.appendChild(makeSwatch(color));
}

async function setProjectColor(project, color) {
  project.color = color;
  await api('PUT', `/api/projects/${project.id}/color`, { color });
  await loadManage();
}

async function archiveProject(p) {
  if (!confirm(`Archive "${p.name}"? You can restore or permanently delete it from the Archived section.`)) return;
  await api('DELETE', `/api/projects/${p.id}`);
  await loadManage();
}

async function restoreProject(p) {
  await api('POST', `/api/projects/${p.id}/restore`);
  await loadManage();
}

async function purgeProject(p) {
  if (!confirm(`Permanently delete "${p.name}" and all of its time entries and notes? This cannot be undone.`)) return;
  try {
    await api('DELETE', `/api/projects/${p.id}/purge`);
  } catch (err) {
    return alert(err.message);
  }
  await loadManage();
}

// ---- weekly summary view --------------------------------------------------

function weekRangeLabel(start, end) {
  const [, sm, sd] = start.split('-').map(Number);
  const [ey, em, ed] = end.split('-').map(Number);
  const left = `${MONTHS[sm - 1]} ${sd}`;
  const right = `${MONTHS[em - 1]} ${ed}, ${ey}`;
  return `${left} – ${right}`;
}

async function loadSummary() {
  // A note typed in Track may still be in its autosave debounce; save it first
  // so the Summary neither misses it nor flags that day as note-less.
  await flushNotes();
  summary = await api('GET', `/api/summary?week=${selectedWeek}`);
  $('#weekLabel').textContent = weekRangeLabel(summary.weekStart, summary.weekEnd);
  renderSummary(summary);
}

// ---- client report --------------------------------------------------------
// Pick a date range and a client; the text and CSV are rebuilt from /api/report
// for that range (see report.js). The client and the last range sent are
// remembered, so a recurring report opens on the right client and on the days
// since the last one.

const REPORT_KEY = 'reportClient';
const REPORT_SENT_KEY = 'reportLastSent';
let reportData = null; // last /api/report payload for the dates in the panel

function readStored(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function writeStored(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function savedReportClient() {
  const id = readStored(REPORT_KEY);
  return Number.isInteger(id) ? id : null;
}

function lastSentRange() {
  const r = readStored(REPORT_SENT_KEY);
  return r && typeof r.from === 'string' && typeof r.to === 'string' ? r : null;
}

// The picked client as a one-element list (buildReport takes a list), or [].
function selectedReportIds() {
  const picked = document.querySelector('#reportProjects input:checked');
  return picked ? [Number(picked.value)] : [];
}

function currentReport() {
  return buildReport(reportData, selectedReportIds());
}

function setReportStatus(text, warn = false) {
  const status = $('#reportStatus');
  status.textContent = text;
  status.classList.toggle('warn', warn);
}

function updateReport() {
  const none = !reportData || selectedReportIds().length === 0;
  // With no client picked the box stays empty and shows its placeholder.
  $('#reportText').value = none ? '' : reportText(currentReport());
  $('#reportCopyBtn').disabled = none;
  $('#reportCsvBtn').disabled = none;
  setReportStatus('');
}

// One radio button per project with anything in the range — a report is for a
// single client. The client picked last time stays picked, and is listed even
// in dates where it has nothing, so a quiet week reads "nothing to report"
// instead of quietly switching to someone else's hours.
function renderReportProjects() {
  const saved = savedReportClient();
  const list = $('#reportProjects');
  list.innerHTML = '';
  const reportable = new Set(reportableProjects(reportData).map((p) => p.id));
  const projects = reportData.projects.filter((p) => reportable.has(p.id) || p.id === saved);
  $('#reportNoProjects').hidden = projects.length > 0;
  for (const p of projects) {
    const label = document.createElement('label');
    label.className = 'report-project';
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'reportClient';
    radio.value = String(p.id);
    radio.checked = p.id === saved;
    radio.addEventListener('change', () => {
      writeStored(REPORT_KEY, p.id);
      updateReport();
    });
    const name = document.createElement('span');
    name.textContent = p.name;
    label.append(radio, name);
    list.appendChild(label);
  }
}

function renderLastSent() {
  const last = lastSentRange();
  $('#reportLastSent').textContent = last ? `Last sent: ${rangeLabel(last.from, last.to)}` : '';
}

async function loadReport() {
  // Neither date may be after today. The pickers' max stops choosing one, but
  // a date can still be typed in, so pull it back here too.
  const today = todayStr();
  for (const input of [$('#reportFrom'), $('#reportTo')]) {
    input.max = today;
    if (input.value > today) input.value = today;
  }
  const from = $('#reportFrom').value;
  const to = $('#reportTo').value;
  reportData = null;
  if (!from || !to || from > to) {
    $('#reportTitle').textContent = 'Client report';
    $('#reportProjects').innerHTML = '';
    $('#reportNoProjects').hidden = true;
    updateReport();
    setReportStatus(from > to ? 'The start date is after the end date.' : 'Pick both dates.', true);
    return;
  }
  $('#reportTitle').textContent = `Client report: ${rangeLabel(from, to)}`;
  try {
    const data = await api('GET', `/api/report?from=${from}&to=${to}`);
    // Ignore a reply for dates that have since been changed again.
    if ($('#reportFrom').value !== from || $('#reportTo').value !== to) return;
    reportData = data;
    renderReportProjects();
    updateReport();
  } catch (err) {
    updateReport();
    setReportStatus(err.message, true);
  }
}

async function openReport() {
  // A note still in its autosave debounce belongs in the report.
  await flushNotes();
  const week = summary
    ? { from: summary.weekStart, to: summary.weekEnd }
    : { from: todayStr(), to: todayStr() };
  const range = defaultRange({ lastSent: lastSentRange(), week, today: todayStr() });
  $('#reportFrom').value = range.from;
  $('#reportTo').value = range.to;
  renderLastSent();
  $('#reportModal').hidden = false;
  await loadReport();
  $('#reportCopyBtn').focus();
}

function closeReport() {
  $('#reportModal').hidden = true;
  $('#reportBtn').focus();
}

// Copying or downloading counts as sending: the next report starts the day
// after this one ends.
function markReportSent() {
  if (!reportData) return;
  writeStored(REPORT_SENT_KEY, { from: reportData.days[0], to: reportData.days.at(-1) });
  renderLastSent();
}

async function copyReport() {
  const text = $('#reportText').value;
  let ok = true;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Clipboard API refused (e.g. not focused): fall back to a selection copy.
    const ta = $('#reportText');
    ta.select();
    ok = document.execCommand('copy');
    if (ok) ta.setSelectionRange(0, 0);
  }
  if (ok) markReportSent();
  // On failure the text is left selected, ready for ⌘C.
  setReportStatus(ok ? 'Copied ✓' : 'Couldn’t copy — the text is selected, press ⌘C', !ok);
}

function downloadReportCsv() {
  const report = currentReport();
  // BOM so Excel reads UTF-8, matching the server's CSV exports.
  const blob = new Blob(['\ufeff' + reportCsv(report)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = reportFilename(report);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  markReportSent();
  setReportStatus('Downloaded ✓');
}

function renderSummary(data) {
  const wrap = $('#summaryTable');
  if (data.projects.length === 0) {
    wrap.innerHTML = `<p class="empty">No time tracked this week.</p>`;
    return;
  }

  // Zero-total placeholder matches the active format (decimal hours vs H:MM).
  const zero = roundingEnabled ? '0.00' : '0:00';

  const head = data.days
    .map((d, i) => {
      const day = Number(d.split('-')[2]);
      const isToday = d === data.today;
      return `<th class="${isToday ? 'is-today' : ''}">${WEEKDAYS[i]}<span class="th-date">${day}</span></th>`;
    })
    .join('');

  // Totals come from the shared round-then-sum rollup (billing.js) — the same
  // math the monthly view and the server run — so every row/column total
  // reconciles with its cells. The server sends raw day cells; quantizing
  // happens here so the toggle can re-render without refetching. The server's
  // raw p.total, data.dailyTotals and data.grandTotal are deliberately unused.
  //
  // Each cell is first reduced to EXACTLY what the table prints: quarter-hours
  // when the toggle is on, whole minutes when it is off (H:MM has no room for
  // seconds). rollupWeek then just adds them up — hence `rounding: false`, which
  // would otherwise quarter-round a second time. Rounding on, this is identical
  // to rollupWeek's own round-then-sum, since displayMs(ms, true) IS
  // roundQuarterMs. Rounding off, it is what stops a column of 2:35 + 1:12 +
  // 2:12 from sitting under a total of 6:00.
  const { rowTotals, colTotals, grandTotal } = rollupWeek(
    data.projects.map((p) => p.daily.map((ms) => displayMs(ms, roundingEnabled))),
    { rounding: false }
  );

  // A project with notes this week gets a chevron that opens a row beneath it
  // listing them by day, and a noted cell shows its note as a tooltip. A dot
  // flags the opposite: a day with time on screen but no note written yet.
  const body = data.projects
    .map((p, pi) => {
      const cells = p.daily
        .map((ms, i) => {
          const isToday = data.days[i] === data.today;
          const shown = summaryCell(ms);
          const cls = [
            isToday && 'is-today',
            p.notes[i] && 'has-note',
            shown && !p.notes[i] && 'needs-note',
          ].filter(Boolean).join(' ');
          return `<td class="${cls}">${shown || '<span class="zero">–</span>'}</td>`;
        })
        .join('');
      const tag = p.archived ? ' <span class="arch-tag">archived</span>' : '';
      const hasNotes = p.notes.some(Boolean);
      const open = hasNotes && expandedNoteRows.has(p.id);
      const toggle = hasNotes
        ? `<button class="note-toggle" type="button" aria-expanded="${open}" aria-controls="notes-${p.id}" title="${open ? 'Hide' : 'Show'} notes"></button>`
        : '<span class="note-toggle-gap"></span>';
      const row = `<tr data-pid="${p.id}"><th class="row-name">${toggle}<span class="proj-name"></span>${tag}</th>${cells}<td class="row-total">${summaryCell(rowTotals[pi]) || zero}</td></tr>`;
      const notes = hasNotes
        ? `<tr class="note-row" id="notes-${p.id}" data-pid="${p.id}"${open ? '' : ' hidden'}><td colspan="${data.days.length + 2}"><ul class="week-notes"></ul></td></tr>`
        : '';
      return row + notes;
    })
    .join('');

  const footCells = colTotals
    .map((ms, i) => {
      const isToday = data.days[i] === data.today;
      return `<td class="${isToday ? 'is-today' : ''}">${summaryCell(ms) || '<span class="zero">–</span>'}</td>`;
    })
    .join('');

  wrap.innerHTML = `
    <table class="summary">
      <thead><tr><th class="row-name">Project</th>${head}<th class="row-total">Total</th></tr></thead>
      <tbody>${body}</tbody>
      <tfoot><tr><th class="row-name">Total</th>${footCells}<td class="row-total">${summaryCell(grandTotal) || zero}</td></tr></tfoot>
    </table>`;

  // Fill project names and notes as text (avoid HTML injection from user content).
  const byId = new Map(data.projects.map((p) => [p.id, p]));
  for (const tr of wrap.querySelectorAll('tbody tr[data-pid]:not(.note-row)')) {
    const p = byId.get(Number(tr.dataset.pid));
    tr.querySelector('.proj-name').textContent = p.name;
    // cells[0] is the name header, so day i sits at cells[i + 1].
    p.notes.forEach((note, i) => {
      const td = tr.cells[i + 1];
      if (note) td.title = note;
      else if (td.classList.contains('needs-note')) td.title = 'No note for this day';
    });
  }
  for (const tr of wrap.querySelectorAll('tbody tr.note-row')) {
    const p = byId.get(Number(tr.dataset.pid));
    const list = tr.querySelector('.week-notes');
    p.notes.forEach((note, i) => {
      if (!note) return;
      const li = document.createElement('li');
      const day = document.createElement('span');
      day.className = 'week-note-day';
      day.textContent = `${WEEKDAYS[i]} ${Number(data.days[i].split('-')[2])}`;
      const text = document.createElement('span');
      text.className = 'week-note-text';
      text.textContent = note;
      li.append(day, text);
      list.append(li);
    });
  }

  for (const btn of wrap.querySelectorAll('.note-toggle')) {
    btn.addEventListener('click', () => {
      const pid = Number(btn.closest('tr').dataset.pid);
      const open = btn.getAttribute('aria-expanded') !== 'true';
      btn.setAttribute('aria-expanded', String(open));
      btn.title = `${open ? 'Hide' : 'Show'} notes`;
      $(`#notes-${pid}`).hidden = !open;
      if (open) expandedNoteRows.add(pid);
      else expandedNoteRows.delete(pid);
    });
  }
}

function exportCsv(from, to) {
  const params = new URLSearchParams();
  if (from && to) {
    params.set('from', from);
    params.set('to', to);
  }
  if (roundingEnabled) params.set('round', '1');
  const qs = params.toString();
  window.location.href = `/api/export.csv${qs ? `?${qs}` : ''}`;
}

// ---- monthly billing view -------------------------------------------------

function monthLabel(month) {
  const [y, m] = month.split('-').map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}

// Shift a YYYY-MM string by n months.
function addMonths(month, n) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

async function loadMonth() {
  await flushNotes(); // the daily detail lists notes too; see loadSummary
  const data = await api('GET', `/api/summary/month?month=${selectedMonth}`);
  $('#monthLabel').textContent = monthLabel(data.month);
  renderApproval(data);
  renderMonth(data);
  renderMonthDetail(data.detail);
}

// "3 Aug 2026" — for saying when a month was signed off.
function stampLabel(ms) {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

// The approve/unlock control and its explanation. Three states: approved (offer
// the unlock), approvable (offer the lock), and not yet approvable — where the
// reason is shown rather than a dead button, since "the month isn't over" is
// something the user can only wait out.
function renderApproval(data) {
  const approveBtn = $('#approveMonthBtn');
  const unlockBtn = $('#unlockMonthBtn');
  const note = $('#approvalNote');
  const tag = $('#monthLockTag');

  const approved = data.approved;
  tag.hidden = !approved;
  approveBtn.hidden = !!approved || !!data.canApprove;
  unlockBtn.hidden = !approved;

  if (approved) {
    note.textContent = approved.drifted
      ? `⚠ Approved ${stampLabel(approved.at)} at ${formatHM(approved.billedMs)}, but this month now bills ${formatHM(data.grandBilledMs)}. Something changed after approval.`
      : `Approved ${stampLabel(approved.at)} — entries and notes in this month are read-only.`;
    note.classList.toggle('warn', !!approved.drifted);
  } else {
    note.textContent = data.canApprove ?? '';
    note.classList.remove('warn');
  }
}

async function approveMonth() {
  if (!confirm(`Approve ${monthLabel(selectedMonth)}?\n\nIts entries and notes become read-only. You can unlock it again at any time.`)) return;
  try {
    await api('POST', `/api/months/${selectedMonth}/approve`);
  } catch (err) {
    return alert(err.message);
  }
  await loadMonth();
}

async function unlockMonth() {
  if (!confirm(`Unlock ${monthLabel(selectedMonth)}?\n\nIts entries and notes become editable again — take care if it has already been invoiced.`)) return;
  try {
    await api('DELETE', `/api/months/${selectedMonth}/approve`);
  } catch (err) {
    return alert(err.message);
  }
  await loadMonth();
}

// "Mon, Jun 19" for a YYYY-MM-DD string.
function dayLabel(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const wd = WEEKDAYS[(new Date(y, m - 1, d).getDay() + 6) % 7];
  return `${wd}, ${MONTHS[m - 1]} ${d}`;
}

function renderMonth(data) {
  const wrap = $('#monthTable');
  if (data.projects.length === 0) {
    wrap.innerHTML = `<p class="empty">No time tracked this month.</p>`;
    return;
  }

  const body = data.projects
    .map((p) => {
      const tag = p.archived ? ' <span class="arch-tag">archived</span>' : '';
      return `<tr>
        <th class="row-name"><span class="proj-name"></span>${tag}</th>
        <td>${p.daysWorked}</td>
        <td>${formatHM(p.billedMs) || '0:00'}</td>
        <td class="row-total">${(p.billedMs / 3600000).toFixed(2)}</td>
      </tr>`;
    })
    .join('');

  wrap.innerHTML = `
    <table class="summary month">
      <thead><tr>
        <th class="row-name">Project</th><th>Days</th><th>Time</th>
        <th class="row-total">Hours</th>
      </tr></thead>
      <tbody>${body}</tbody>
      <tfoot><tr>
        <th class="row-name">Total</th><td></td>
        <td>${formatHM(data.grandBilledMs) || '0:00'}</td>
        <td class="row-total">${(data.grandBilledMs / 3600000).toFixed(2)}</td>
      </tr></tfoot>
    </table>`;

  // Fill project names safely (avoid HTML injection from names). Selected by
  // class: a bare span would also match the "archived" tag and shift the names.
  wrap.querySelectorAll('tbody .proj-name').forEach((el, i) => {
    el.textContent = data.projects[i].name;
  });
}

// The day-by-day activity log (project, billed time, note) for the month.
function renderMonthDetail(detail) {
  const wrap = $('#monthDetail');
  if (!detail || detail.length === 0) {
    wrap.innerHTML = `<p class="empty">No daily activity this month.</p>`;
    return;
  }

  let lastDate = null;
  const body = detail
    .map((d) => {
      const newDay = d.date !== lastDate;
      lastDate = d.date;
      // Show the date only on the first row of each day, for a timesheet feel.
      const dateCell = newDay ? `<th class="detail-date" data-date="${d.date}"></th>` : '<th></th>';
      return `<tr class="${newDay ? 'day-start' : ''}">
        ${dateCell}
        <td class="detail-proj"><span></span></td>
        <td>${formatHM(d.billedMs) || '–'}</td>
        <td class="row-total">${(d.billedMs / 3600000).toFixed(2)}</td>
        <td class="detail-note"></td>
      </tr>`;
    })
    .join('');

  wrap.innerHTML = `
    <table class="summary detail">
      <thead><tr>
        <th class="detail-date">Date</th><th class="detail-proj">Project</th>
        <th>Time</th><th class="row-total">Hours</th><th class="detail-note">Note</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table>`;

  // Fill date/name/note as text to avoid HTML injection from user content.
  wrap.querySelectorAll('tbody tr').forEach((tr, i) => {
    const dateTh = tr.querySelector('.detail-date');
    if (dateTh) dateTh.textContent = dayLabel(detail[i].date);
    tr.querySelector('.detail-proj span').textContent = detail[i].name;
    tr.querySelector('.detail-note').textContent = detail[i].note || '';
  });
}

// ---- time-entry editor (modal) -------------------------------------------

async function openEntryModal(project) {
  modalProjectId = project.id;
  $('#entryModalTitle').textContent = `${project.name} — ${selectedDate}`;
  $('#newStart').value = '';
  $('#newEnd').value = '';
  // Cancel any pending auto-hide from a previous modal session. It would
  // otherwise fire mid-session and wipe whatever is on the status line —
  // including renderEntries()'s explanation of why an approved month's
  // controls are disabled, leaving them greyed out for no stated reason.
  clearTimeout(showEntryStatus.timer);
  $('#entryStatus').hidden = true;
  $('#entryModal').hidden = false;
  await renderEntries();
}

function closeEntryModal() {
  $('#entryModal').hidden = true;
  modalProjectId = null;
}

async function renderEntries() {
  const { entries } = await api(
    'GET',
    `/api/projects/${modalProjectId}/entries?date=${selectedDate}`
  );
  const list = $('#entryList');
  list.innerHTML = '';
  $('#entryEmpty').hidden = entries.length > 0;

  // Every edit control in this modal writes into the day being viewed, so an
  // approved month disables the lot. The server refuses these regardless; this
  // is the affordance, and the status line says why.
  const locked = !!state.locked;
  $('#newStart').disabled = locked;
  $('#newEnd').disabled = locked;
  syncAddButton();
  const status = $('#entryStatus');
  status.classList.toggle('warn', locked);
  if (locked) {
    status.textContent =
      `🔒 ${monthLabel(state.locked.month)} has been approved — unlock it in the Month view to edit.`;
    status.hidden = false;
  }

  for (const e of entries) {
    const running = e.endTime == null;
    const row = document.createElement('div');
    row.className = 'entry-row' + (running ? ' running' : '');
    row.dataset.id = e.id;
    row.innerHTML = `
      <input type="time" step="1" class="entry-start" value="${msToTimeStr(e.startTime)}" />
      <span class="arrow">→</span>
      ${
        running
          ? `<span class="entry-running">running</span>`
          : `<input type="time" step="1" class="entry-end" value="${msToTimeStr(e.endTime)}" />`
      }
      <span class="entry-dur">${formatDuration((running ? Date.now() : e.endTime) - e.startTime)}</span>
      <button class="entry-save">Save</button>
      <button class="entry-reassign-btn" title="Move this time to another project">↗</button>
      <button class="entry-del" title="Delete entry">🗑</button>`;

    if (locked) {
      for (const el of row.querySelectorAll('button, input')) el.disabled = true;
    } else {
      // Save is muted until a time actually differs from what is stored, so an
      // untouched row doesn't invite a pointless (or accidental) write.
      const saveBtn = row.querySelector('.entry-save');
      const inputs = [...row.querySelectorAll('input[type="time"]')];
      const original = inputs.map((el) => el.value);
      const syncSave = () => {
        saveBtn.disabled = inputs.every((el, i) => el.value === original[i]);
      };
      syncSave();
      for (const el of inputs) el.addEventListener('input', syncSave);
      saveBtn.addEventListener('click', () => saveEntry(e, row, running));
      row.querySelector('.entry-del').addEventListener('click', () => deleteEntry(e.id));
    }

    // The reassign panel lives in a wrapper under the row so it can span the
    // full modal width instead of squeezing into the row's grid.
    const wrap = document.createElement('div');
    wrap.className = 'entry-item';
    wrap.appendChild(row);
    row
      .querySelector('.entry-reassign-btn')
      .addEventListener('click', () => toggleReassign(wrap, e, running));
    list.appendChild(wrap);
  }
}

// Add only lights up once there is a complete block to add. The approved-month
// lock wins regardless of what is typed.
function syncAddButton() {
  $('#addEntryBtn').disabled =
    !!state.locked || !($('#newStart').value && $('#newEnd').value);
}

// ---- reassigning time to another project ---------------------------------

// Read the panel's from/to inputs as an epoch-ms range. The bare clock times the
// inputs hold are resolved against the entry's own days, not against
// selectedDate — an entry that runs 23:30 → 00:30 is filed under the day it
// started, so anchoring its end to that day would put the end before the start
// and make the entry impossible to reassign. See resolveEntryRange in summary.js.
function readReassignRange(entry, fromInput, toInput) {
  return resolveEntryRange(entry, fromInput.value, toInput.value);
}

// Show (or hide) the reassign panel under an entry row.
function toggleReassign(wrap, entry, running) {
  const existing = wrap.querySelector('.entry-reassign');
  if (existing) return existing.remove();

  const panel = $('#reassignTemplate').content.firstElementChild.cloneNode(true);
  const select = panel.querySelector('.reassign-project');
  const fromInput = panel.querySelector('.reassign-from');
  const toInput = panel.querySelector('.reassign-to');
  const hint = panel.querySelector('.reassign-hint');

  // Only active projects, and never the one the time is already on. Options are
  // built as elements (not markup) so a project name can't inject HTML.
  select.appendChild(new Option('Choose a project…', ''));
  for (const p of state.projects) {
    if (p.id !== modalProjectId) select.appendChild(new Option(p.name, String(p.id)));
  }

  // A running timer has no end time, so there is nothing to split — the whole
  // open block moves, and it keeps running on the other project.
  if (running) {
    panel.querySelector('.reassign-range').remove();
  } else {
    fromInput.value = msToTimeStr(entry.startTime);
    toInput.value = msToTimeStr(entry.endTime);
  }

  // Live description of what the Move button will do, so a partial move is
  // visible before it is committed.
  const goBtn = panel.querySelector('.reassign-go');
  const updateHint = () => {
    const chosen = select.selectedOptions[0]?.value ? select.selectedOptions[0].textContent : null;
    const name = chosen ?? 'another project';
    // Move has nowhere to go until a project is picked, so it stays muted.
    goBtn.disabled = !chosen;
    if (running) {
      hint.textContent = chosen
        ? `Moves this running timer to ${name}; it keeps running.`
        : 'Moves this running timer to another project; it keeps running.';
      return;
    }
    const range = readReassignRange(entry, fromInput, toInput);
    if (
      !range ||
      range.to <= range.from ||
      range.from < entry.startTime ||
      range.to > entry.endTime
    ) {
      hint.textContent = 'Pick a range inside this entry.';
      return;
    }
    const moved = range.to - range.from;
    const staying = entry.endTime - entry.startTime - moved;
    hint.textContent = staying
      ? `Moves ${formatShort(moved)} to ${name} · ${formatShort(staying)} stays here.`
      : `Moves the whole entry (${formatShort(moved)}) to ${name}.`;
  };
  updateHint();

  for (const el of [select, fromInput, toInput]) {
    el?.addEventListener('input', updateHint);
  }
  panel.querySelector('.reassign-cancel').addEventListener('click', () => panel.remove());
  goBtn.addEventListener('click', () => reassignEntry(entry, running, select, fromInput, toInput));

  wrap.appendChild(panel);
  select.focus();
}

async function reassignEntry(entry, running, select, fromInput, toInput) {
  const projectId = Number(select.value);
  if (!projectId) return alert('Choose the project to move this time to.');

  const body = { projectId };
  if (!running) {
    const range = readReassignRange(entry, fromInput, toInput);
    if (!range) return alert('Enter both a start and end time.');
    // Send a range only when it is narrower than the entry; a full-span range
    // is a whole move, which the server handles without splitting the row.
    if (range.from !== entry.startTime || range.to !== entry.endTime) {
      body.from = range.from;
      body.to = range.to;
    }
  }

  let result;
  try {
    result = await api('POST', `/api/entries/${entry.id}/reassign`, body);
  } catch (err) {
    return alert(err.message);
  }

  const name = select.selectedOptions[0].textContent;
  // The moved time leaves this list, so say what happened — otherwise a whole
  // move just looks like the entry vanished.
  showEntryStatus(
    running
      ? `Moved the running timer to ${name}.`
      : `Moved ${formatShort(result.movedMs)} to ${name}.` +
          (result.remainingMs ? ` ${formatShort(result.remainingMs)} stayed here.` : '')
  );
  await renderEntries();
  await load();
}

function showEntryStatus(text) {
  const el = $('#entryStatus');
  el.textContent = text;
  el.classList.remove('warn'); // this line reports a save, not a lock
  el.hidden = false;
  clearTimeout(showEntryStatus.timer);
  showEntryStatus.timer = setTimeout(() => {
    el.hidden = true;
  }, 4000);
}

async function saveEntry(entry, row, running) {
  const startStr = row.querySelector('.entry-start').value;
  if (!startStr) return alert('A start time is required.');
  let endStr = null;
  if (!running) {
    endStr = row.querySelector('.entry-end').value;
    if (!endStr) return alert('An end time is required.');
  }

  // An end at or before the start means the block runs past midnight, which is
  // how an overnight entry has to be expressed with two clock times. Confirm
  // before inventing one — otherwise a typo'd end silently becomes a ~24-hour
  // entry — but not when the entry already ran overnight, where rolling the end
  // forward is just preserving what is there.
  const { startTime, endTime, rolled } = resolveEntryEdit(selectedDate, startStr, endStr);
  if (rolled && !isOvernight(entry)) {
    const ok = confirm(
      `${startStr} → ${endStr} runs past midnight.\n\n` +
        `Save it as ending the next day (${formatShort(endTime - startTime)})?`
    );
    if (!ok) return;
  }

  const body = { startTime };
  if (!running) body.endTime = endTime;
  try {
    await api('PUT', `/api/entries/${entry.id}`, body);
  } catch (err) {
    return alert(err.message);
  }
  await renderEntries();
  await load();
}

async function deleteEntry(id) {
  if (!confirm('Delete this time entry?')) return;
  try {
    await api('DELETE', `/api/entries/${id}`);
  } catch (err) {
    return alert(err.message);
  }
  await renderEntries();
  await load();
}

async function addEntry() {
  const startStr = $('#newStart').value;
  const endStr = $('#newEnd').value;
  if (!startStr || !endStr) return alert('Enter both a start and end time.');

  // Same past-midnight rule as editing. A brand-new entry has no previous shape
  // to preserve, so an inferred next-day end is always confirmed.
  const { startTime, endTime, rolled } = resolveEntryEdit(selectedDate, startStr, endStr);
  if (rolled) {
    const ok = confirm(
      `${startStr} → ${endStr} runs past midnight.\n\n` +
        `Add it as ending the next day (${formatShort(endTime - startTime)})?`
    );
    if (!ok) return;
  }

  try {
    await api('POST', `/api/projects/${modalProjectId}/entries`, { startTime, endTime });
  } catch (err) {
    return alert(err.message);
  }
  $('#newStart').value = '';
  $('#newEnd').value = '';
  await renderEntries();
  await load();
}

// ---- notes (debounced autosave) ------------------------------------------

// The day a note belongs to is captured when it is typed, never read at save
// time. load() flushes pending notes, and shiftDate() has already moved
// selectedDate on by the time it runs — so a note typed just before pressing ›
// would otherwise be written onto the day being navigated to.
function scheduleNoteSave(projectId, textarea) {
  const date = selectedDate;
  clearTimeout(pendingNoteTimers.get(projectId)?.timer);
  pendingNoteTimers.set(projectId, {
    date,
    timer: setTimeout(() => saveNote(projectId, textarea.value, textarea, date), 700),
  });
}

async function saveNote(projectId, content, textarea, date = selectedDate) {
  clearTimeout(pendingNoteTimers.get(projectId)?.timer);
  pendingNoteTimers.delete(projectId);
  // Only touch the in-memory day snapshot when it is the day being saved; a
  // flush of yesterday's note must not rewrite what's on screen today.
  if (date === selectedDate) {
    const proj = state.projects.find((p) => p.id === projectId);
    if (proj) proj.note = content;
  }
  await api('PUT', `/api/projects/${projectId}/note`, { date, content });
  if (textarea) {
    const tag = textarea.parentElement.querySelector('.saved-tag');
    tag.classList.add('show');
    setTimeout(() => tag.classList.remove('show'), 1200);
  }
}

// The composer under each note: pick a type, optionally an issue number and
// details, and Add appends the formatted entry (see notes.js) to the note text.
// The note stays an ordinary editable textarea, so entries can be fixed or
// removed by hand afterwards.
function wireNoteComposer(card, projectId, ta) {
  const type = card.querySelector('.nc-type');
  const issue = card.querySelector('.nc-issue');
  const text = card.querySelector('.nc-text');
  const add = card.querySelector('.nc-add');
  const preview = card.querySelector('.nc-preview');
  const form = card.querySelector('.note-compose');
  const plus = card.querySelector('.nc-toggle');

  // Starting or stopping a timer re-renders every card; carry a half-built
  // entry (and whether the form was open) across that, but not onto a
  // different day — a new day starts with every form collapsed.
  const draft = noteDrafts.get(projectId);
  if (draft && draft.date === selectedDate) {
    type.value = draft.type;
    issue.value = draft.issue;
    text.value = draft.text;
  }
  let open = !!(draft && draft.date === selectedDate && draft.open);

  const current = () => formatNoteEntry({ type: type.value, issue: issue.value, text: text.value });
  const sync = () => {
    noteDrafts.set(projectId, {
      date: selectedDate,
      open,
      type: type.value,
      issue: issue.value,
      text: text.value,
    });
    form.hidden = !open;
    plus.textContent = open ? '−' : '+';
    plus.classList.toggle('open', open);
    plus.setAttribute('aria-expanded', String(open));
    plus.title = open ? 'Close the note entry form' : 'Add a note entry';
    // A type is the one required part; issue and details are optional.
    add.disabled = !type.value;
    preview.hidden = !type.value;
    preview.textContent = type.value ? `Adds “${current()}”` : '';
  };

  const submit = () => {
    if (!type.value) return type.focus();
    ta.value = appendNoteEntry(ta.value, current());
    // Done: clear the form and fold it away so the card is tidy again. The
    // type is kept, so the next + opens on the same one.
    issue.value = '';
    text.value = '';
    open = false;
    sync();
    // Save now rather than on the typing debounce — this is a deliberate action.
    saveNote(projectId, ta.value, ta, selectedDate).catch((err) =>
      console.error('Note save failed:', err)
    );
    plus.focus();
  };

  // Closing keeps whatever was typed, so reopening picks up where you left off.
  const setOpen = (value) => {
    open = value;
    sync();
    if (open) (type.value ? issue : type).focus();
    else plus.focus();
  };

  sync();
  plus.addEventListener('click', () => setOpen(!open));
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      setOpen(false);
    }
  });
  type.addEventListener('change', sync);
  // The field holds just the number; the "#" is drawn beside it and added by
  // formatNoteEntry. Strip anything else as it's typed or pasted ("#123" → "123").
  issue.addEventListener('input', () => {
    const digits = issue.value.replace(/\D/g, '');
    if (digits !== issue.value) issue.value = digits;
    sync();
  });
  text.addEventListener('input', sync);
  add.addEventListener('click', submit);
  for (const el of [issue, text]) {
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submit();
      }
    });
  }
}

async function flushNotes() {
  for (const [id, { date }] of [...pendingNoteTimers]) {
    const ta = document.querySelector(`.project[data-id="${id}"] textarea`);
    if (!ta) continue;
    // load() awaits this, so a rejected note save must never propagate — it
    // would abort the day change and leave the view stuck on the old day.
    try {
      await saveNote(id, ta.value, null, date);
    } catch (err) {
      console.error('Note save failed:', err);
    }
  }
}

// ---- wiring ---------------------------------------------------------------

function shiftDate(days) {
  selectedDate = addDays(selectedDate, days);
  load();
}

$('#addForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#projectName');
  const name = input.value.trim();
  if (!name) return;
  input.value = '';
  addProject(name);
});

$('#roundToggle').checked = roundingEnabled;
$('#roundToggle').addEventListener('change', (e) => {
  roundingEnabled = e.target.checked;
  localStorage.setItem('roundingEnabled', roundingEnabled ? '1' : '0');
  // Re-render whichever view is showing so the numbers update immediately.
  if (currentView === 'tracker') render();
  else if (currentView === 'summary' && summary) renderSummary(summary);
});

$('#navTracker').addEventListener('click', () => showView('tracker'));
$('#navSummary').addEventListener('click', () => showView('summary'));
$('#navMonth').addEventListener('click', () => showView('month'));
$('#navManage').addEventListener('click', () => showView('manage'));

$('#prevDay').addEventListener('click', () => shiftDate(-1));
$('#nextDay').addEventListener('click', () => shiftDate(1));
$('#todayBtn').addEventListener('click', () => {
  selectedDate = todayStr();
  load();
});
$('#dateInput').addEventListener('change', (e) => {
  selectedDate = e.target.value || todayStr();
  load();
});

$('#prevWeek').addEventListener('click', () => {
  selectedWeek = addDays(selectedWeek, -7);
  loadSummary();
});
$('#nextWeek').addEventListener('click', () => {
  selectedWeek = addDays(selectedWeek, 7);
  loadSummary();
});
$('#thisWeekBtn').addEventListener('click', () => {
  selectedWeek = todayStr();
  loadSummary();
});
$('#exportWeekBtn').addEventListener('click', () => {
  if (summary) exportCsv(summary.weekStart, summary.weekEnd);
});
$('#exportAllBtn').addEventListener('click', () => exportCsv());

$('#approveMonthBtn').addEventListener('click', approveMonth);
$('#unlockMonthBtn').addEventListener('click', unlockMonth);

$('#prevMonth').addEventListener('click', () => {
  selectedMonth = addMonths(selectedMonth, -1);
  loadMonth();
});
$('#nextMonth').addEventListener('click', () => {
  selectedMonth = addMonths(selectedMonth, 1);
  loadMonth();
});
$('#thisMonthBtn').addEventListener('click', () => {
  selectedMonth = todayStr().slice(0, 7);
  loadMonth();
});
$('#exportMonthBtn').addEventListener('click', () => {
  window.location.href = `/api/export-month.csv?month=${selectedMonth}`;
});
$('#exportMonthDetailBtn').addEventListener('click', () => {
  window.location.href = `/api/export-month-detail.csv?month=${selectedMonth}`;
});
$('#exportMonthCombinedBtn').addEventListener('click', () => {
  window.location.href = `/api/export-month-combined.csv?month=${selectedMonth}`;
});

$('#entryModalClose').addEventListener('click', closeEntryModal);
$('#addEntryBtn').addEventListener('click', addEntry);
$('#newStart').addEventListener('input', syncAddButton);
$('#newEnd').addEventListener('input', syncAddButton);
$('#entryModal').addEventListener('click', (e) => {
  if (e.target.id === 'entryModal') closeEntryModal(); // click outside the dialog
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('#entryModal').hidden) closeEntryModal();
  else if (!$('#reportModal').hidden) closeReport();
});

$('#reportBtn').addEventListener('click', openReport);
$('#reportClose').addEventListener('click', closeReport);
$('#reportCopyBtn').addEventListener('click', copyReport);
$('#reportCsvBtn').addEventListener('click', downloadReportCsv);
$('#reportFrom').addEventListener('change', loadReport);
$('#reportTo').addEventListener('change', loadReport);
$('#reportModal').addEventListener('click', (e) => {
  if (e.target.id === 'reportModal') closeReport(); // click outside the dialog
});

window.addEventListener('beforeunload', () => {
  for (const [id, { date }] of pendingNoteTimers) {
    const ta = document.querySelector(`.project[data-id="${id}"] textarea`);
    if (ta) {
      navigator.sendBeacon(
        `/api/projects/${id}/note`,
        new Blob([JSON.stringify({ date, content: ta.value })], {
          type: 'application/json',
        })
      );
    }
  }
});

setInterval(tick, 1000);
showView('tracker');
