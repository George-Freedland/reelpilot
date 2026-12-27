import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db, get, run } from './db.js';
import { DIRS } from './config.js';
import { bad } from './auth.js';
import { platforms } from './platforms/index.js';
import { compose } from './captions.js';
import { probe, makeThumb, makePicture, picturePath } from './media.js';
import * as worker from './worker.js';
import { generatorOf, runGenerator } from './generator.js';
import { normalizeStoryboard, normalizeStyle, renderVideo } from './studio/render.js';

// Things both the HTTP API and the assistant do to a project: add a video to
// its library, start a campaign, find its video folder.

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

/** The look saved for videos made in this project. */
export const savedStyle = (project) => {
  try {
    return normalizeStyle({ brand: project.name, ...JSON.parse(project.style || '{}') });
  } catch {
    return normalizeStyle({ brand: project.name });
  }
};

/**
 * Renders a storyboard of text scenes into an MP4 in the project's video folder
 * and adds it to the library. `input` has title, description, hashtags, format,
 * scenes, style and audio.
 */
export async function makeVideo(project, input, { signal, onProgress, onNote } = {}) {
  const title = str(input.title, 300);
  if (!title) throw new Error('The video needs a title.');
  const dir = videoFolder(project);
  // A project with its own generator makes the video there when the request is written for it.
  const studio = input.studio && typeof input.studio === 'object' && !Array.isArray(input.studio) && generatorOf(project) ? input.studio : null;
  const storyboard = studio ? null : normalizeStoryboard(input, { style: savedStyle(project), assetsDir: dir });

  const stem = `${new Date().toISOString().slice(0, 10)}-${slugify(title)}`;
  let file = path.join(dir, `${stem}.mp4`);
  for (let n = 2; fs.existsSync(file); n += 1) file = path.join(dir, `${stem}-${n}.mp4`);

  const meta = { title, description: str(input.description), hashtags: str(input.hashtags, 1000) };
  if (studio) await runGenerator(project, { project: project.name, ...meta, studio }, file, { signal, onProgress: onNote });
  else await renderVideo(storyboard, file, { signal, onProgress });
  // The text and what the video was made from travel with the file, so the folder is useful on its own.
  const source = studio ? { studio } : { storyboard: { format: input.format, style: input.style, scenes: input.scenes, audio: input.audio } };
  fs.writeFileSync(file.replace(/\.mp4$/, '.json'), `${JSON.stringify({ ...meta, ...source }, null, 2)}\n`);
  const video = await addVideo(project.id, file, path.basename(file), false, meta);
  return { video, file, storyboard, studio };
}

export const KIND_NAMES = { video: 'video', image: 'picture', text: 'text-only' };
const kindsOf = (platformId) => platforms[platformId]?.kinds || ['video'];

/** The second of a video that a picture is taken from when none is chosen: the same frame as its thumbnail. */
export const defaultPictureAt = (video) => Math.min(1, (video.duration || 2) / 2);

/**
 * Checks and tidies a campaign request without starting anything, so the same
 * rules describe a campaign (for an approval card) and start it.
 *
 * A campaign has one thing to say: a video from the library (optional) and
 * text. Each chosen account gets it as a video, as a picture taken from the
 * video, or as text only.
 */
export function planCampaign(project, input) {
  const video = input.videoId
    ? get('SELECT * FROM videos WHERE id = ? AND project_id = ?', Number(input.videoId), project.id)
      || raise(bad(`Video ${input.videoId} is not in the project "${project.name}".`))
    : null;

  // Text typed for the campaign wins; a field left out comes from the video.
  const pick = (key, max) => (input[key] === undefined || input[key] === null ? (video?.[key] || '') : str(input[key], max));
  const text = { title: pick('title', 300), description: pick('description'), hashtags: pick('hashtags', 1000) };
  const sameAsVideo = !!video && ['title', 'description', 'hashtags'].every((k) => text[k] === (video[k] || ''));

  const fallback = ['video', 'image', 'text'].includes(input.kind) ? input.kind : video ? 'video' : 'text';
  const accountOf = (id) => get('SELECT * FROM accounts WHERE id = ? AND project_id = ?', Number(id), project.id)
    || raise(bad(`Account ${id} is not in the project "${project.name}".`));
  let targets;
  if (input.targets?.length) {
    targets = input.targets.map((t) => ({ account: accountOf(t.accountId), kind: ['video', 'image', 'text'].includes(t.kind) ? t.kind : fallback, warmup: t.warmup }));
  } else if (input.accountIds?.length) {
    targets = [...new Set(input.accountIds.map(Number))].map((id) => ({ account: accountOf(id), kind: fallback }));
  } else if (input.allConnected) {
    // "Everywhere" means every connected account that can take this kind of post.
    targets = db.prepare(`SELECT * FROM accounts WHERE project_id = ? AND status = 'connected' ORDER BY platform, id`).all(project.id)
      .filter((a) => kindsOf(a.platform).includes(fallback)).map((account) => ({ account, kind: fallback }));
    if (!targets.length) throw bad(`No connected account in "${project.name}" can take a ${KIND_NAMES[fallback]} post.`);
  } else {
    throw bad('Pick at least one account.');
  }
  const seen = new Set();
  for (const { account, kind } of targets) {
    if (seen.has(account.id)) throw bad(`${account.label} is listed twice.`);
    seen.add(account.id);
    if (!kindsOf(account.platform).includes(kind)) throw bad(`${platforms[account.platform].name} cannot take a ${KIND_NAMES[kind]} post.`);
    if (kind !== 'text' && !video) throw bad(`Pick a video to send a ${KIND_NAMES[kind]} post.`);
  }
  if (!video && !text.title && !text.description) throw bad('Write the text of the post.');
  if (targets.some((t) => t.kind === 'text') && !text.title && !text.description) throw bad('A text-only post needs some text.');

  let pictureAt = null;
  if (targets.some((t) => t.kind === 'image')) {
    const asked = Number(input.pictureAt);
    pictureAt = Number.isFinite(asked) && input.pictureAt !== '' && input.pictureAt !== null && input.pictureAt !== undefined
      ? Math.max(0, Math.min(asked, Math.max(0, (video.duration || asked) - 0.05)))
      : defaultPictureAt(video);
  }

  // Warm-up: watch the account's feed for a few minutes before its post goes out.
  // With targets, each account says for itself; otherwise every account with a feed gets one.
  const asked = Number(input.warmupMinutes);
  const warmupMinutes = Number.isFinite(asked) && asked > 0 ? Math.min(asked, worker.WARMUP_LIMITS.minutes) : 0;
  const warmupLikes = input.warmupLikes === false || input.warmupLikes === 0 ? 0
    : Math.max(0, Math.min(Number.isFinite(Number(input.warmupLikes)) && input.warmupLikes !== true && input.warmupLikes != null ? Math.round(Number(input.warmupLikes)) : 3, worker.WARMUP_LIMITS.likes));
  for (const t of targets) {
    const wants = t.warmup === undefined || t.warmup === null ? !input.targets?.length : !!t.warmup;
    t.warmupMinutes = warmupMinutes && wants && platforms[t.account.platform].feed ? warmupMinutes : 0;
  }
  // Comments during the warm-up are off unless asked for: a few at most, from the person's own lines or written per clip.
  const warmupComments = warmupMinutes ? Math.max(0, Math.min(Math.round(Number(input.warmupComments)) || 0, worker.WARMUP_LIMITS.comments)) : 0;
  const commentLines = warmupComments
    ? [...new Set(str(input.commentLines, 2000).split('\n').map((l) => l.replace(/\s+/g, ' ').trim().slice(0, 150)).filter(Boolean))].slice(0, 20).join('\n')
    : '';

  const dryRun = input.dryRun ? 1 : 0;
  let scheduledAt = null;
  if (input.scheduledAt) {
    const when = new Date(input.scheduledAt);
    if (Number.isNaN(when.getTime())) throw bad('The scheduled time is not a valid date.');
    if (when.getTime() > Date.now()) scheduledAt = when.toISOString();
  }
  const firstWords = (text.description.split('\n')[0] || '').split(/\s+/).slice(0, 8).join(' ');
  const name = str(input.name, 100) || text.title.slice(0, 100) || prettyName(video?.original_name || '') || firstWords.slice(0, 100) || 'Campaign';
  // Text written for one platform on the video still applies while the campaign uses the video's own text.
  const source = { ...text, original_name: video?.original_name, overrides: sameAsVideo ? video.overrides : '{}' };
  const posts = targets.map(({ account, kind, warmupMinutes: minutes }) => ({ account, kind, warmupMinutes: minutes, ...compose(account.platform, source) }));
  return { video, text, targets, posts, pictureAt, dryRun, scheduledAt, name, warmupLikes, warmupComments, commentLines };
}

/** Starts a campaign: one post per chosen account, then wakes the worker. */
export async function createCampaign(project, input) {
  const plan = planCampaign(project, input);
  const { video, text, posts, pictureAt, dryRun, scheduledAt, name, warmupLikes, warmupComments, commentLines } = plan;
  if (video && posts.some((p) => p.kind !== 'text') && !fs.existsSync(video.file_path)) throw bad(`The video file is missing: ${video.file_path}`);

  // The picture is made first, so a campaign never starts with a post it cannot send.
  let draft = null;
  if (pictureAt !== null) {
    draft = path.join(DIRS.pictures, `draft-${process.pid}-${Date.now()}.jpg`);
    if (!(await makePicture(video.file_path, pictureAt, draft))) {
      throw bad('Could not take a picture from the video. Check that ffmpeg is installed and the video plays.');
    }
  }

  const created = db.transaction(() => {
    const { lastInsertRowid: campaignId } = run(
      `INSERT INTO campaigns (project_id, name, video_id, title, description, hashtags, picture_at, has_picture, dry_run, scheduled_at, comment_lines)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      project.id, name, video?.id ?? null, text.title, text.description, text.hashtags, pictureAt, draft ? 1 : 0, dryRun, scheduledAt, commentLines || null,
    );
    const ids = posts.map((p) => Number(run(
      `INSERT INTO posts (campaign_id, project_id, video_id, account_id, platform, kind, title, caption, dry_run, scheduled_at, warmup_minutes, warmup_likes, warmup_comments)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      campaignId, project.id, p.kind === 'text' ? null : video.id, p.account.id, p.account.platform, p.kind, p.title, p.caption, dryRun, scheduledAt,
      p.warmupMinutes, p.warmupMinutes ? warmupLikes : 0, p.warmupMinutes && platforms[p.account.platform].feed?.comment ? warmupComments : 0,
    ).lastInsertRowid));
    return { campaignId: Number(campaignId), postIds: ids };
  })();
  if (draft) fs.renameSync(draft, picturePath(created.campaignId));
  worker.kick();
  return { ...created, ...plan, dryRun: !!dryRun };
}

function raise(err) {
  throw err;
}
