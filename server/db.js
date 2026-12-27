import Database from 'better-sqlite3';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const db = new Database(path.join(DATA_DIR, 'reelpilot.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  -- AI settings: every user brings their own key and picks their own model.
  ai_enabled INTEGER NOT NULL DEFAULT 0,
  ai_model TEXT NOT NULL DEFAULT 'claude-opus-5-6',
  ai_key_enc TEXT,
  ai_key_hint TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  hint TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#4f46e5',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, name)
);

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  label TEXT NOT NULL,
  handle TEXT,
  -- Optional page to start composing from (for example a LinkedIn company page).
  start_url TEXT,
  status TEXT NOT NULL DEFAULT 'new',          -- new | connected | needs_login
  last_checked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS videos (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  file_path TEXT NOT NULL,
  managed INTEGER NOT NULL DEFAULT 1,           -- 1: copied into data/media, 0: referenced in place
  original_name TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  hashtags TEXT NOT NULL DEFAULT '',
  overrides TEXT NOT NULL DEFAULT '{}',         -- per-platform text written by hand or by AI
  duration REAL,
  width INTEGER,
  height INTEGER,
  size INTEGER,
  has_thumb INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS batches (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  dry_run INTEGER NOT NULL DEFAULT 0,
  warmup_minutes REAL NOT NULL DEFAULT 0,
  scheduled_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY,
  batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  caption TEXT NOT NULL DEFAULT '',
  -- queued | warming_up | uploading | published | dry_run_ok | unconfirmed | needs_login | failed | canceled
  status TEXT NOT NULL DEFAULT 'queued',
  progress TEXT NOT NULL DEFAULT '',
  dry_run INTEGER NOT NULL DEFAULT 0,
  warmup_minutes REAL NOT NULL DEFAULT 0,
  scheduled_at TEXT,
  post_url TEXT,
  error TEXT,
  has_shot INTEGER NOT NULL DEFAULT 0,
  ai_calls INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  finished_at TEXT,
  metrics_checked_at TEXT
);
CREATE INDEX IF NOT EXISTS posts_status ON posts(status);
CREATE INDEX IF NOT EXISTS posts_project ON posts(project_id);

CREATE TABLE IF NOT EXISTS post_logs (
  id INTEGER PRIMARY KEY,
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  level TEXT NOT NULL DEFAULT 'info',
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS post_logs_post ON post_logs(post_id);

CREATE TABLE IF NOT EXISTS metrics (
  id INTEGER PRIMARY KEY,
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  captured_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  views INTEGER,
  likes INTEGER,
  comments INTEGER,
  shares INTEGER,
  saves INTEGER,
  source TEXT NOT NULL DEFAULT 'page'           -- page | ai
);
CREATE INDEX IF NOT EXISTS metrics_post ON metrics(post_id, captured_at);

CREATE TABLE IF NOT EXISTS warmups (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  post_id INTEGER REFERENCES posts(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'queued',        -- queued | running | done | failed | canceled
  minutes REAL NOT NULL,
  like_chance REAL NOT NULL DEFAULT 0,
  max_likes INTEGER NOT NULL DEFAULT 0,
  watched INTEGER NOT NULL DEFAULT 0,
  liked INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS ai_usage (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL,                        -- captions | selector | metrics | test
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Selectors the AI found once are remembered, so the same fix never costs tokens twice.
CREATE TABLE IF NOT EXISTS learned_selectors (
  platform TEXT NOT NULL,
  step TEXT NOT NULL,
  selector TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (platform, step)
);

CREATE TABLE IF NOT EXISTS sandbox_posts (
  id INTEGER PRIMARY KEY,
  handle TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  caption TEXT NOT NULL DEFAULT '',
  file_name TEXT NOT NULL DEFAULT '',
  file_size INTEGER NOT NULL DEFAULT 0,
  likes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
`);

// --- added after the first release: created or migrated in place ---------------

db.exec(`
-- Several saved API keys per user; one is the active one. Each remembers the
-- model it was last used with, so switching key also switches model.
CREATE TABLE IF NOT EXISTS ai_keys (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'anthropic',
  key_enc TEXT NOT NULL,
  key_hint TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT 'claude-opus-5-6',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Assistant conversations. A chat belongs to exactly one project: what it
-- makes is saved in that project and what it posts goes to that project's accounts.
CREATE TABLE IF NOT EXISTS chats (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  system TEXT NOT NULL,                         -- fixed when the chat starts
  status TEXT NOT NULL DEFAULT 'idle',          -- idle | running | awaiting_approval | error
  error TEXT,
  key_id INTEGER,
  model TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- The conversation exactly as it is sent to the model (append-only).
CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  role TEXT NOT NULL,                           -- user | assistant
  content TEXT NOT NULL,                        -- JSON array of content blocks
  model TEXT,
  key_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS chat_messages_chat ON chat_messages(chat_id, id);
`);

function addColumn(table, column, type) {
  const has = db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
addColumn('users', 'ai_key_id', 'INTEGER');     // the active row in ai_keys
addColumn('projects', 'video_dir', 'TEXT');     // where videos made in this project are saved
addColumn('projects', 'style', 'TEXT');         // JSON: default look for videos made here

// The single key of the first release becomes the first saved key.
for (const u of db.prepare('SELECT * FROM users WHERE ai_key_enc IS NOT NULL').all()) {
  const { lastInsertRowid } = db.prepare(
    'INSERT INTO ai_keys (user_id, label, key_enc, key_hint, model) VALUES (?, ?, ?, ?, ?)',
  ).run(u.id, 'Default', u.ai_key_enc, u.ai_key_hint || '', u.ai_model);
  db.prepare('UPDATE users SET ai_key_id = ?, ai_key_enc = NULL, ai_key_hint = NULL WHERE id = ?').run(lastInsertRowid, u.id);
}

// A chat that was mid-reply when the server stopped goes back to waiting for you.
db.prepare(`UPDATE chats SET status = 'idle' WHERE status = 'running'`).run();

// Work that was in flight when the server stopped cannot be resumed safely.
db.prepare(`
  UPDATE posts SET status = CASE WHEN status = 'uploading' THEN 'unconfirmed' ELSE 'queued' END,
    progress = '',
    error = CASE WHEN status = 'uploading'
      THEN 'The server stopped while this upload was running. Check the account before retrying.'
      ELSE error END
  WHERE status IN ('uploading', 'warming_up')
`).run();
db.prepare(`UPDATE warmups SET status = 'failed', error = 'Interrupted by a restart' WHERE status IN ('running', 'queued')`).run();

export const now = () => new Date().toISOString();

export const get = (sql, ...args) => db.prepare(sql).get(...args);
export const all = (sql, ...args) => db.prepare(sql).all(...args);
export const run = (sql, ...args) => db.prepare(sql).run(...args);
