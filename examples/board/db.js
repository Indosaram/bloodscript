// SQLite store for main.bls via node:sqlite (works on Node and Bun).
import { DatabaseSync } from "node:sqlite";

const file = process.env.BOARD_DB || ":memory:";
const db = new DatabaseSync(file);

db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
if (file !== ":memory:") {
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
}

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_ms REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions (created_ms);

  CREATE TABLE IF NOT EXISTS login_attempts (
    name TEXT PRIMARY KEY,
    fails INTEGER NOT NULL DEFAULT 0,
    window_start_ms REAL NOT NULL,
    locked_until_ms REAL NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    text TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('Todo', 'Doing', 'Done')),
    assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    comment_count INTEGER NOT NULL DEFAULT 0,
    changed_ms REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_tasks_changed ON tasks (changed_ms DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_tasks_state_changed ON tasks (state, changed_ms DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks (assignee_id);

  CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    at_ms REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_comments_task ON comments (task_id, at_ms ASC, id ASC);

  CREATE TRIGGER IF NOT EXISTS trg_comments_insert
  AFTER INSERT ON comments
  BEGIN
    UPDATE tasks SET comment_count = comment_count + 1, changed_ms = NEW.at_ms WHERE id = NEW.task_id;
  END;

  CREATE TRIGGER IF NOT EXISTS trg_comments_delete
  AFTER DELETE ON comments
  BEGIN
    UPDATE tasks SET comment_count = comment_count - 1 WHERE id = OLD.task_id;
  END;
`);

const stmts = new Map();
function prepare(sql) {
  let s = stmts.get(sql);
  if (!s) {
    s = db.prepare(sql);
    stmts.set(sql, s);
  }
  return s;
}

export async function select(sql, args) {
  return prepare(sql).all(...args).map((row) => {
    const out = new Map();
    for (const [k, v] of Object.entries(row)) {
      if (v !== null && v !== undefined) out.set(k, String(v));
    }
    return out;
  });
}

export async function change(sql, args) {
  return Number(prepare(sql).run(...args).changes);
}
