import Database from 'better-sqlite3';
import { fileURLToPath } from 'node:url';
import { dirname, join, isAbsolute, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

// The SQLite database lives next to the server as a single file. Back it up by
// copying data.db; delete it to start fresh. Set TT_DB to point a process at a
// different file (e.g. a throwaway dev database via `npm run dev`) so it can
// never collide with the database the live app is using.
export const DB_PATH = process.env.TT_DB
  ? (isAbsolute(process.env.TT_DB) ? process.env.TT_DB : resolve(__dirname, process.env.TT_DB))
  : join(__dirname, 'data.db');

// timeout: how long a write waits on a locked database before giving up. The
// default is 5000ms — and because better-sqlite3 is synchronous, a single lock
// collision would freeze the entire server for those 5 seconds. Keep it short so
// contention degrades into a fast, catchable error instead of an unresponsive
// process. (The real fix is to never point two servers at one file.)
export const db = new Database(DB_PATH, { timeout: 250 });

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS projects (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT    NOT NULL,
    archived   INTEGER NOT NULL DEFAULT 0,
    color      TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS time_entries (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    start_time INTEGER NOT NULL,
    end_time   INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS notes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    date       TEXT    NOT NULL,
    content    TEXT    NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    UNIQUE(project_id, date)
  );

  -- A month that has been totalled and sent out for invoicing. Its presence
  -- here makes every entry and note in it read-only until it is unlocked.
  -- billed_ms is the month total frozen at approval: recomputing it on read
  -- and comparing catches any write that slipped past the route guards.
  CREATE TABLE IF NOT EXISTS approved_months (
    month       TEXT    PRIMARY KEY,   -- 'YYYY-MM', local time
    approved_at INTEGER NOT NULL,
    billed_ms   INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_entries_project ON time_entries(project_id);
  CREATE INDEX IF NOT EXISTS idx_entries_start   ON time_entries(start_time);
`);

// Add the project color column when upgrading a database created before it existed.
const projectColumns = db.prepare(`PRAGMA table_info(projects)`).all();
if (!projectColumns.some((c) => c.name === 'color')) {
  db.exec(`ALTER TABLE projects ADD COLUMN color TEXT`);
}
