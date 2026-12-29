import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const db = new Database(path.join(DATA_DIR, 'reelpilot.db'));

const hasTable = (name) => !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);

// A post is one piece of a campaign going to one account, as a video, a
// picture or text only.
const postsTable = (name) => `
CREATE TABLE IF NOT EXISTS ${name} (
  id INTEGER PRIMARY KEY,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  video_id INTEGER REFERENCES videos(id) ON DELETE SET NULL,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'video',           -- video | image | text
  title TEXT NOT NULL DEFAULT '',
  caption TEXT NOT NULL DEFAULT '',
  -- queued | uploading | published | dry_run_ok | unconfirmed | needs_login | failed | canceled
  status TEXT NOT NULL DEFAULT 'queued',
  progress TEXT NOT NULL DEFAULT '',
  dry_run INTEGER NOT NULL DEFAULT 0,
  scheduled_at TEXT,
  post_url TEXT,
  error TEXT,
  has_shot INTEGER NOT NULL DEFAULT 0,
  ai_calls INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  finished_at TEXT,
  metrics_checked_at TEXT,
  -- Feed warm-up before posting: minutes to watch (0 = none), how many clips may be liked, and what happened.
  warmup_minutes REAL NOT NULL DEFAULT 0,
  warmup_likes INTEGER NOT NULL DEFAULT 0,
  warmup_watched INTEGER NOT NULL DEFAULT 0,
  warmup_liked INTEGER NOT NULL DEFAULT 0,
  warmup_done_at TEXT
);`;
const POST_INDEXES = `
CREATE INDEX IF NOT EXISTS posts_status ON posts(status);
CREATE INDEX IF NOT EXISTS posts_project ON posts(project_id);
CREATE INDEX IF NOT EXISTS posts_campaign ON posts(campaign_id);`;
const firstRelease = hasTable('batches');   // posts still hang off "batches"; moved to campaigns below
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  -- How often analytics are collected on their own: 0 (off), 1, 12 or 24 hours.
  metrics_every_hours INTEGER NOT NULL DEFAULT 12,
  metrics_ran_at TEXT,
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

-- A campaign is one thing to say (a video, a picture taken from it, or just
-- text) sent to a chosen set of the project's accounts. Its posts hang off it.
CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  video_id INTEGER REFERENCES videos(id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  hashtags TEXT NOT NULL DEFAULT '',
  picture_at REAL,                              -- second of the video the picture is taken from
  has_picture INTEGER NOT NULL DEFAULT 0,
  dry_run INTEGER NOT NULL DEFAULT 0,
  scheduled_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS campaigns_project ON campaigns(project_id);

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

if (!firstRelease) db.exec(postsTable('posts') + POST_INDEXES);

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
addColumn('users', 'metrics_every_hours', 'INTEGER NOT NULL DEFAULT 12');
addColumn('users', 'metrics_ran_at', 'TEXT');
addColumn('projects', 'video_dir', 'TEXT');     // where videos made in this project are saved
addColumn('projects', 'style', 'TEXT');         // JSON: default look for videos made here

// The single key of the first release becomes the first saved key.
for (const u of db.prepare('SELECT * FROM users WHERE ai_key_enc IS NOT NULL').all()) {
  const { lastInsertRowid } = db.prepare(
    'INSERT INTO ai_keys (user_id, label, key_enc, key_hint, model) VALUES (?, ?, ?, ?, ?)',
  ).run(u.id, 'Default', u.ai_key_enc, u.ai_key_hint || '', u.ai_model);
  db.prepare('UPDATE users SET ai_key_id = ?, ai_key_enc = NULL, ai_key_hint = NULL WHERE id = ?').run(lastInsertRowid, u.id);
}

// Batches become campaigns: one campaign per video that a batch sent out, with
// its posts, their logs and their numbers kept. A copy of the database is
// saved first, next to it.
if (firstRelease) {
  const copy = path.join(DATA_DIR, `reelpilot-before-campaigns-${new Date().toISOString().slice(0, 10)}.db`);
  if (!fs.existsSync(copy)) db.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
  db.pragma('foreign_keys = OFF');
  db.transaction(() => {
    const campaignOf = new Map();
    const add = db.prepare(`INSERT INTO campaigns (project_id, name, video_id, title, description, hashtags, dry_run, scheduled_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const b of db.prepare('SELECT * FROM batches ORDER BY id').all()) {
      for (const { video_id: videoId } of db.prepare('SELECT DISTINCT video_id FROM posts WHERE batch_id = ? ORDER BY video_id').all(b.id)) {
        const v = db.prepare('SELECT * FROM videos WHERE id = ?').get(videoId) || {};
        const { lastInsertRowid } = add.run(b.project_id, v.title || b.name, v.id ?? null, v.title || '', v.description || '', v.hashtags || '',
          b.dry_run, b.scheduled_at, b.created_at);
        campaignOf.set(`${b.id}:${videoId}`, Number(lastInsertRowid));
      }
    }
    db.exec(postsTable('posts_new'));
    const move = db.prepare(`INSERT INTO posts_new (id, campaign_id, project_id, video_id, account_id, platform, kind, title, caption, status,
        progress, dry_run, scheduled_at, post_url, error, has_shot, ai_calls, attempts, created_at, started_at, finished_at, metrics_checked_at)
      VALUES (@id, @campaign_id, @project_id, @video_id, @account_id, @platform, 'video', @title, @caption, @status,
        @progress, @dry_run, @scheduled_at, @post_url, @error, @has_shot, @ai_calls, @attempts, @created_at, @started_at, @finished_at, @metrics_checked_at)`);
    for (const x of db.prepare('SELECT * FROM posts ORDER BY id').all()) {
      move.run({ ...x, campaign_id: campaignOf.get(`${x.batch_id}:${x.video_id}`), status: x.status === 'warming_up' ? 'queued' : x.status });
    }
    db.exec(`DROP TABLE posts; ALTER TABLE posts_new RENAME TO posts; ${POST_INDEXES} DROP TABLE batches;`);
  })();
  db.pragma('foreign_keys = ON');
}
// Warm-up is now part of a post, so the separate records of the first release go.
db.exec('DROP TABLE IF EXISTS warmups');
addColumn('posts', 'warmup_minutes', 'REAL NOT NULL DEFAULT 0');
addColumn('posts', 'warmup_likes', 'INTEGER NOT NULL DEFAULT 0');
addColumn('posts', 'warmup_watched', 'INTEGER NOT NULL DEFAULT 0');
addColumn('posts', 'warmup_liked', 'INTEGER NOT NULL DEFAULT 0');
addColumn('posts', 'warmup_done_at', 'TEXT');

// What to post next, worked out from a project's numbers after each analytics run.
db.exec(`
CREATE TABLE IF NOT EXISTS suggestions (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  items TEXT NOT NULL DEFAULT '[]',        -- JSON: [{ title, detail }], worked out from the numbers
  ai_items TEXT NOT NULL DEFAULT '[]',     -- the same shape, written by the model when AI assist is on
  ai_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);

// Posts that were already on an account before ReelPilot: they sit in one hidden
// "earlier posts" campaign per account, so their numbers are collected like any other post.
addColumn('posts', 'warmup_comments', 'INTEGER NOT NULL DEFAULT 0');   // how many comments the warm-up may leave
addColumn('posts', 'warmup_commented', 'INTEGER NOT NULL DEFAULT 0');  // how many it left
addColumn('campaigns', 'comment_lines', 'TEXT');                       // the person's own comments, one per line
addColumn('projects', 'generator_dir', 'TEXT');                        // folder of the project's own video generator
addColumn('projects', 'generator_cmd', 'TEXT');                        // the command that runs it there
addColumn('campaigns', 'imported', 'INTEGER NOT NULL DEFAULT 0');
addColumn('campaigns', 'account_id', 'INTEGER');
addColumn('accounts', 'import_existing', 'INTEGER NOT NULL DEFAULT 0');   // read them in once the account is connected
addColumn('accounts', 'imported_at', 'TEXT');

// What people wrote under each post. Kept once read; a comment that is edited is updated in place.
db.exec(`
CREATE TABLE IF NOT EXISTS post_comments (
  id INTEGER PRIMARY KEY,
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  key TEXT NOT NULL,                            -- the platform's own id for the comment
  author TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  likes INTEGER,
  replies INTEGER,
  posted_at TEXT,                               -- rough where the site only says "3 days ago"
  first_seen_at TEXT NOT NULL,
  UNIQUE (post_id, key)
);`);
addColumn('posts', 'comments_checked_at', 'TEXT');

// Campaigns that are written but not started: each one is launched (or removed) by the person.
db.exec(`
CREATE TABLE IF NOT EXISTS drafts (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  why TEXT NOT NULL DEFAULT '',                 -- the numbers this idea is based on
  kind TEXT NOT NULL DEFAULT 'video',           -- video | image | text
  video_id INTEGER REFERENCES videos(id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  hashtags TEXT NOT NULL DEFAULT '',
  account_ids TEXT NOT NULL DEFAULT '[]',       -- JSON: the accounts it would go to
  storyboard TEXT,                              -- JSON: the scenes of a video made for this draft
  video_status TEXT NOT NULL DEFAULT '',        -- '' | waiting | rendering | ready | failed
  video_error TEXT,
  source TEXT NOT NULL DEFAULT 'ai',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS drafts_project ON drafts(project_id);`);
addColumn('drafts', 'studio', 'TEXT');                                 // JSON: what the generator is asked to make
// A video that was being made for a draft when the server stopped is made again on request.
db.prepare(`UPDATE drafts SET video_status = 'failed', video_error = 'The server stopped while this video was being made.' WHERE video_status IN ('waiting', 'rendering')`).run();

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

export const now = () => new Date().toISOString();

export const get = (sql, ...args) => db.prepare(sql).get(...args);
export const all = (sql, ...args) => db.prepare(sql).all(...args);
export const run = (sql, ...args) => db.prepare(sql).run(...args);
