import test from 'node:test';
import assert from 'node:assert/strict';
import {
  rangeLabel,
  reportableProjects,
  buildReport,
  reportText,
  reportCsv,
  reportFilename,
} from './public/report.js';

const MIN = 60000;
const H = 60 * MIN;
const empty7 = () => [0, 0, 0, 0, 0, 0, 0];
const blank7 = () => ['', '', '', '', '', '', ''];

// An /api/report-shaped payload for Fri 6 – Thu 12 Nov 2026: a report sent on
// a Thursday night, covering the Friday before through that Thursday.
function data() {
  return {
    from: '2026-11-06',
    to: '2026-11-12',
    days: ['2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12'],
    projects: [
      {
        id: 1,
        name: 'Alpha Client',
        daily: [2 * H + 28 * MIN, 0, 0, 3 * H + 5 * MIN, 0, 6 * MIN, 0],
        notes: ['development: data seeding for #123', '', '', 'call: with Bob', 'product: spec', '', ''],
      },
      { id: 2, name: 'Idle', daily: empty7(), notes: blank7() },
      {
        id: 3,
        name: 'Internal',
        daily: [0, 0, 0, 0, 0, 0, 1 * H + 50 * MIN],
        notes: ['', '', '', '', '', '', 'platform: node upgrade'],
      },
    ],
  };
}

test('rangeLabel handles one month, two months, two years and a single day', () => {
  assert.equal(rangeLabel('2026-11-06', '2026-11-12'), 'Nov 6 – 12, 2026');
  assert.equal(rangeLabel('2026-10-30', '2026-11-05'), 'Oct 30 – Nov 5, 2026');
  assert.equal(rangeLabel('2026-12-25', '2027-01-07'), 'Dec 25, 2026 – Jan 7, 2027');
  assert.equal(rangeLabel('2026-11-06', '2026-11-06'), 'Nov 6, 2026');
});

test('reportableProjects skips projects with no time and no notes', () => {
  assert.deepEqual(reportableProjects(data()).map((p) => p.id), [1, 3]);
});

test('buildReport bills each day to the quarter hour and filters by project', () => {
  const r = buildReport(data(), [1]);
  assert.equal(r.from, '2026-11-06');
  assert.equal(r.to, '2026-11-12');
  assert.equal(r.projects.length, 1);
  const [alpha] = r.projects;
  // 2:28 → 2.50, 3:05 → 3.00; a note-only day bills 0; 6 minutes with no note
  // rounds to nothing and is dropped. Weekdays come from the dates, not the
  // position in the range.
  assert.deepEqual(
    alpha.days.map((d) => [d.date, d.weekday, d.billedMs / H, d.note]),
    [
      ['2026-11-06', 'Fri', 2.5, 'development: data seeding for #123'],
      ['2026-11-09', 'Mon', 3, 'call: with Bob'],
      ['2026-11-10', 'Tue', 0, 'product: spec'],
    ]
  );
  assert.equal(alpha.totalMs, 5.5 * H);
  assert.equal(r.totalMs, 5.5 * H);
});

test('buildReport leaves out a selected project with nothing to report', () => {
  const r = buildReport(data(), [1, 2, 3]);
  assert.deepEqual(r.projects.map((p) => p.name), ['Alpha Client', 'Internal']);
  assert.equal(r.totalMs, 5.5 * H + 1.75 * H);
});

test('reportText for one project has no grand total', () => {
  assert.equal(
    reportText(buildReport(data(), [1])),
    [
      'Hours & activity: Nov 6 – 12, 2026',
      '',
      'Alpha Client: 5.50 h',
      '  Fri Nov 6 · 2.50 h · development: data seeding for #123',
      '  Mon Nov 9 · 3.00 h · call: with Bob',
      '  Tue Nov 10 · 0.00 h · product: spec',
    ].join('\n')
  );
});

test('reportText for several projects adds a total; a day with no note has no trailing text', () => {
  const d = data();
  d.projects[2].notes = blank7();
  const text = reportText(buildReport(d, [1, 3]));
  assert.match(text, /\nInternal: 1\.75 h\n {2}Thu Nov 12 · 1\.75 h\n\nTotal: 7\.25 h$/);
});

test('reportText keeps a multi-line note on its day line', () => {
  const d = data();
  d.projects[0].notes[3] = 'call: with Bob\n  Also fixed the date parser.\r\n';
  assert.match(
    reportText(buildReport(d, [1])),
    /\n {2}Mon Nov 9 · 3\.00 h · call: with Bob Also fixed the date parser\.\n/
  );
});

test('reportText says so when there is nothing to report', () => {
  assert.equal(
    reportText(buildReport(data(), [2])),
    'Hours & activity: Nov 6 – 12, 2026\n\nNo time or notes for this client in these dates.'
  );
});

test('reportCsv has a row per day, quoted notes and a total row', () => {
  assert.equal(
    reportCsv(buildReport(data(), [1, 3])),
    [
      'Date,Project,Hours,Note',
      '2026-11-06,Alpha Client,2.50,development: data seeding for #123',
      '2026-11-09,Alpha Client,3.00,call: with Bob',
      '2026-11-10,Alpha Client,0.00,product: spec',
      '2026-11-12,Internal,1.75,platform: node upgrade',
      ',Total,7.25,',
    ].join('\r\n')
  );
  const d = data();
  d.projects[0].notes[0] = 'development: #1, call: with "Bob"';
  assert.match(reportCsv(buildReport(d, [1])), /,"development: #1, call: with ""Bob"""\r\n/);
});

test('reportFilename names the project when there is only one', () => {
  assert.equal(
    reportFilename(buildReport(data(), [1])),
    'timetracker_report_alpha-client_2026-11-06_to_2026-11-12.csv'
  );
  assert.equal(
    reportFilename(buildReport(data(), [1, 3])),
    'timetracker_report_2026-11-06_to_2026-11-12.csv'
  );
});

test('defaultRange continues from the last report sent through today', async () => {
  const { defaultRange } = await import('./public/report.js');
  const week = { from: '2026-11-09', to: '2026-11-15' };
  // Sent Thu Nov 5 covering Oct 30 – Nov 5; opened again Thu Nov 12.
  assert.deepEqual(
    defaultRange({ lastSent: { from: '2026-10-30', to: '2026-11-05' }, week, today: '2026-11-12' }),
    { from: '2026-11-06', to: '2026-11-12' }
  );
  // Across a month end.
  assert.deepEqual(
    defaultRange({ lastSent: { from: '2026-10-23', to: '2026-10-31' }, week, today: '2026-11-06' }),
    { from: '2026-11-01', to: '2026-11-06' }
  );
});

test('defaultRange reopens the last report on the day it was sent', async () => {
  const { defaultRange } = await import('./public/report.js');
  const lastSent = { from: '2026-11-06', to: '2026-11-12' };
  assert.deepEqual(
    defaultRange({ lastSent, week: { from: '2026-11-09', to: '2026-11-15' }, today: '2026-11-12' }),
    lastSent
  );
});

test('defaultRange falls back to the Summary week, up to today, when nothing has been sent', async () => {
  const { defaultRange } = await import('./public/report.js');
  // A past week is used whole.
  const past = { from: '2026-10-26', to: '2026-11-01' };
  assert.deepEqual(defaultRange({ lastSent: null, week: past, today: '2026-11-06' }), past);
  // This week stops at today (Fri), not Sunday.
  assert.deepEqual(
    defaultRange({ lastSent: null, week: { from: '2026-11-02', to: '2026-11-08' }, today: '2026-11-06' }),
    { from: '2026-11-02', to: '2026-11-06' }
  );
  // A future week on screen collapses to today.
  assert.deepEqual(
    defaultRange({ lastSent: null, week: { from: '2026-11-09', to: '2026-11-15' }, today: '2026-11-06' }),
    { from: '2026-11-06', to: '2026-11-06' }
  );
});

test('defaultRange never ends after today, even if a future range was sent', async () => {
  const { defaultRange } = await import('./public/report.js');
  assert.deepEqual(
    defaultRange({
      lastSent: { from: '2026-11-06', to: '2026-11-12' },
      week: { from: '2026-11-02', to: '2026-11-08' },
      today: '2026-11-06',
    }),
    { from: '2026-11-06', to: '2026-11-06' }
  );
});

test('clampRange leaves a past range alone and pulls a future end back to today', async () => {
  const { clampRange } = await import('./public/report.js');
  const today = '2026-11-06';
  assert.deepEqual(clampRange({ from: '2026-11-01', to: '2026-11-05' }, today), { from: '2026-11-01', to: '2026-11-05' });
  assert.deepEqual(clampRange({ from: '2026-11-01', to: '2026-11-20' }, today), { from: '2026-11-01', to: today });
  assert.deepEqual(clampRange({ from: '2026-11-10', to: '2026-11-20' }, today), { from: today, to: today });
});
