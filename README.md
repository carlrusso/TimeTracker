# TimeTracker

A simple, private time tracker for project and client work. Start a timer on a
project, note what you did each day, and get billable hours, weekly and monthly
summaries, client reports and CSV exports for invoicing.

It runs entirely on your own computer. There's no account, no cloud service and
no telemetry: the app is a small local web server, and all your data lives in a
single SQLite file (`data.db`) in this folder. By default the server only
accepts connections from your own machine, not from others on your network.

![TimeTracker's Track view: project cards with timers and daily notes, one timer running, and the day timeline below](docs/screenshot.png)

## Requirements

- [Node.js](https://nodejs.org/) 20 or newer (developed on Node 22).
- The database driver, `better-sqlite3`, is a native module. `npm install`
  normally downloads a prebuilt copy; if it has to compile instead, you'll need
  build tools (on macOS: `xcode-select --install`).

## Run it

```bash
npm install   # first time only
npm start
```

Then open the printed URL (default **http://localhost:4321**). Stop the app with
**Ctrl-C**; it closes the database cleanly on the way out.

To use a different port: `PORT=5000 npm start`.

## Getting started

1. Open **⚙ Manage**, type a project name (for example a client's name) and
   click **Add project**. Pick a color for it if you like.
2. Go to **⏱ Track** and click **Start** on a project's card. The timer runs
   live; click **Stop** when you're done. Starting another project stops the
   current one, so only one timer ever runs.
3. Type in the card's note box to record what you did today. It saves as you
   type. The **+** button adds a standardized entry (see Daily notes below).
4. Forgot to start the timer? Click **🕑 Edit** on the card to add or fix time
   entries for the day.
5. At the end of the week or month, use **📊 Summary** and **📅 Month** to see
   totals, send a client report, or export CSVs for invoicing.

## Features

### Tracking

- **Projects** — add as many named projects as you like, with optional colors.
- **Timer** — one click to start/stop. Only one timer runs at a time; starting a
  new one stops the current. The running time and the day's total update live.
- **Time entries** — **🕑 Edit** on a card lists that day's entries for the
  project. Change a start or end time, delete an entry, or add a block you
  forgot to time. Entries can't overlap. The **↗** button moves some or all of
  an entry's time to another project, for when you timed the wrong one.
- **Day timeline** — a ribbon under the project cards showing when each project
  was worked on, in its own color, and where the day has untracked gaps. Click a
  block to open that project's time entries. It always shows real clock times,
  even when rounding is on.
- **Review past days** — use the date picker (or ‹ / › arrows, and **Today**) to
  see totals and notes for any day.
- **Round to ¼ hr** — a display toggle that shows Track and Summary times
  rounded to the nearest quarter hour, as they'll be billed. It only changes
  what you see; your recorded time is never altered.

### Notes

- **Daily notes** — each project has a note per day; it autosaves as you type.
  The **+** button on each card opens a small form: pick a type (development,
  call, testing, platform, product), an optional GitHub issue number and
  optional details, then **Add** to append a standardized entry such as
  `call: with Bob to discuss data seeding for #123`. Entries are
  comma-separated and the note stays editable as plain text.

### Summaries, reports and invoicing

- **Weekly summary** — per-project, per-day totals and notes for any week.
- **Monthly billing view** — billed hours per project, where each day's time is
  rounded to the nearest quarter hour and then summed. A day under about 7½
  minutes rounds to zero.
- **Month approval** — once you've invoiced a month, **🔒 Approve month** locks
  its time entries so they can't be changed by accident. **🔓 Unlock month**
  reverses it if you need to make a correction.
- **Client report** — from the weekly Summary, pick a date range and a client
  (one project), and get its billed hours (each day rounded to the nearest
  ¼ hr, as on the invoice) and daily notes as paste-ready text, or as a CSV. You
  choose the start date each time; the end defaults to today and can be moved
  earlier, so a report can cover any range, such as Friday to Thursday. Neither
  date can be after today. The client you picked last is remembered.
- **CSV exports** — the week's detail from Summary, all time ever, and monthly
  summary / detail / combined reports for invoicing.

### Managing projects

- **Rename** a project at any time; its time and notes stay attached.
- **Archive** a project you're no longer working on to hide it from Track. Its
  time still counts in past summaries and exports. From the archive you can
  **Restore** it, or **Delete permanently**, which removes the project with all
  its time entries and notes and can't be undone.

## Your data

- Everything is stored in `data.db` in this folder. Nothing is sent anywhere.
- **Back it up** by copying `data.db` while the app is stopped. (While it runs,
  recent changes may still sit in the `data.db-wal` file beside it; stopping the
  app with Ctrl-C folds them back in.) Delete `data.db` to start over.
- All times use your computer's local timezone. A time entry counts toward the
  day it was started on.
- The app has no login. It listens only on `127.0.0.1`, so only your own
  computer can reach it. You can set `HOST=0.0.0.0` to open it to other devices
  on your network, but then anyone on that network can see and change your time.

## Development

### Development server

`npm run dev` starts a second copy on port **4322** using a separate
`data.dev.db`, so you can try changes without touching your real data. The two
can run side by side.

### Tests

The billing math (time rounding and the monthly per-project totals), time-entry
rules, summaries, notes, reports and the timeline are covered by unit tests,
using Node's built-in test runner — no extra dependencies.

```bash
npm test                      # run all tests once
node --test --watch           # re-run on file changes
node --test billing.test.js   # run a single file
```

Tests live in `*.test.js` files beside the code they exercise (for example
[`billing.test.js`](billing.test.js) tests [`billing.js`](billing.js)).
`npm test` exits non-zero if anything fails.

### Pre-push hook

A git hook in [`.githooks/pre-push`](.githooks/pre-push) runs `npm test` before
every push and aborts the push if a test fails, so broken billing math can't reach
the remote. It's enabled by pointing git at the tracked hooks directory — a
**one-time** step per clone:

```bash
git config core.hooksPath .githooks
```

Bypass it in a pinch with `git push --no-verify`.

## License

[MIT](LICENSE) © 2026 Carl Russo
