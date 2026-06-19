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

## Features

- **Projects** — add as many named projects as you like.
- **Timer** — one click to start/stop. Only one timer runs at a time; starting a
  new one stops the current. The running time updates live.
- **Daily notes** — each project has a note per day; it autosaves as you type.
- **Review past days** — use the date picker (or ‹ / › arrows) to see totals and
  notes for any day.

## Notes

- All times use your computer's local timezone. A time entry counts toward the
  day it was started on.
- Your data lives in `data.db` in this folder — back it up by copying that file,
  or delete it to start over.
- Change the port with `PORT=5000 npm start`.
