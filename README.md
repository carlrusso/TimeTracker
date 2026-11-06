# TimeTracker

A simple, local time tracker — name projects, start/stop a timer, and jot a
daily note about what you accomplished. Runs entirely on your machine; data is
stored in a single SQLite file (`data.db`).

## Run it

```bash
npm install   # first time only
npm start
```

Then open the printed URL (default **http://localhost:4321**).

## Tests

The billing math (time rounding and the monthly per-project totals) is covered by
unit tests, using Node's built-in test runner — no extra dependencies.

```bash
npm test                      # run all tests once
node --test --watch           # re-run on file changes
node --test billing.test.js   # run a single file
```

Tests live in `*.test.js` files (currently [`billing.test.js`](billing.test.js),
which exercises [`billing.js`](billing.js), alongside `entries`, `summary` and
`timeline`). `npm test` exits non-zero if anything fails.

### Pre-push hook

A git hook in [`.githooks/pre-push`](.githooks/pre-push) runs `npm test` before
every push and aborts the push if a test fails, so broken billing math can't reach
the remote. It's enabled by pointing git at the tracked hooks directory — a
**one-time** step per clone:

```bash
git config core.hooksPath .githooks
```

Bypass it in a pinch with `git push --no-verify`.

## Features

- **Projects** — add as many named projects as you like, with optional colors.
- **Timer** — one click to start/stop. Only one timer runs at a time; starting a
  new one stops the current. The running time updates live.
- **Day timeline** — a ribbon under the project cards showing when each project
  was worked on, in its own color, and where the day has untracked gaps. Click a
  block to open that project's time entries. It always shows real clock times,
  even when the quarter-hour rounding toggle is on.
- **Daily notes** — each project has a note per day; it autosaves as you type.
  The **+** button on each card opens a small form: pick a type (development,
  call, testing, platform, product), an optional GitHub issue number and
  optional details, then **Add** to append a
  standardized entry such as `call: with Bob to discuss data seeding for #123`.
  Entries are comma-separated and the note stays editable as plain text.
- **Review past days** — use the date picker (or ‹ / › arrows) to see totals and
  notes for any day.
- **Weekly & monthly summaries** — per-project totals, plus a monthly billing view
  whose hours are each day's time rounded to the nearest quarter hour.
- **Client report** — from the weekly Summary, pick a date range and tick the
  projects a client should see, and get their billed hours (each day rounded to
  the nearest ¼ hr, as on the invoice) and daily notes as paste-ready text, or
  as a CSV. It opens on the day after the last report you copied or downloaded,
  through today — send every Thursday night and each report runs Friday to
  Thursday. The ticked projects are remembered too.
- **CSV exports** — daily detail, and monthly summary / detail / combined reports
  for invoicing.

## Notes

- All times use your computer's local timezone. A time entry counts toward the
  day it was started on.
- Your data lives in `data.db` in this folder — back it up by copying that file,
  or delete it to start over.
- Change the port with `PORT=5000 npm start`.
