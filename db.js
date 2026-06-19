import Database from 'better-sqlite3';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

// The SQLite database lives next to the server as a single file. Back it up by
// copying data.db; delete it to start fresh.
export const db = new Database(join(__dirname, 'data.db'));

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

  CREATE INDEX IF NOT EXISTS idx_entries_project ON time_entries(project_id);
  CREATE INDEX IF NOT EXISTS idx_entries_start   ON time_entries(start_time);
`);

// Add the project color column when upgrading a database created before it existed.
const projectColumns = db.prepare(`PRAGMA table_info(projects)`).all();
if (!projectColumns.some((c) => c.name === 'color')) {
  db.exec(`ALTER TABLE projects ADD COLUMN color TEXT`);
}
