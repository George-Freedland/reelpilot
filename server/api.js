import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, db, now } from './db.js';
import { DIRS } from './config.js';
import { requireUser, bad, notFound, publicUser, HttpError } from './auth.js';
import { encrypt, hashPassword, verifyPassword, randomToken, sha256 } from './crypto.js';
import { subscribe, emit } from './events.js';
import { platforms, platformList } from './platforms/index.js';
import { compose } from './captions.js';
import os from 'node:os';
import { thumbPath, isVideoFile, readSidecars, picturePath, makePicture } from './media.js';
import { removeProfile } from './browser/manager.js';
import * as worker from './worker.js';
import * as llm from './llm.js';
import * as assistant from './assistant.js';
import { addVideo, createCampaign, defaultPictureAt, expandHome, videoFolderPath } from './library.js';
import { currentSuggestions } from './insights.js';
import * as drafts from './drafts.js';
import { checkGenerator, describeGenerator, generatorOf } from './generator.js';

export const api = express.Router();
api.use(requireUser);

// --- ownership helpers: every lookup is scoped to the signed-in user ---------

const project = (req, id = req.params.projectId) =>
  get('SELECT * FROM projects WHERE id = ? AND user_id = ?', id, req.user.id) || raise(notFound('Project not found.'));
const owned = (table) => (req, id = req.params.id) =>
  get(`SELECT t.* FROM ${table} t JOIN projects p ON p.id = t.project_id WHERE t.id = ? AND p.user_id = ?`, id, req.user.id)
  || raise(notFound('Not found.'));
const account = owned('accounts');
const video = owned('videos');
const post = owned('posts');
const campaign = owned('campaigns');
const draft = owned('drafts');

function raise(err) {
  throw err;
}

const str = (v, max = 5000) => String(v ?? '').trim().slice(0, max);

// --- basics -------------------------------------------------------------------

api.get('/platforms', (req, res) => res.json({ platforms: platformList() }));
api.get('/events', (req, res) => subscribe(req.user.id, res));

// --- projects -----------------------------------------------------------------

api.get('/projects', (req, res) => {
  res.json({
    projects: all(
      `SELECT p.*,
        (SELECT COUNT(*) FROM accounts a WHERE a.project_id = p.id) AS accounts,
        (SELECT COUNT(*) FROM videos v WHERE v.project_id = p.id) AS videos,
        (SELECT COUNT(*) FROM posts x JOIN campaigns c ON c.id = x.campaign_id WHERE x.project_id = p.id AND c.imported = 0 AND x.status = 'published') AS published
       FROM projects p WHERE p.user_id = ? ORDER BY p.name COLLATE NOCASE`,
      req.user.id,
    ).map((p) => ({ ...p, videoFolder: videoFolderPath(p), system: undefined })),
  });
});

api.post('/projects', (req, res) => {
  const name = str(req.body.name, 60);
  if (!name) throw bad('Give the project a name.');
  if (get('SELECT 1 FROM projects WHERE user_id = ? AND name = ? COLLATE NOCASE', req.user.id, name)) {
    throw bad('You already have a project with that name.');
  }
  const color = /^#[0-9a-f]{6}$/i.test(req.body.color || '') ? req.body.color : '#4f46e5';
  const { lastInsertRowid } = run('INSERT INTO projects (user_id, name, color) VALUES (?, ?, ?)', req.user.id, name, color);
  res.json({ project: get('SELECT * FROM projects WHERE id = ?', lastInsertRowid) });
});

api.patch('/projects/:projectId', (req, res) => {
  const p = project(req);
  const name = str(req.body.name ?? p.name, 60) || p.name;
  if (get('SELECT 1 FROM projects WHERE user_id = ? AND name = ? COLLATE NOCASE AND id != ?', req.user.id, name, p.id)) {
    throw bad('You already have a project with that name.');
  }
  const color = /^#[0-9a-f]{6}$/i.test(req.body.color || '') ? req.body.color : p.color;
  // Where videos made in this project are saved. Empty goes back to the default folder.
  let videoDir = p.video_dir;
  if (req.body.videoDir !== undefined) {
    const wanted = str(req.body.videoDir, 1000);
    videoDir = wanted ? path.resolve(expandHome(wanted)) : null;
    if (videoDir) {
      try {
        fs.mkdirSync(videoDir, { recursive: true });
      } catch (err) {
        throw bad(`That folder cannot be created: ${err.message}`);
      }
    }
  }
  // The project's own video generator: a command in a folder. Both empty removes it.
  let gen = { dir: p.generator_dir, command: p.generator_cmd };
  if (req.body.generatorDir !== undefined || req.body.generatorCommand !== undefined) {
    gen = checkGenerator({ dir: req.body.generatorDir ?? p.generator_dir, command: req.body.generatorCommand ?? p.generator_cmd });
  }
  run('UPDATE projects SET name = ?, color = ?, video_dir = ?, generator_dir = ?, generator_cmd = ? WHERE id = ?', name, color, videoDir, gen.dir, gen.command, p.id);
  res.json({ project: get('SELECT * FROM projects WHERE id = ?', p.id) });
});

// Asks the project's generator what it makes, which also shows whether it runs.
api.get('/projects/:projectId/generator', async (req, res) => {
  const p = project(req);
  if (!generatorOf(p)) return res.json({ generator: null });
  try {
    res.json({ generator: await describeGenerator(p, { fresh: true }) });
  } catch (err) {
    res.json({ generator: null, error: err.message });
  }
});

api.delete('/projects/:projectId', (req, res) => {
  const p = project(req);
  if (get(`SELECT 1 FROM posts WHERE project_id = ? AND status = 'uploading'`, p.id)) {
    throw bad('An upload is running in this project. Cancel it first.');
  }
  for (const a of all('SELECT id FROM accounts WHERE project_id = ?', p.id)) removeProfile(a.id);
  for (const v of all('SELECT * FROM videos WHERE project_id = ?', p.id)) removeVideoFiles(v);
  run('DELETE FROM projects WHERE id = ?', p.id);
  res.json({ ok: true });
});

// --- accounts -----------------------------------------------------------------

const publicAccount = (a) => ({
  ...a,
  connecting: worker.connecting.has(a.id),
  // Posts that were on the account before ReelPilot: whether they can be read in, how far that is, how many there are.
  canImport: !!platforms[a.platform]?.existing,
  importing: worker.importing.get(a.id) || null,
  importNote: worker.importNotes.get(a.id) || null,
  earlierPosts: get('SELECT COUNT(*) AS n FROM posts x JOIN campaigns c ON c.id = x.campaign_id WHERE c.imported = 1 AND x.account_id = ?', a.id).n,
});

api.get('/projects/:projectId/accounts', (req, res) => {
  const p = project(req);
  res.json({ accounts: all('SELECT * FROM accounts WHERE project_id = ? ORDER BY platform, id', p.id).map(publicAccount) });
});

api.post('/projects/:projectId/accounts', (req, res) => {
  const p = project(req);
  const platform = platforms[req.body.platform];
  if (!platform) throw bad('Pick a platform.');
  const handle = str(req.body.handle, 80) || null;
  const label = str(req.body.label, 80) || handle || `${platform.name} account`;
  const { lastInsertRowid } = run(
    'INSERT INTO accounts (project_id, platform, label, handle, start_url, import_existing) VALUES (?, ?, ?, ?, ?, ?)',
    p.id, platform.id, label, handle, cleanUrl(req.body.startUrl), req.body.importExisting && platform.existing ? 1 : 0,
  );
  res.json({ account: publicAccount(get('SELECT * FROM accounts WHERE id = ?', lastInsertRowid)) });
});

api.patch('/accounts/:id', (req, res) => {
  const a = account(req);
  run(
    'UPDATE accounts SET label = ?, handle = ?, start_url = ? WHERE id = ?',
    str(req.body.label ?? a.label, 80) || a.label,
    req.body.handle === undefined ? a.handle : str(req.body.handle, 80) || null,
    req.body.startUrl === undefined ? a.start_url : cleanUrl(req.body.startUrl),
    a.id,
  );
  res.json({ account: publicAccount(get('SELECT * FROM accounts WHERE id = ?', a.id)) });
});

api.delete('/accounts/:id', async (req, res) => {
  const a = account(req);
  if (get(`SELECT 1 FROM posts WHERE account_id = ? AND status = 'uploading'`, a.id)) {
    throw bad('An upload is running on this account. Cancel it first.');
  }
  if (worker.importing.has(a.id)) throw bad('This account\'s existing posts are being read. Wait for that to finish.');
  await worker.cancelConnect(a.id);
  run('DELETE FROM campaigns WHERE imported = 1 AND account_id = ?', a.id);
  run('DELETE FROM accounts WHERE id = ?', a.id);
  removeProfile(a.id);
  res.json({ ok: true });
});

// Reads the posts already on the account's profile into analytics (again later: only the new ones).
api.post('/accounts/:id/import', (req, res) => {
  const a = account(req);
  if (!platforms[a.platform]?.existing) throw bad(`${platforms[a.platform]?.name || a.platform} posts cannot be read in.`);
  if (a.status !== 'connected') throw bad('Connect the account first.');
  if (worker.connecting.has(a.id)) throw bad('Finish signing in first.');
  if (get(`SELECT 1 FROM posts WHERE account_id = ? AND status = 'uploading'`, a.id)) throw bad('This account is posting right now. Try again when it is done.');
  run('UPDATE accounts SET import_existing = 1 WHERE id = ?', a.id);
  res.json({ started: worker.importExisting(a) });
});

// Takes the account's earlier posts out of analytics again. Nothing changes on the platform.
api.delete('/accounts/:id/import', (req, res) => {
  const a = account(req);
  if (worker.importing.has(a.id)) throw bad('These posts are being read right now. Wait for that to finish.');
  run('DELETE FROM campaigns WHERE imported = 1 AND account_id = ?', a.id);
  run('UPDATE accounts SET import_existing = 0, imported_at = NULL WHERE id = ?', a.id);
  emit(req.user.id, 'changed', { kind: 'metrics', id: 0 });
  res.json({ ok: true });
});

api.post('/accounts/:id/connect', (req, res) => {
  const a = account(req);
  worker.connectAccount(a);
  res.json({ ok: true });
});

api.post('/accounts/:id/reconnect', async (req, res) => {
  const a = account(req);
  if (get(`SELECT 1 FROM posts WHERE account_id = ? AND status = 'uploading'`, a.id)) {
    throw bad('An upload is running on this account. Cancel it first.');
  }
  await worker.reconnectAccount(a);
  res.json({ ok: true });
});

api.post('/accounts/:id/connect/cancel', async (req, res) => {
  await worker.cancelConnect(account(req).id);
  res.json({ ok: true });
});

api.post('/accounts/:id/check', async (req, res) => {
  const a = account(req);
  if (worker.connecting.has(a.id)) throw bad('Finish signing in first.');
  res.json({ connected: await worker.checkAccount(a) });
});

function cleanUrl(value) {
  const v = str(value, 500);
  if (!v) return null;
  if (!/^https:\/\//i.test(v)) throw bad('The start page must be an https:// address.');
  return v;
}

// --- videos -------------------------------------------------------------------

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = path.join(DIRS.media, String(req.params.projectId));
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      const safe = path.basename(file.originalname).replace(/[^\w.\- ]+/g, '_');
      cb(null, `${Date.now().toString(36)}-${randomToken(4)}-${safe}`);
    },
  }),
  limits: { fileSize: 8 * 1024 ** 3, files: 100 },
  fileFilter: (req, file, cb) => cb(null, isVideoFile(file.originalname)),
});

function removeVideoFiles(v) {
  if (v.managed) fs.rmSync(v.file_path, { force: true });
  fs.rmSync(thumbPath(v.id), { force: true });
}

const publicVideo = (v) => ({ ...v, overrides: JSON.parse(v.overrides || '{}') });

api.get('/projects/:projectId/videos', (req, res) => {
  const p = project(req);
  res.json({
    videos: all(
      `SELECT v.*, (SELECT COUNT(*) FROM posts x WHERE x.video_id = v.id AND x.status = 'published') AS published
       FROM videos v WHERE v.project_id = ? ORDER BY v.id DESC`, p.id,
    ).map(publicVideo),
  });
});

api.post('/projects/:projectId/videos', (req, res, next) => { project(req); next(); }, upload.array('files'), async (req, res) => {
  if (!req.files?.length) throw bad('No video files were received (mp4, mov, m4v or webm).');
  // multer reads names as latin1; restore UTF-8 so accents and emoji survive.
  const videos = [];
  for (const f of req.files) {
    const name = Buffer.from(f.originalname, 'latin1').toString('utf8');
    videos.push(await addVideo(Number(req.params.projectId), f.path, name, true));
  }
  res.json({ videos: videos.map(publicVideo) });
});

// Adds every video in a folder on this machine without copying it, and picks up
// captions from a Markdown sheet or sidecar files in the same folder.
api.post('/projects/:projectId/videos/import', async (req, res) => {
  const p = project(req);
  let dir = str(req.body.dir, 1000);
  if (!dir) throw bad('Enter the path of a folder or a video file.');
  // Paths copied from Finder or a terminal often arrive quoted or with escaped spaces.
  dir = path.resolve(expandHome(dir.replace(/^(['"])(.*)\1$/, '$2').replace(/\\ /g, ' ')));
  if (!fs.existsSync(dir)) throw bad(`Nothing is at that path: ${dir}`);
  // One video file is fine too: only that file is added, with captions from its folder.
  let only = null;
  if (fs.statSync(dir).isFile()) {
    if (!isVideoFile(dir)) throw bad('That file is not a video (mp4, mov, m4v, webm).');
    only = path.basename(dir);
    dir = path.dirname(dir);
  }
  const names = only ? [only] : fs.readdirSync(dir).filter(isVideoFile).sort();
  if (!names.length) throw bad('No video files (mp4, mov, m4v, webm) in that folder.');
  const meta = readSidecars(dir, names);
  const videos = [];
  let skipped = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    if (get('SELECT 1 FROM videos WHERE project_id = ? AND file_path = ?', p.id, file)) {
      skipped += 1;
      continue;
    }
    videos.push(await addVideo(p.id, file, name, false, meta[name]));
  }
  res.json({ videos: videos.map(publicVideo), skipped });
});

api.patch('/videos/:id', (req, res) => {
  const v = video(req);
  const overrides = req.body.overrides === undefined ? v.overrides : JSON.stringify(cleanOverrides(req.body.overrides));
  run(
    'UPDATE videos SET title = ?, description = ?, hashtags = ?, overrides = ? WHERE id = ?',
    str(req.body.title ?? v.title, 300), str(req.body.description ?? v.description), str(req.body.hashtags ?? v.hashtags, 1000), overrides, v.id,
  );
  res.json({ video: publicVideo(get('SELECT * FROM videos WHERE id = ?', v.id)) });
});

function cleanOverrides(input) {
  const out = {};
  for (const [id, value] of Object.entries(input || {})) {
    if (!platforms[id] || !value) continue;
    const entry = {};
    if (str(value.title, 300)) entry.title = str(value.title, 300);
    if (str(value.caption)) entry.caption = str(value.caption);
    if (Object.keys(entry).length) out[id] = entry;
  }
  return out;
}

api.delete('/videos/:id', (req, res) => {
  const v = video(req);
  if (get(`SELECT 1 FROM posts WHERE video_id = ? AND status IN ('queued', 'uploading')`, v.id)) {
    throw bad('A campaign is still posting this video. Cancel those posts first.');
  }
  run('DELETE FROM videos WHERE id = ?', v.id);
  removeVideoFiles(v);
  res.json({ ok: true });
});

api.get('/videos/:id/thumb', (req, res) => {
  const v = video(req);
  if (!v.has_thumb) throw notFound();
  res.sendFile(thumbPath(v.id));
});

// One frame of the video, for choosing the picture of a picture post.
api.get('/videos/:id/frame', async (req, res) => {
  const v = video(req);
  const at = Math.max(0, Math.min(Number(req.query.t) || 0, Math.max(0, (v.duration || 0) - 0.05)));
  const file = path.join(os.tmpdir(), `reelpilot-frame-${process.pid}-${v.id}-${Math.round(at * 10)}.jpg`);
  if (!fs.existsSync(file) && !(await makePicture(v.file_path, at, file, 540))) throw notFound('Could not read a frame from this video.');
  res.set('Cache-Control', 'private, max-age=600').sendFile(file);
});

api.get('/videos/:id/file', (req, res) => {
  const v = video(req);
  if (!fs.existsSync(v.file_path)) throw notFound('The video file is missing.');
  res.sendFile(v.file_path, { dotfiles: 'allow' });
});

api.get('/videos/:id/texts', (req, res) => {
  const v = video(req);
  res.json({ texts: Object.fromEntries(Object.keys(platforms).map((id) => [id, compose(id, v)])) });
});

api.post('/videos/:id/ai-captions', async (req, res) => {
  const v = video(req);
  const ids = (Array.isArray(req.body.platforms) ? req.body.platforms : Object.keys(platforms)).filter((id) => platforms[id] && id !== 'sandbox');
  if (!ids.length) throw bad('Pick at least one platform.');
  if (!v.title && !v.description) throw bad('Write a title or description first, so the AI has something to adapt.');
  let result;
  try {
    result = await llm.adaptCaptions(req.user.id, v, ids);
  } catch (err) {
    throw new HttpError(err instanceof llm.AiUnavailable ? 400 : 502, llm.describe(err));
  }
  const overrides = { ...JSON.parse(v.overrides || '{}'), ...cleanOverrides(result) };
  run('UPDATE videos SET overrides = ? WHERE id = ?', JSON.stringify(overrides), v.id);
  res.json({ video: publicVideo(get('SELECT * FROM videos WHERE id = ?', v.id)) });
});

// --- campaigns and posts ---------------------------------------------------------

const POST_SELECT = `
  SELECT x.*, COALESCE(v.title, c.title, c.name) AS video_title, v.original_name, COALESCE(v.has_thumb, 0) AS has_thumb, v.duration,
    a.label AS account_label, a.handle AS account_handle, c.name AS campaign_name, c.has_picture,
    m.views, m.likes, m.comments, m.shares, m.saves, m.captured_at AS metrics_at
  FROM posts x
  JOIN campaigns c ON c.id = x.campaign_id
  JOIN accounts a ON a.id = x.account_id
  LEFT JOIN videos v ON v.id = x.video_id
  LEFT JOIN metrics m ON m.id = (SELECT MAX(id) FROM metrics WHERE post_id = x.id)`;

// Null when no post has that number, so "not known" is never shown as 0.
const sum = (rows, key) => (rows.some((r) => r[key] != null) ? rows.reduce((n, r) => n + (r[key] || 0), 0) : null);
const totals = (rows) => ({
  posts: rows.length, views: sum(rows, 'views'), likes: sum(rows, 'likes'), comments: sum(rows, 'comments'), shares: sum(rows, 'shares'), saves: sum(rows, 'saves'),
});

/** A project's campaigns, newest first, each with its posts and the latest numbers. */
function campaignTree(projectId, where = '') {
  const posts = all(`${POST_SELECT} WHERE x.project_id = ? AND c.imported = 0 ${where} ORDER BY x.id`, projectId);
  return all(
    `SELECT c.*, v.has_thumb, v.original_name, v.duration FROM campaigns c LEFT JOIN videos v ON v.id = c.video_id
     WHERE c.project_id = ? AND c.imported = 0 ORDER BY c.id DESC LIMIT 300`, projectId,
  ).map((c) => {
    const mine = posts.filter((x) => x.campaign_id === c.id);
    return { ...c, has_thumb: c.has_thumb || 0, posts: mine, totals: totals(mine.filter((x) => x.status === 'published')) };
  });
}

api.get('/projects/:projectId/campaigns', (req, res) => {
  const p = project(req);
  res.json({ campaigns: campaignTree(p.id) });
});

api.post('/projects/:projectId/campaigns', async (req, res) => {
  const p = project(req);
  const b = req.body || {};
  const out = await createCampaign(p, {
    name: b.name, videoId: b.videoId, title: b.title, description: b.description, hashtags: b.hashtags, pictureAt: b.pictureAt,
    targets: b.targets, accountIds: b.accountIds, kind: b.kind, dryRun: b.dryRun, scheduledAt: b.scheduledAt,
    warmupMinutes: b.warmupMinutes, warmupLikes: b.warmupLikes, warmupComments: b.warmupComments, commentLines: b.commentLines,
  });
  // Started from a draft that was opened in the form: the draft has done its job.
  if (b.draftId && get('SELECT 1 FROM drafts WHERE id = ? AND project_id = ?', Number(b.draftId), p.id)) {
    run('DELETE FROM drafts WHERE id = ?', Number(b.draftId));
    emit(req.user.id, 'changed', { kind: 'draft', id: 0 });
  }
  res.json({ campaignId: out.campaignId, postIds: out.postIds });
});

// --- drafts: campaigns written from the analytics, waiting to be launched --------

api.get('/projects/:projectId/drafts', (req, res) => {
  const p = project(req);
  res.json({ drafts: drafts.draftsOf(p.id), ...drafts.draftState(p.id), counts: drafts.DRAFT_COUNTS });
});

api.post('/projects/:projectId/drafts/generate', (req, res) => {
  const p = project(req);
  try {
    drafts.generateDrafts(p, Number(req.body.count));
  } catch (err) {
    if (err instanceof llm.AiUnavailable) throw bad(`${err.message} Writing campaigns runs on your own Anthropic API key.`);
    throw err;
  }
  res.json({ started: true });
});

api.post('/drafts/:id/launch', async (req, res) => {
  const d = draft(req);
  const out = await drafts.launchDraft(project(req, d.project_id), d, { dryRun: !!req.body.dryRun });
  res.json({ campaignId: out.campaignId, postIds: out.postIds });
});

api.post('/drafts/:id/video', (req, res) => {
  drafts.retryVideo(draft(req));
  res.json({ ok: true });
});

api.delete('/drafts/:id', (req, res) => {
  const d = draft(req);
  run('DELETE FROM drafts WHERE id = ?', d.id);
  emit(req.user.id, 'changed', { kind: 'draft', id: 0 });
  res.json({ ok: true });
});

api.delete('/projects/:projectId/drafts', (req, res) => {
  const p = project(req);
  const { changes } = run('DELETE FROM drafts WHERE project_id = ?', p.id);
  emit(req.user.id, 'changed', { kind: 'draft', id: 0 });
  res.json({ removed: changes });
});

api.get('/campaigns/:id/picture', (req, res) => {
  const c = campaign(req);
  if (!c.has_picture || !fs.existsSync(picturePath(c.id))) throw notFound();
  res.sendFile(picturePath(c.id));
});

// Sends a campaign's posts again: the dry runs for real, or the ones that failed.
api.post('/campaigns/:id/retry', (req, res) => {
  const c = campaign(req);
  const failed = req.body.only === 'failed';
  const statuses = failed ? ['failed', 'canceled', 'needs_login'] : ['dry_run_ok'];
  const ids = all(`SELECT id FROM posts WHERE campaign_id = ? AND status IN (${statuses.map(() => '?').join(',')})`, c.id, ...statuses).map((r) => r.id);
  for (const id of ids) {
    // A failed post is sent again as it was; a passed dry run is sent for real.
    run(`UPDATE posts SET status = 'queued', dry_run = CASE WHEN ? THEN dry_run ELSE 0 END, error = NULL, progress = '', scheduled_at = NULL WHERE id = ?`, failed ? 1 : 0, id);
  }
  emit(req.user.id, 'changed', { kind: 'post', id: 0 });
  worker.kick();
  res.json({ started: ids.length });
});

api.post('/campaigns/:id/cancel', async (req, res) => {
  const c = campaign(req);
  const ids = all(`SELECT id FROM posts WHERE campaign_id = ? AND status IN ('queued', 'uploading')`, c.id).map((r) => r.id);
  for (const id of ids) await worker.cancelPost(id);
  res.json({ canceled: ids.length });
});

api.post('/campaigns/:id/metrics', (req, res) => {
  const c = campaign(req);
  const ids = all(`SELECT id FROM posts WHERE campaign_id = ? AND status = 'published' AND post_url IS NOT NULL`, c.id).map((r) => r.id);
  worker.refreshMetrics(ids).catch((err) => console.error('[metrics]', err.message));
  res.json({ started: ids.length });
});

// Removes the campaign and its records here. Nothing is deleted on the platforms.
api.delete('/campaigns/:id', (req, res) => {
  const c = campaign(req);
  if (get(`SELECT 1 FROM posts WHERE campaign_id = ? AND status IN ('queued', 'uploading')`, c.id)) throw bad('This campaign is still posting. Cancel its posts first.');
  for (const { id } of all('SELECT id FROM posts WHERE campaign_id = ?', c.id)) fs.rmSync(worker.shotPath(id), { force: true });
  run('DELETE FROM campaigns WHERE id = ?', c.id);
  fs.rmSync(picturePath(c.id), { force: true });
  emit(req.user.id, 'changed', { kind: 'post', id: 0 });
  res.json({ ok: true });
});

api.get('/projects/:projectId/posts', (req, res) => {
  const p = project(req);
  res.json({ posts: all(`${POST_SELECT} WHERE x.project_id = ? AND c.imported = 0 ORDER BY x.id DESC LIMIT 500`, p.id) });
});

const COMMENT_SELECT = `
  SELECT k.id, k.post_id, k.author, k.text, k.likes, k.replies, k.posted_at, k.first_seen_at,
    x.platform, x.post_url, x.title AS post_title, a.label AS account_label, c.name AS campaign_name, c.imported
  FROM post_comments k
  JOIN posts x ON x.id = k.post_id
  JOIN campaigns c ON c.id = x.campaign_id
  JOIN accounts a ON a.id = x.account_id`;
const NEWEST_COMMENT = 'ORDER BY COALESCE(k.posted_at, k.first_seen_at) DESC, k.id DESC';

api.get('/posts/:id/comments', (req, res) => {
  const x = post(req);
  res.json({
    post: get(`${POST_SELECT} WHERE x.id = ?`, x.id),
    comments: all(`${COMMENT_SELECT} WHERE k.post_id = ? ${NEWEST_COMMENT}`, x.id),
  });
});

api.get('/posts/:id', (req, res) => {
  const x = post(req);
  res.json({
    post: get(`${POST_SELECT} WHERE x.id = ?`, x.id),
    logs: all('SELECT at, level, message FROM post_logs WHERE post_id = ? ORDER BY id', x.id),
    metrics: all('SELECT captured_at, views, likes, comments, shares, saves, source FROM metrics WHERE post_id = ? ORDER BY id', x.id),
    comments: all(`${COMMENT_SELECT} WHERE k.post_id = ? ${NEWEST_COMMENT}`, x.id),
  });
});

api.post('/posts/:id/retry', (req, res) => {
  const x = post(req);
  if (['queued', 'uploading'].includes(x.status)) throw bad('This post is already in the queue.');
  if (x.status === 'published') throw bad('This post is already published.');
  const dryRun = req.body.dryRun === undefined ? x.dry_run : req.body.dryRun ? 1 : 0;
  run(`UPDATE posts SET status = 'queued', dry_run = ?, error = NULL, progress = '', scheduled_at = NULL WHERE id = ?`, dryRun, x.id);
  emit(req.user.id, 'changed', { kind: 'post', id: x.id });
  worker.kick();
  res.json({ ok: true });
});

api.post('/posts/:id/cancel', async (req, res) => {
  await worker.cancelPost(post(req).id);
  res.json({ ok: true });
});

// Lets a person settle a post themself: say an "unconfirmed" one went out or not,
// mark one they posted by hand as published, or paste the link so its numbers are tracked.
api.patch('/posts/:id', (req, res) => {
  const x = post(req);
  if (['queued', 'uploading'].includes(x.status)) throw bad('Wait for this post to finish first.');
  const url = req.body.postUrl === undefined ? x.post_url : str(req.body.postUrl, 600) || null;
  if (url && !/^https?:\/\//i.test(url)) throw bad('Enter the full link, starting with https://');
  let status = x.status;
  if (req.body.status === 'published' && ['unconfirmed', 'failed', 'canceled', 'needs_login', 'dry_run_ok'].includes(x.status)) status = 'published';
  if (req.body.status === 'failed' && x.status === 'unconfirmed') status = 'failed';
  const byHand = status === 'published' && x.status !== 'published';
  run(`UPDATE posts SET post_url = ?, status = ?, dry_run = CASE WHEN ? THEN 0 ELSE dry_run END,
      finished_at = CASE WHEN ? THEN ? ELSE COALESCE(finished_at, ?) END, error = CASE WHEN ? = 'published' THEN NULL ELSE error END WHERE id = ?`,
    url, status, byHand ? 1 : 0, byHand ? 1 : 0, now(), now(), status, x.id);
  if (byHand) run('INSERT INTO post_logs (post_id, level, message) VALUES (?, ?, ?)', x.id, 'info', url ? `Marked as published by hand: ${url}` : 'Marked as published by hand, without a link.');
  emit(req.user.id, 'changed', { kind: 'post', id: x.id });
  res.json({ ok: true });
});

api.delete('/posts/:id', (req, res) => {
  const x = post(req);
  if (x.status === 'uploading') throw bad('Cancel this post before removing it.');
  run('DELETE FROM posts WHERE id = ?', x.id);
  fs.rmSync(worker.shotPath(x.id), { force: true });
  res.json({ ok: true });
});

api.get('/posts/:id/shot', (req, res) => {
  const x = post(req);
  if (!x.has_shot || !fs.existsSync(worker.shotPath(x.id))) throw notFound();
  res.sendFile(worker.shotPath(x.id));
});

api.post('/posts/:id/metrics', async (req, res) => {
  const x = post(req);
  if (x.status !== 'published' || !x.post_url) throw bad('Only published posts with a link can be tracked.');
  await worker.refreshMetrics([x.id]);
  res.json({ ok: true });
});

api.post('/projects/:projectId/metrics', (req, res) => {
  const p = project(req);
  res.json({ started: worker.collectMetrics(req.user.id, p.id) });
});

// --- analytics ------------------------------------------------------------------

api.get('/projects/:projectId/analytics', async (req, res) => {
  const p = project(req);
  const posts = all(`${POST_SELECT} WHERE x.project_id = ? AND c.imported = 0 AND x.status = 'published' ORDER BY x.finished_at DESC`, p.id);

  // Posts that were on the accounts before ReelPilot, account by account, most viewed first.
  const earlierPosts = all(`${POST_SELECT} WHERE x.project_id = ? AND c.imported = 1 ORDER BY COALESCE(m.views, -1) DESC, x.id`, p.id);
  const earlier = all('SELECT * FROM accounts WHERE project_id = ? ORDER BY platform, id', p.id)
    .map((a) => ({ account: publicAccount(a), posts: earlierPosts.filter((x) => x.account_id === a.id) }))
    .filter((g) => g.posts.length || g.account.importing)
    .map((g) => ({ ...g, totals: totals(g.posts) }));

  const byPlatform = Object.keys(platforms)
    .map((id) => ({ platform: id, ...totals(posts.filter((x) => x.platform === id)) }))
    .filter((r) => r.posts);

  // Campaign by campaign, each with its published posts underneath.
  const campaigns = campaignTree(p.id, `AND x.status = 'published'`).filter((c) => c.posts.length);

  // Totals over time: at each point, every post contributes its latest reading so far.
  // Hourly points while the history is under three days old, daily after that.
  const history = all(
    `SELECT m.post_id, m.captured_at, m.views, m.likes FROM metrics m
     JOIN posts x ON x.id = m.post_id JOIN campaigns c ON c.id = x.campaign_id
     WHERE x.project_id = ? AND c.imported = 0 AND x.status = 'published' ORDER BY m.id`, p.id,
  );
  const hourly = history.length > 0 && Date.now() - new Date(history[0].captured_at).getTime() < 72 * 3.6e6;
  const bucket = (h) => h.captured_at.slice(0, hourly ? 13 : 10);
  const last = new Map();
  const timeline = [];
  for (const reading of history) {
    last.set(reading.post_id, reading);
    const rows = [...last.values()];
    const point = { at: bucket(reading), views: sum(rows, 'views'), likes: sum(rows, 'likes') };
    if (timeline.at(-1)?.at === point.at) timeline[timeline.length - 1] = point;
    else timeline.push(point);
  }

  res.json({
    totals: totals(posts), byPlatform, campaigns, timeline: timeline.slice(-90), schedule: worker.metricsSchedule(req.user.id),
    earlier, earlierEveryDays: worker.EARLIER_EVERY_DAYS,
    // The newest ones across every post, earlier posts included.
    comments: all(`${COMMENT_SELECT} WHERE x.project_id = ? ${NEWEST_COMMENT} LIMIT 100`, p.id),
    suggestions: await currentSuggestions(p.id),
  });
});

// How often analytics are collected on their own: every 1, 12 or 24 hours, or 0 for never.
api.put('/settings/analytics', (req, res) => {
  const hours = Number(req.body.everyHours);
  if (!worker.METRICS_INTERVALS.includes(hours)) throw bad('Choose off, every hour, every 12 hours or every 24 hours.');
  run('UPDATE users SET metrics_every_hours = ? WHERE id = ?', hours, req.user.id);
  res.json({ schedule: worker.metricsSchedule(req.user.id) });
});

// --- settings -------------------------------------------------------------------

// Stops ReelPilot on this computer. It is started again from the desktop icon or "npm start".
api.post('/shutdown', (req, res) => {
  res.json({ ok: true });
  setTimeout(() => process.kill(process.pid, 'SIGTERM'), 300);
});


api.get('/settings', (req, res) => {
  res.json({
    user: publicUser(get('SELECT * FROM users WHERE id = ?', req.user.id)),
    keys: llm.savedKeys(req.user.id),
    knownModels: llm.KNOWN_MODELS,
    usage: llm.usageSummary(req.user.id),
    tokens: all('SELECT id, name, hint, created_at, last_used_at FROM api_tokens WHERE user_id = ? ORDER BY id DESC', req.user.id),
    learnedSelectors: get('SELECT COUNT(*) AS n FROM learned_selectors').n,
  });
});

api.get('/settings/models', async (req, res) => {
  res.json(await llm.listModels(req.user.id));
});

const modelName = (value, fallback) => {
  const model = str(value ?? fallback, 80) || llm.DEFAULT_MODEL;
  if (!/^[\w.:@-]+$/.test(model)) throw bad('That model name is not valid.');
  return model;
};
const ownKey = (req) => get('SELECT * FROM ai_keys WHERE id = ? AND user_id = ?', req.params.id, req.user.id) || raise(notFound('That key is not saved.'));
const keysAnswer = (req) => ({ keys: llm.savedKeys(req.user.id), user: publicUser(get('SELECT * FROM users WHERE id = ?', req.user.id)) });

async function saveKey(userId, { label, apiKey, model }) {
  const key = str(apiKey, 400);
  if (!key) throw bad('Paste an API key.');
  try {
    await llm.testKey(key); // listing models is free
  } catch (err) {
    throw bad(llm.describe(err));
  }
  const count = get('SELECT COUNT(*) AS n FROM ai_keys WHERE user_id = ?', userId).n;
  const { lastInsertRowid } = run(
    'INSERT INTO ai_keys (user_id, label, key_enc, key_hint, model) VALUES (?, ?, ?, ?, ?)',
    userId, str(label, 40) || `Key ${count + 1}`, encrypt(key), `${key.slice(0, 7)}…${key.slice(-4)}`, modelName(model, llm.DEFAULT_MODEL),
  );
  // The first saved key becomes the one in use.
  if (!get('SELECT ai_key_id FROM users WHERE id = ?', userId).ai_key_id) run('UPDATE users SET ai_key_id = ? WHERE id = ?', lastInsertRowid, userId);
  return Number(lastInsertRowid);
}

api.post('/settings/keys', async (req, res) => {
  await saveKey(req.user.id, req.body);
  res.json(keysAnswer(req));
});

api.patch('/settings/keys/:id', (req, res) => {
  const k = ownKey(req);
  run('UPDATE ai_keys SET label = ?, model = ? WHERE id = ?', str(req.body.label ?? k.label, 40) || k.label, modelName(req.body.model, k.model), k.id);
  if (req.body.active) run('UPDATE users SET ai_key_id = ? WHERE id = ?', k.id, req.user.id);
  res.json(keysAnswer(req));
});

api.delete('/settings/keys/:id', (req, res) => {
  const k = ownKey(req);
  run('DELETE FROM ai_keys WHERE id = ?', k.id);
  const u = get('SELECT ai_key_id FROM users WHERE id = ?', req.user.id);
  if (u.ai_key_id === k.id) {
    const next = get('SELECT id FROM ai_keys WHERE user_id = ? ORDER BY id LIMIT 1', req.user.id);
    run('UPDATE users SET ai_key_id = ? WHERE id = ?', next?.id ?? null, req.user.id);
  }
  res.json(keysAnswer(req));
});

// Turns the background AI assist on or off. `apiKey` is still accepted here so
// older scripts keep working: it is saved as one more key and made active.
api.put('/settings/ai', async (req, res) => {
  const u = get('SELECT * FROM users WHERE id = ?', req.user.id);
  if (typeof req.body.apiKey === 'string' && req.body.apiKey.trim()) {
    const id = await saveKey(u.id, { label: 'Default', apiKey: req.body.apiKey, model: req.body.model });
    run('UPDATE users SET ai_key_id = ? WHERE id = ?', id, u.id);
  }
  const model = modelName(req.body.model, u.ai_model);
  const enabled = req.body.enabled === undefined ? u.ai_enabled : req.body.enabled ? 1 : 0;
  run('UPDATE users SET ai_enabled = ?, ai_model = ? WHERE id = ?', enabled, model, u.id);
  res.json({ user: publicUser(get('SELECT * FROM users WHERE id = ?', u.id)) });
});

// --- assistant chats ----------------------------------------------------------------

const chat = (req, id = req.params.id) => get('SELECT * FROM chats WHERE id = ? AND user_id = ?', id, req.user.id) || raise(notFound('Chat not found.'));
const chatAction = (fn) => (req, res) => {
  const c = chat(req);
  try {
    fn(c, req);
  } catch (err) {
    throw err instanceof HttpError ? err : bad(llm.describe(err));
  }
  res.json(assistant.view(chat(req)));
};

api.get('/projects/:projectId/chats', (req, res) => {
  const p = project(req);
  res.json({ chats: all('SELECT id, title, status, updated_at FROM chats WHERE project_id = ? AND user_id = ? ORDER BY updated_at DESC LIMIT 50', p.id, req.user.id) });
});

api.post('/projects/:projectId/chats', (req, res) => {
  res.json(assistant.view(assistant.createChat(req.user.id, project(req))));
});

api.get('/chats/:id', (req, res) => res.json(assistant.view(chat(req))));

api.post('/chats/:id/messages', chatAction((c, req) => {
  const text = str(req.body.text, 20000);
  if (!text) throw bad('Write a message first.');
  const keyId = req.body.keyId ? Number(req.body.keyId) : null;
  assistant.send(c, { text, keyId, model: req.body.model ? modelName(req.body.model) : null });
}));

api.post('/chats/:id/approval', chatAction((c, req) => assistant.resolveApproval(c, req.body.approve === true)));
api.post('/chats/:id/stop', chatAction((c) => assistant.stop(c)));

api.delete('/chats/:id', (req, res) => {
  const c = chat(req);
  assistant.forget(c.id);
  run('DELETE FROM chats WHERE id = ?', c.id);
  res.json({ ok: true });
});

api.put('/settings/profile', (req, res) => {
  const u = get('SELECT * FROM users WHERE id = ?', req.user.id);
  const name = str(req.body.name ?? u.name, 80) || u.name;
  let hash = u.password_hash;
  if (req.body.newPassword) {
    if (!verifyPassword(String(req.body.currentPassword || ''), u.password_hash)) throw bad('Your current password is not right.');
    if (String(req.body.newPassword).length < 8) throw bad('Use a new password of at least 8 characters.');
    hash = hashPassword(String(req.body.newPassword));
  }
  run('UPDATE users SET name = ?, password_hash = ? WHERE id = ?', name, hash, u.id);
  res.json({ user: publicUser(get('SELECT * FROM users WHERE id = ?', u.id)) });
});

api.post('/settings/tokens', (req, res) => {
  const token = `rp_${randomToken(24)}`;
  run('INSERT INTO api_tokens (user_id, name, token_hash, hint) VALUES (?, ?, ?, ?)',
    req.user.id, str(req.body.name, 60) || 'CLI', sha256(token), `${token.slice(0, 7)}…${token.slice(-4)}`);
  // Shown once; only its hash is stored.
  res.json({ token });
});

api.delete('/settings/tokens/:id', (req, res) => {
  run('DELETE FROM api_tokens WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
  res.json({ ok: true });
});
