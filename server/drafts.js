import { all, get, run } from './db.js';
import { emit } from './events.js';
import { bad } from './auth.js';
import { platforms } from './platforms/index.js';
import * as llm from './llm.js';
import { gather, factsFor } from './insights.js';
import { createCampaign, makeVideo } from './library.js';
import { describeGenerator, generatorOf } from './generator.js';

// Draft campaigns: written by the model from the project's analytics, kept until
// the person launches or removes them. A draft is everything a campaign needs
// (text, format, accounts and a video, picked from the library or made for it),
// so launching one is a single click. Nothing is posted until then.

export const DRAFT_COUNTS = [1, 5, 10];
const KIND = { video: 'video', picture: 'image', text: 'text' };

const writing = new Map();   // projectId -> what is happening, in words
const failures = new Map();  // projectId -> why the last attempt wrote nothing
const notes = new Map();     // draftId -> what the generator last said while making its video
const str = (v, max) => String(v ?? '').replace(/\r/g, '').trim().slice(0, max);
const owner = (projectId) => get('SELECT user_id FROM projects WHERE id = ?', projectId)?.user_id;
const changed = (projectId) => emit(owner(projectId), 'changed', { kind: 'draft', id: 0 });

/** The accounts a draft may go to: connected ones, the test account only when it is all there is. */
function accountsFor(projectId) {
  const connected = all(`SELECT * FROM accounts WHERE project_id = ? AND status = 'connected' ORDER BY platform, id`, projectId);
  const real = connected.filter((a) => a.platform !== 'sandbox');
  return real.length ? real : connected;
}

function publicDraft(d) {
  const ids = JSON.parse(d.account_ids || '[]');
  const accounts = ids.map((id) => get('SELECT id, label, platform, handle, status FROM accounts WHERE id = ? AND project_id = ?', id, d.project_id)).filter(Boolean);
  const video = d.video_id ? get('SELECT id, title, has_thumb, duration FROM videos WHERE id = ?', d.video_id) : null;
  const needsVideo = d.kind !== 'text';
  let waitingOn = null;
  if (!accounts.length) waitingOn = 'None of its accounts are in this project any more. Open it to pick accounts.';
  else if (needsVideo && !video) {
    waitingOn = d.video_status === 'failed' ? `Its video could not be made: ${d.video_error || 'unknown error'}`
      : d.video_status ? 'Its video is being made.' : 'Its video was removed from the library. Open it to pick another.';
  }
  return {
    id: d.id, name: d.name, why: d.why, kind: d.kind, title: d.title, description: d.description, hashtags: d.hashtags,
    videoId: video?.id ?? null, hasThumb: !!video?.has_thumb, videoSeconds: video?.duration ?? null,
    videoStatus: needsVideo && !video ? d.video_status : '', scenes: d.storyboard ? JSON.parse(d.storyboard).scenes.length : 0,
    studio: !!d.studio, videoNote: needsVideo && !video ? notes.get(d.id) || '' : '',
    accounts, ready: !waitingOn, waitingOn, createdAt: d.created_at,
  };
}

export const draftsOf = (projectId) => all('SELECT * FROM drafts WHERE project_id = ? ORDER BY id DESC', projectId).map(publicDraft);
export const draftState = (projectId) => ({ writing: writing.get(projectId) || null, error: failures.get(projectId) || null });

/** Turns one idea from the model into a draft row, or null when no connected account can take it. */
export function shapeDraft(idea, accounts, videos, usedVideos = new Set(), { generator = false } = {}) {
  let kind = KIND[idea?.format] || 'video';
  // What the project's own generator is asked to make: a JSON object, sent by the model as text.
  let studio = null;
  if (generator && idea?.studio) {
    try {
      const parsed = typeof idea.studio === 'string' ? JSON.parse(idea.studio) : idea.studio;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length) studio = parsed;
    } catch {
      // Not JSON: the scenes, if any, are used instead.
    }
  }
  const scenes = (Array.isArray(idea?.scenes) ? idea.scenes : [])
    .map((s) => ({
      kicker: str(s?.kicker, 44), headline: str(s?.headline, 140), body: str(s?.body, 240),
      bullets: (Array.isArray(s?.bullets) ? s.bullets : []).map((b) => str(b, 70)).filter(Boolean).slice(0, 4),
      ...(Number(s?.seconds) > 0 ? { seconds: Number(s.seconds) } : {}),
    }))
    .filter((s) => s.headline).slice(0, 8);
  let video = kind !== 'text' && idea?.videoId != null ? videos.find((v) => v.id === Number(idea.videoId) && !usedVideos.has(v.id)) || null : null;
  // A video or picture with neither a library video nor scenes has nothing to show: it goes out as text.
  if (kind !== 'text' && !video && !scenes.length && !studio) kind = 'text';
  if (kind === 'text' || video) studio = null;
  if (kind === 'text') video = null;

  const takes = (a) => (platforms[a.platform]?.kinds || ['video']).includes(kind);
  const wanted = new Set((Array.isArray(idea?.platforms) ? idea.platforms : []).map((p) => String(p).toLowerCase()));
  let targets = accounts.filter((a) => takes(a) && (!wanted.size || wanted.has(a.platform)));
  if (!targets.length) targets = accounts.filter(takes);
  const title = str(idea?.title, 300);
  const description = str(idea?.description, 5000);
  if (!targets.length || (!title && !description)) return null;
  if (video) usedVideos.add(video.id);
  return {
    name: str(idea?.name, 100) || title.slice(0, 100) || 'Campaign',
    why: str(idea?.why, 600),
    kind,
    videoId: video?.id ?? null,
    title, description,
    hashtags: str(idea?.hashtags, 1000),
    accountIds: targets.map((a) => a.id),
    storyboard: kind !== 'text' && !video && !studio ? { scenes } : null,
    studio,
  };
}

/**
 * Asks the model for `count` campaigns based on the project's analytics and
 * saves them as drafts. Runs in the background; draftState says how far it is.
 */
export function generateDrafts(project, count) {
  if (!DRAFT_COUNTS.includes(count)) throw bad('Choose 1, 5 or 10 campaigns.');
  if (writing.has(project.id)) throw bad('Campaigns are already being written for this project.');
  const accounts = accountsFor(project.id);
  if (!accounts.length) throw bad('Connect at least one account first, so the campaigns have somewhere to go.');
  llm.ready(project.user_id); // no key: say so now, not after the wait

  failures.delete(project.id);
  writing.set(project.id, `Reading the analytics of ${project.name}`);
  changed(project.id);
  (async () => {
    const videos = all(
      `SELECT v.*, (SELECT COUNT(*) FROM posts x WHERE x.video_id = v.id AND x.status = 'published') AS published
       FROM videos v WHERE v.project_id = ? ORDER BY v.id DESC LIMIT 40`, project.id,
    );
    // A project with its own generator says what it can make, and new videos are asked of it.
    let generator = null;
    if (generatorOf(project)) {
      writing.set(project.id, 'Asking the video generator what it can make');
      changed(project.id);
      generator = await describeGenerator(project).catch((err) => {
        throw new Error(`${err.message} Check the generator in the project's settings.`);
      });
    }
    const facts = {
      ...factsFor(project, gather(project.id)),
      ...(generator ? { videoGenerator: generator } : {}),
      connectedAccounts: undefined,
      accounts: accounts.map((a) => ({ platform: a.platform, name: platforms[a.platform].name, takes: (platforms[a.platform].kinds || ['video']).map((k) => ({ video: 'video', image: 'picture', text: 'text' }[k])) })),
      libraryVideos: videos.map((v) => ({ videoId: v.id, title: v.title, text: str(v.description, 300), hashtags: v.hashtags, seconds: v.duration ? Math.round(v.duration) : null, timesPosted: v.published })),
      draftsAlreadyWritten: all('SELECT name FROM drafts WHERE project_id = ?', project.id).map((d) => d.name),
    };
    writing.set(project.id, `Writing ${count === 1 ? 'a campaign' : `${count} campaigns`} from your numbers`);
    changed(project.id);
    const ideas = await llm.writeCampaigns(project.user_id, facts, count, [...new Set(accounts.map((a) => a.platform))]);

    const used = new Set();
    let saved = 0;
    for (const idea of ideas.slice(0, count)) {
      const d = shapeDraft(idea, accounts, videos, used, { generator: !!generator });
      if (!d) continue;
      const { lastInsertRowid } = run(
        `INSERT INTO drafts (project_id, name, why, kind, video_id, title, description, hashtags, account_ids, storyboard, studio, video_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        project.id, d.name, d.why, d.kind, d.videoId, d.title, d.description, d.hashtags, JSON.stringify(d.accountIds),
        d.storyboard ? JSON.stringify(d.storyboard) : null, d.studio ? JSON.stringify(d.studio) : null, d.storyboard || d.studio ? 'waiting' : '',
      );
      saved += 1;
      if (d.storyboard || d.studio) queueVideo(Number(lastInsertRowid));
    }
    if (!saved) failures.set(project.id, 'The model wrote nothing that fits your connected accounts. Try again.');
  })()
    .catch((err) => {
      console.error(`[drafts ${project.id}]`, err.message);
      failures.set(project.id, llm.describe(err));
    })
    .finally(() => {
      writing.delete(project.id);
      changed(project.id);
    });
}

// Videos for drafts are made one at a time, in the order the drafts were written.
let line = Promise.resolve();
function queueVideo(draftId) {
  line = line.then(() => renderFor(draftId)).catch((err) => console.error(`[draft video ${draftId}]`, err.message));
}

async function renderFor(draftId) {
  const d = get('SELECT * FROM drafts WHERE id = ?', draftId);
  if (!d || d.video_status !== 'waiting' || (!d.storyboard && !d.studio)) return;
  const project = get('SELECT * FROM projects WHERE id = ?', d.project_id);
  run(`UPDATE drafts SET video_status = 'rendering', video_error = NULL WHERE id = ?`, d.id);
  changed(d.project_id);
  try {
    const source = d.studio ? { studio: JSON.parse(d.studio) } : JSON.parse(d.storyboard);
    const { video } = await makeVideo(project, { title: d.title || d.name, description: d.description, hashtags: d.hashtags, ...source }, {
      onNote: (line) => {
        notes.set(d.id, line);
        changed(d.project_id);
      },
    });
    // The draft may have been removed while its video was made; the video stays in the library either way.
    run(`UPDATE drafts SET video_id = ?, video_status = 'ready' WHERE id = ?`, video.id, d.id);
  } catch (err) {
    run(`UPDATE drafts SET video_status = 'failed', video_error = ? WHERE id = ?`, String(err.message || err).split('\n')[0].slice(0, 300), d.id);
  }
  notes.delete(d.id);
  changed(d.project_id);
}

/** Makes the draft's video again after a failure. */
export function retryVideo(draft) {
  if ((!draft.storyboard && !draft.studio) || draft.video_id) throw bad('This draft has no video to make.');
  if (draft.video_status === 'waiting' || draft.video_status === 'rendering') return;
  run(`UPDATE drafts SET video_status = 'waiting', video_error = NULL WHERE id = ?`, draft.id);
  queueVideo(draft.id);
  changed(draft.project_id);
}

/** Starts the draft as a real campaign (or a dry run of it) and takes it off the list. */
export async function launchDraft(project, draft, { dryRun = false } = {}) {
  const view = publicDraft(draft);
  if (!view.ready) throw bad(view.waitingOn);
  const out = await createCampaign(project, {
    name: draft.name, videoId: view.videoId, kind: draft.kind,
    title: draft.title, description: draft.description, hashtags: draft.hashtags,
    accountIds: view.accounts.map((a) => a.id), dryRun,
  });
  run('DELETE FROM drafts WHERE id = ?', draft.id);
  changed(project.id);
  return out;
}
