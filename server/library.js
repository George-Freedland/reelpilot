import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db, get, run } from './db.js';
import { DIRS } from './config.js';
import { bad } from './auth.js';
import { platforms } from './platforms/index.js';
import { compose } from './captions.js';
import { probe, makeThumb } from './media.js';
import * as worker from './worker.js';

// Things both the HTTP API and the assistant do to a project: add a video to
// its library, queue an upload, start a warm-up, find its video folder.

const str = (v, max = 5000) => String(v ?? '').trim().slice(0, max);

export const prettyName = (file) => file.replace(/\.[^.]+$/, '').replace(/^\d+[-_ ]+/, '').replace(/[-_]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

export const slugify = (text) => String(text || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'video';

export const expandHome = (p) => (p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);

/** Where videos made in this project are saved: the folder the person chose, or one under data/generated. */
export const videoFolderPath = (project) => project.video_dir || path.join(DIRS.generated, `project-${project.id}`);

/** The same folder, created if it is not there yet. */
export function videoFolder(project) {
  const dir = videoFolderPath(project);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export async function addVideo(projectId, filePath, originalName, managed, meta = {}) {
  const info = await probe(filePath);
  const { lastInsertRowid } = run(
    `INSERT INTO videos (project_id, file_path, managed, original_name, title, description, hashtags, duration, width, height, size)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    projectId, filePath, managed ? 1 : 0, originalName,
    str(meta.title, 300) || prettyName(originalName), str(meta.description), str(meta.hashtags, 1000),
    info.duration, info.width, info.height, info.size,
  );
  if (await makeThumb(filePath, lastInsertRowid, info.duration)) {
    run('UPDATE videos SET has_thumb = 1 WHERE id = ?', lastInsertRowid);
  }
  return get('SELECT * FROM videos WHERE id = ?', lastInsertRowid);
}

/**
 * Checks and tidies an upload request without queueing anything, so the same
 * rules describe an upload (for an approval card) and start it.
 */
export function planBatch(project, input) {
  const videoIds = [...new Set((input.videoIds || []).map(Number))];
  if (!videoIds.length) throw bad('Pick at least one video.');
  const videos = videoIds.map((id) => get('SELECT * FROM videos WHERE id = ? AND project_id = ?', id, project.id)
    || raise(bad(`Video ${id} is not in the project "${project.name}".`)));

  let accounts;
  if (input.accountIds?.length) {
    accounts = [...new Set(input.accountIds.map(Number))].map((id) => get('SELECT * FROM accounts WHERE id = ? AND project_id = ?', id, project.id)
      || raise(bad(`Account ${id} is not in the project "${project.name}".`)));
  } else if (input.allConnected) {
    accounts = db.prepare(`SELECT * FROM accounts WHERE project_id = ? AND status = 'connected' ORDER BY platform, id`).all(project.id);
    if (!accounts.length) throw bad(`No account in "${project.name}" is connected yet.`);
  } else {
    throw bad('Pick at least one account.');
  }

  const dryRun = input.dryRun ? 1 : 0;
  const warmup = Math.max(0, Math.min(worker.WARMUP_LIMITS.minutes, Number(input.warmupMinutes) || 0));
  let scheduledAt = null;
  if (input.scheduledAt) {
    const when = new Date(input.scheduledAt);
    if (Number.isNaN(when.getTime())) throw bad('The scheduled time is not a valid date.');
    if (when.getTime() > Date.now()) scheduledAt = when.toISOString();
  }
  const name = str(input.name, 100) || `${videos.length} video${videos.length > 1 ? 's' : ''} to ${accounts.length} account${accounts.length > 1 ? 's' : ''}`;
  return { videos, accounts, dryRun, warmup, scheduledAt, name };
}

/** Queues every chosen video for every chosen account and wakes the worker. */
export function createBatch(project, input) {
  const { videos, accounts, dryRun, warmup, scheduledAt, name } = planBatch(project, input);
  const created = db.transaction(() => {
    const { lastInsertRowid: batchId } = run(
      'INSERT INTO batches (project_id, name, dry_run, warmup_minutes, scheduled_at) VALUES (?, ?, ?, ?, ?)',
      project.id, name, dryRun, warmup, scheduledAt,
    );
    const warmed = new Set();
    const ids = [];
    // Video by video, so each clip lands everywhere before the next one starts.
    for (const v of videos) {
      for (const a of accounts) {
        const text = compose(a.platform, v);
        // Warm up once per account, before its first post in this batch.
        const doWarmup = warmup > 0 && !dryRun && platforms[a.platform].feed && !warmed.has(a.id);
        warmed.add(a.id);
        const { lastInsertRowid } = run(
          `INSERT INTO posts (batch_id, project_id, video_id, account_id, platform, title, caption, dry_run, warmup_minutes, scheduled_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          batchId, project.id, v.id, a.id, a.platform, text.title, text.caption, dryRun, doWarmup ? warmup : 0, scheduledAt,
        );
        ids.push(Number(lastInsertRowid));
      }
    }
    return { batchId: Number(batchId), postIds: ids };
  })();
  worker.kick();
  return { ...created, videos, accounts, dryRun: !!dryRun, scheduledAt };
}

/** Starts one feed warm-up session on an account. */
export function createWarmup(account, input) {
  if (!platforms[account.platform].feed) throw bad(`${platforms[account.platform].name} has no short-video feed to warm up on.`);
  const L = worker.WARMUP_LIMITS;
  const minutes = Math.max(0.1, Math.min(L.minutes, Number(input.minutes) || 3));
  const likeChance = Math.max(0, Math.min(L.likeChance, Number(input.likeChance) || 0));
  const maxLikes = Math.max(0, Math.min(L.maxLikes, Math.round(Number(input.maxLikes) || 0)));
  const { lastInsertRowid } = run(
    'INSERT INTO warmups (account_id, minutes, like_chance, max_likes) VALUES (?, ?, ?, ?)', account.id, minutes, likeChance, maxLikes,
  );
  worker.startWarmup(Number(lastInsertRowid));
  return { id: Number(lastInsertRowid), minutes, likeChance, maxLikes };
}

function raise(err) {
  throw err;
}
