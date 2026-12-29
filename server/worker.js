import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, now } from './db.js';
import { DIRS, OPTIONS, BASE_URL } from './config.js';
import { picturePath } from './media.js';
import { emit } from './events.js';
import { withBrowser, closeBrowser, removeProfile } from './browser/manager.js';
import { Flow } from './browser/flow.js';
import { platforms, isSignedIn } from './platforms/index.js';
import { clean, hasAnyMetric } from './platforms/util.js';
import * as llm from './llm.js';
import { makeSelectorHelper, extractMetrics } from './llm.js';
import { refreshSuggestions } from './insights.js';

// The worker owns everything that drives a browser: connecting accounts,
// warming up on the feed, posting and reading analytics. One account never has two
// things happening at once (withBrowser serialises per account).

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => min + Math.random() * (max - min);

class NeedsLogin extends Error {}
class Canceled extends Error {}

const active = new Map(); // postId -> { cancel: boolean }
const busyAccounts = new Set();
const cooldownUntil = new Map(); // accountId -> timestamp
export const connecting = new Map(); // accountId -> token of its open sign-in window

const ownerOfProject = (projectId) => get('SELECT user_id FROM projects WHERE id = ?', projectId)?.user_id;
const ownerOfAccount = (accountId) => get(
  'SELECT p.user_id FROM accounts a JOIN projects p ON p.id = a.project_id WHERE a.id = ?', accountId,
)?.user_id;

export const shotPath = (postId) => path.join(DIRS.shots, `post-${postId}.png`);

function logPost(postId, message, level = 'info') {
  run('INSERT INTO post_logs (post_id, level, message) VALUES (?, ?, ?)', postId, level, message);
}

function updatePost(post, fields) {
  const keys = Object.keys(fields);
  run(`UPDATE posts SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map((k) => fields[k]), post.id);
  emit(post.user_id, 'changed', { kind: 'post', id: post.id });
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

/**
 * Opens the account's own Chrome window on the platform's sign-in page and
 * waits for the person to sign in. Nothing is typed for them.
 */
export function connectAccount(account) {
  if (connecting.has(account.id)) return;
  const userId = ownerOfAccount(account.id);
  const platform = platforms[account.platform];
  // The token lets a newer sign-in window for the same account take over
  // without the older one's clean-up clearing its "waiting" state.
  const token = Symbol('connect');
  connecting.set(account.id, token);
  emit(userId, 'changed', { kind: 'account', id: account.id });

  withBrowser(account.id, { headless: false, url: platform.loginUrl }, async (session) => {
    // A second tab names the account, so several sign-in windows open at once
    // (two Instagram accounts, say) can be told apart from the tab strip.
    const loginPage = session.context.pages()[0];
    const nameTab = await session.context.newPage().catch(() => null);
    if (nameTab) {
      const query = new URLSearchParams({ name: account.label, platform: platform.name });
      await nameTab.goto(`${BASE_URL}/account-window?${query}`).catch(() => {});
      await loginPage?.bringToFront().catch(() => {});
    }
    const deadline = Date.now() + 15 * 60e3;
    while (Date.now() < deadline && !session.closed && connecting.get(account.id) === token) {
      if (session.context.pages().length === 0) break; // the person closed the window
      if (await isSignedIn(session.context, platform).catch(() => false)) {
        await sleep(2500); // let the site finish its post-login redirects
        const page = await session.page();
        const handle = await platform.detectHandle(page).catch(() => null);
        run(
          `UPDATE accounts SET status = 'connected', handle = COALESCE(?, handle), last_checked_at = ? WHERE id = ?`,
          handle, now(), account.id,
        );
        return;
      }
      await sleep(1500);
    }
  })
    .catch((err) => console.error(`[connect ${account.id}]`, err.message))
    .finally(() => {
      if (connecting.get(account.id) === token) connecting.delete(account.id);
      emit(userId, 'changed', { kind: 'account', id: account.id });
      // The account was added with "include existing posts": read them in now that it is signed in.
      const fresh = get('SELECT * FROM accounts WHERE id = ?', account.id);
      if (fresh?.status === 'connected' && fresh.import_existing && !fresh.imported_at) importExisting(fresh);
    });
}

/**
 * Forgets the saved sign-in for one account (its Chrome profile only; nothing
 * changes on the platform) and opens a fresh sign-in window. For when the
 * window was signed in to the wrong account.
 */
export async function reconnectAccount(account) {
  await cancelConnect(account.id);
  removeProfile(account.id);
  run(`UPDATE accounts SET status = 'new', handle = NULL, last_checked_at = NULL WHERE id = ?`, account.id);
  connectAccount(account);
}

export function cancelConnect(accountId) {
  connecting.delete(accountId);
  return closeBrowser(accountId);
}

/** Re-checks the saved sign-in without showing a window. */
export async function checkAccount(account) {
  const platform = platforms[account.platform];
  const ok = await withBrowser(account.id, { headless: true }, (session) => isSignedIn(session.context, platform));
  run('UPDATE accounts SET status = ?, last_checked_at = ? WHERE id = ?', ok ? 'connected' : 'needs_login', now(), account.id);
  emit(ownerOfAccount(account.id), 'changed', { kind: 'account', id: account.id });
  return ok;
}

// ---------------------------------------------------------------------------
// Posts that were already on the account
// ---------------------------------------------------------------------------

export const IMPORT_LIMIT = 30;
export const importing = new Map(); // accountId -> what is happening, in words
export const importNotes = new Map(); // accountId -> how the last read ended, when there is something to say

/** The hidden campaign that holds one account's earlier posts. */
function earlierCampaign(account) {
  const found = get('SELECT id FROM campaigns WHERE imported = 1 AND account_id = ?', account.id);
  if (found) return found.id;
  return Number(run(
    'INSERT INTO campaigns (project_id, name, imported, account_id) VALUES (?, ?, 1, ?)',
    account.project_id, `Earlier posts on ${platforms[account.platform].name}`, account.id,
  ).lastInsertRowid);
}

/**
 * Reads the posts already on an account's profile (the newest `limit`), adds the
 * ones ReelPilot does not know yet, and reads their numbers. Runs in the
 * background; `importing` says how far it is. Nothing is changed on the platform.
 */
export function importExisting(account, { limit = IMPORT_LIMIT } = {}) {
  const platform = platforms[account.platform];
  if (!platform?.existing || importing.has(account.id) || connecting.has(account.id)) return false;
  const userId = ownerOfAccount(account.id);
  const say = (text) => {
    importing.set(account.id, text);
    emit(userId, 'changed', { kind: 'account', id: account.id });
  };
  importNotes.delete(account.id);
  say('Looking at the profile');
  (async () => {
    const items = await withBrowser(account.id, { headless: OPTIONS.headlessMetrics && !platform.needsWindow }, async (session) => {
      if (!(await isSignedIn(session.context, platform))) throw new NeedsLogin();
      const page = await session.page();
      if (!account.handle && platform.detectHandle) {
        const handle = await platform.detectHandle(page).catch(() => null);
        if (handle) {
          account.handle = handle;
          run('UPDATE accounts SET handle = ? WHERE id = ?', handle, account.id);
        }
      }
      return platform.existing(page, account, { limit });
    });
    if (!get('SELECT 1 FROM accounts WHERE id = ?', account.id)) return; // removed meanwhile
    const known = new Set(all('SELECT post_url FROM posts WHERE account_id = ? AND post_url IS NOT NULL', account.id).map((r) => platform.postKey(r.post_url)));
    const fresh = items.filter((item) => item.url && !known.has(item.key));
    if (!items.length) importNotes.set(account.id, `No posts were found on this ${platform.name} profile.`);
    else if (!fresh.length) importNotes.set(account.id, 'No newer posts were found.');
    const ids = [];
    if (fresh.length) {
      const campaignId = earlierCampaign(account);
      for (const item of fresh) {
        ids.push(Number(run(
          `INSERT INTO posts (campaign_id, project_id, account_id, platform, kind, title, status, post_url, finished_at)
           VALUES (?, ?, ?, ?, ?, ?, 'published', ?, ?)`,
          campaignId, account.project_id, account.id, account.platform, item.kind || 'video', item.title || '', item.url, item.postedAt || null,
        ).lastInsertRowid));
      }
    }
    run('UPDATE accounts SET imported_at = ? WHERE id = ?', now(), account.id);
    let read = 0;
    if (ids.length) say(`Reading numbers: 0 of ${ids.length}`);
    await refreshMetrics(ids, { onEach: () => say(`Reading numbers: ${read += 1} of ${ids.length}`) });
  })()
    .catch((err) => {
      if (err instanceof NeedsLogin) {
        run(`UPDATE accounts SET status = 'needs_login' WHERE id = ?`, account.id);
      } else {
        console.error(`[import ${account.id}]`, err.message);
        importNotes.set(account.id, `The existing posts could not be read: ${String(err.message).split('\n')[0].slice(0, 160)}`);
      }
    })
    .finally(() => {
      importing.delete(account.id);
      emit(userId, 'changed', { kind: 'account', id: account.id });
      emit(userId, 'changed', { kind: 'metrics', id: 0 });
    });
  return true;
}

// ---------------------------------------------------------------------------
// Feed warm-up
// ---------------------------------------------------------------------------

export const WARMUP_LIMITS = { minutes: 15, likes: 5, comments: 3 };

/**
 * Watches the platform's short-video feed the way a person would before
 * posting: stay on a clip, sometimes like it, move to the next one. When the
 * campaign asks for comments it also leaves a few, spread over the warm-up, each
 * one a line the person wrote or one written for that clip. It never follows or messages.
 */
async function browseFeed(page, platform, { minutes, maxLikes, maxComments = 0, commentFor, onComment }, onTick, shouldStop) {
  const feed = platform.feed;
  const [minDwell, maxDwell] = platform.id === 'sandbox' ? [250, 600] : [4000, 17000];
  await page.goto(feed.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(platform.id === 'sandbox' ? 300 : 4000);
  const end = Date.now() + minutes * 60e3;
  let watched = 0;
  let liked = 0;
  let commented = 0;
  let blocked = '';
  while (Date.now() < end && !shouldStop()) {
    await sleep(Math.min(rand(minDwell, maxDwell), Math.max(0, end - Date.now())));
    if (shouldStop()) break;
    // A platform that asks for a person (a puzzle, a check) ends the warm-up; nothing is clicked past it.
    blocked = feed.blocked ? await Promise.resolve(feed.blocked(page)).catch(() => '') : '';
    if (blocked) break;
    watched += 1;
    if (liked < maxLikes && Math.random() < 0.25) {
      if (await Promise.resolve(feed.like(page)).catch(() => false)) liked += 1;
      await sleep(rand(300, 900));
    }
    // At most one comment every third clip, so they are spread out.
    if (commented < maxComments && feed.comment && commentFor && watched % 3 === 2) {
      const about = feed.caption ? await Promise.resolve(feed.caption(page)).catch(() => '') : '';
      const text = await commentFor(about).catch(() => '');
      if (text && await Promise.resolve(feed.comment(page, text)).catch(() => false)) {
        commented += 1;
        onComment?.(text, about);
      }
      await sleep(rand(500, 1200));
    }
    await Promise.resolve(feed.next(page)).catch(() => {});
    onTick({ watched, liked, commented, left: Math.max(0, end - Date.now()) });
  }
  return { watched, liked, commented, blocked };
}

// ---------------------------------------------------------------------------
// Posting
// ---------------------------------------------------------------------------

async function runPost(post) {
  const account = get('SELECT * FROM accounts WHERE id = ?', post.account_id);
  const video = post.video_id ? get('SELECT * FROM videos WHERE id = ?', post.video_id) : null;
  const platform = platforms[post.platform];
  const kind = post.kind || 'video';
  const what = { video: 'video', image: 'picture', text: 'text' }[kind];
  const state = active.get(post.id);
  const log = (message, level) => logPost(post.id, message, level);
  const progress = (message) => updatePost(post, { progress: message });
  let flow = null;

  updatePost(post, {
    status: 'uploading',
    progress: 'Opening the browser',
    started_at: now(),
    finished_at: null,
    error: null,
    has_shot: 0,
    attempts: post.attempts + 1,
  });
  log(`Starting ${post.dry_run ? 'dry run of' : 'to post'} a ${what} post on ${platform.name} (${account.label}).`);

  try {
    if (!platform) throw new Error(`Unknown platform "${post.platform}".`);
    if (!(platform.kinds || ['video']).includes(kind)) throw new Error(`${platform.name} cannot take a ${what} post.`);
    if (kind === 'video' && !video) throw new Error('The video of this post was removed from the library.');
    if (kind === 'video' && !fs.existsSync(video.file_path)) throw new Error(`The video file is missing: ${video.file_path}`);
    const image = kind === 'image' ? picturePath(post.campaign_id) : null;
    if (image && !fs.existsSync(image)) throw new Error('The picture for this post is missing.');

    const result = await withBrowser(account.id, { headless: OPTIONS.headlessUploads }, async (session) => {
      if (state.cancel) throw new Canceled();
      if (!(await isSignedIn(session.context, platform))) throw new NeedsLogin();
      const page = await session.page();
      try {
        // The handle is how a new post is found again afterwards. If it could not be
        // read when the account was connected, read it now that a window is open.
        if (!account.handle && platform.detectHandle) {
          const handle = await platform.detectHandle(page).catch(() => null);
          if (handle) {
            account.handle = handle;
            run('UPDATE accounts SET handle = ? WHERE id = ?', handle, account.id);
            emit(post.user_id, 'changed', { kind: 'account', id: account.id });
            log(`Found the account's handle: ${handle}.`);
          }
        }

        // Warm-up: watch the feed for a few minutes first. A dry run skips it, and a
        // retry does not repeat one that finished in the last half hour.
        const warmedAt = post.warmup_done_at ? new Date(post.warmup_done_at).getTime() : 0;
        if (post.warmup_minutes > 0 && platform.feed && !post.dry_run && Date.now() - warmedAt > 30 * 60e3) {
          log(`Warming up on the ${platform.feed.name} for ${post.warmup_minutes} min.`);
          progress(`Warming up on the ${platform.feed.name}`);
          // Comments are opt-in per campaign: the person's own lines first, otherwise one written for the clip.
          const wantComments = platform.feed.comment ? post.warmup_comments : 0;
          const lines = String(get('SELECT comment_lines FROM campaigns WHERE id = ?', post.campaign_id)?.comment_lines || '').split('\n').map((l) => l.trim()).filter(Boolean);
          const brand = get('SELECT name FROM projects WHERE id = ?', post.project_id)?.name || '';
          let saidWhy = false;
          const commentFor = async (about) => {
            if (lines.length) return lines.splice(Math.floor(Math.random() * lines.length), 1)[0];
            if (!about) return '';
            try {
              return await llm.writeComment(post.user_id, { platform: platform.name, clip: about, brand });
            } catch (err) {
              if (!saidWhy) log(`No comment was written: ${llm.describe(err)}`, 'warn');
              saidWhy = true;
              return '';
            }
          };
          const done = await browseFeed(page, platform, {
            minutes: post.warmup_minutes, maxLikes: post.warmup_likes, maxComments: wantComments, commentFor,
            onComment: (text, about) => log(`Commented${about ? ` on "${about.slice(0, 70)}"` : ''}: ${text}`),
          },
            ({ watched, liked, commented, left }) => {
              run('UPDATE posts SET warmup_watched = ?, warmup_liked = ?, warmup_commented = ? WHERE id = ?', watched, liked, commented, post.id);
              progress(`Warming up on the ${platform.feed.name}: ${watched} watched${liked ? `, ${liked} liked` : ''}${commented ? `, ${commented} commented` : ''}, ${Math.ceil(left / 60e3)} min left`);
            },
            () => state.cancel || session.closed);
          if (state.cancel) throw new Canceled();
          run('UPDATE posts SET warmup_watched = ?, warmup_liked = ?, warmup_commented = ?, warmup_done_at = ? WHERE id = ?', done.watched, done.liked, done.commented, now(), post.id);
          if (done.blocked) log(`The warm-up stopped early. ${done.blocked}`, 'warn');
          log(`Warm-up done: watched ${done.watched}, liked ${done.liked}${wantComments ? `, commented ${done.commented}` : ''}.`);
        } else if (post.warmup_minutes > 0 && platform.feed && post.dry_run) {
          log('Dry run: the warm-up is skipped. It runs when the post goes out for real.');
        }

        progress('Opening the upload page');
        flow = new Flow({
          page,
          platform: platform.id,
          log,
          progress,
          ai: makeSelectorHelper(post.user_id, platform.name),
          dryRun: !!post.dry_run,
        });
        flow.snap = (label) => page.screenshot({ path: shotPath(post.id).replace(/\.png$/, `-${label}.png`) }).then(() => {}, () => {});
        const outcome = await platform.upload(flow, {
          kind,
          video,
          image: image ? { file_path: image, size: fs.statSync(image).size } : null,
          account,
          text: { title: post.title, caption: post.caption },
        });
        if (post.dry_run) {
          // A picture of the page as it stood before the final click: what would have been posted.
          await page.waitForTimeout(600);
          const saved = await page.screenshot({ path: shotPath(post.id) }).then(() => true).catch(() => false);
          if (saved) run('UPDATE posts SET has_shot = 1 WHERE id = ?', post.id);
        }
        return outcome;
      } catch (err) {
        // Keep a picture of where it stopped; it is the fastest way to see why.
        if (!(err instanceof Canceled) && !state.cancel) {
          const saved = await page.screenshot({ path: shotPath(post.id) }).then(() => true).catch(() => false);
          if (saved) run('UPDATE posts SET has_shot = 1 WHERE id = ?', post.id);
        }
        throw err;
      }
    });

    if (post.dry_run) {
      log('Dry run finished: every step up to the final click worked.');
      updatePost(post, { status: 'dry_run_ok', progress: '', finished_at: now(), ai_calls: flow?.aiCalls || 0 });
    } else {
      log(result.url ? `Published: ${result.url}` : 'Published. The link could not be read back automatically; paste it in to track analytics.');
      updatePost(post, {
        status: 'published', progress: '', post_url: result.url || null, finished_at: now(), ai_calls: flow?.aiCalls || 0,
      });
    }
  } catch (err) {
    const afterPublish = !!flow?.publishClicked;
    let status = 'failed';
    // Browser errors come with a long trace. The first line says what happened;
    // the rest goes to the step log for whoever wants to dig.
    const [firstLine, ...trace] = String(err.message || err).split('\n');
    let message = firstLine.replace(/^\w+\.\w+: /, '').replace(/^Timeout (\d+)ms exceeded\.?$/, 'A step on the page did not respond in time.');
    if (trace.length) log(trace.join('\n').slice(0, 3000), 'detail');
    if (err instanceof NeedsLogin) {
      status = 'needs_login';
      message = `${account.label} is signed out of ${platform.name}. Connect it again, then retry.`;
      run(`UPDATE accounts SET status = 'needs_login' WHERE id = ?`, account.id);
      emit(post.user_id, 'changed', { kind: 'account', id: account.id });
    } else if (err instanceof Canceled || state.cancel) {
      status = afterPublish ? 'unconfirmed' : 'canceled';
      message = afterPublish ? 'Canceled after the post button was clicked. Check the account before retrying.' : null;
    } else if (afterPublish) {
      // The final click happened, so the post may exist. Retrying blindly could post twice.
      status = 'unconfirmed';
      message = err.plain ? err.message : `The post button was clicked but the confirmation never showed (${err.message}). Check the account before retrying.`;
    }
    if (message) log(message, 'error');
    // A platform that accepted the post gives its link even when it is not showing yet.
    const link = afterPublish && typeof err.url === 'string' ? { post_url: err.url } : {};
    updatePost(post, { status, progress: '', error: message, finished_at: now(), ai_calls: flow?.aiCalls || 0, ...link });
  }
}

function tick() {
  const due = all(
    `SELECT p.*, pr.user_id FROM posts p JOIN projects pr ON pr.id = p.project_id
     WHERE p.status = 'queued' AND (p.scheduled_at IS NULL OR p.scheduled_at <= ?) ORDER BY p.id`,
    now(),
  );
  for (const post of due) {
    if (busyAccounts.size >= OPTIONS.concurrency) break;
    if (busyAccounts.has(post.account_id) || connecting.has(post.account_id)) continue;
    if ((cooldownUntil.get(post.account_id) || 0) > Date.now()) continue;
    busyAccounts.add(post.account_id);
    active.set(post.id, { cancel: false });
    runPost(post)
      .catch((err) => console.error(`[post ${post.id}]`, err))
      .finally(() => {
        active.delete(post.id);
        busyAccounts.delete(post.account_id);
        if (post.platform !== 'sandbox') cooldownUntil.set(post.account_id, Date.now() + OPTIONS.spacingSeconds * 1000);
        setImmediate(tick);
      });
  }
}

export const kick = () => setImmediate(tick);

export async function cancelPost(postId) {
  const post = get('SELECT * FROM posts WHERE id = ?', postId);
  const state = active.get(postId);
  if (state) {
    state.cancel = true;
    await closeBrowser(post.account_id); // interrupts whatever step is waiting
    return;
  }
  if (post.status === 'queued') {
    run(`UPDATE posts SET status = 'canceled', finished_at = ? WHERE id = ?`, now(), postId);
    emit(ownerOfProject(post.project_id), 'changed', { kind: 'post', id: postId });
  }
}

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

const refreshing = new Set(); // postIds

const COMMENTS_PER_POST = 50;

/**
 * Keeps the comments read for a post. `total` is the platform's own count. Ones that
 * are gone are dropped only when that count shows the reading was complete.
 */
export function saveComments(postId, rows, total) {
  for (const c of rows) {
    run(
      `INSERT INTO post_comments (post_id, key, author, text, likes, replies, posted_at, first_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (post_id, key) DO UPDATE SET author = excluded.author, text = excluded.text, likes = excluded.likes,
         replies = excluded.replies, posted_at = COALESCE(post_comments.posted_at, excluded.posted_at)`,
      postId, c.key, c.author, c.text, c.likes, c.replies, c.postedAt, now(),
    );
  }
  if (Number.isFinite(total) && rows.length >= total) {
    const keep = new Set(rows.map((c) => c.key));
    for (const c of all('SELECT id, key FROM post_comments WHERE post_id = ?', postId)) if (!keep.has(c.key)) run('DELETE FROM post_comments WHERE id = ?', c.id);
  }
}

async function readComments(platform, page, post, total) {
  if (!platform.comments) return;
  // Nothing to open the comments for.
  if (total === 0) return saveComments(post.id, [], 0);
  const rows = await platform.comments(page, post, { limit: COMMENTS_PER_POST });
  if (rows) saveComments(post.id, rows, total);
  else if (total) console.warn(`[comments ${post.id}] ${platform.name} shows ${total}, but none could be read.`);
}

/** Reads fresh numbers for the given posts, one browser per account. */
export async function refreshMetrics(postIds, { onEach } = {}) {
  const posts = postIds
    .map((id) => get(
      `SELECT p.*, pr.user_id FROM posts p JOIN projects pr ON pr.id = p.project_id
       WHERE p.id = ? AND p.status = 'published' AND p.post_url IS NOT NULL`, id,
    ))
    .filter((p) => p && !refreshing.has(p.id));
  const byAccount = new Map();
  for (const p of posts) {
    refreshing.add(p.id);
    if (!byAccount.has(p.account_id)) byAccount.set(p.account_id, []);
    byAccount.get(p.account_id).push(p);
  }

  await Promise.all([...byAccount].map(([accountId, group]) =>
    // Some sites will not load in a hidden browser; those get a normal window.
    withBrowser(accountId, { headless: OPTIONS.headlessMetrics && !platforms[group[0].platform].needsWindow }, async (session) => {
      const page = await session.page();
      const account = get('SELECT * FROM accounts WHERE id = ?', accountId);
      for (const post of group) {
        const platform = platforms[post.platform];
        let metrics = null;
        let source = 'page';
        try {
          const raw = await platform.metrics(page, post, account);
          // A post that was on the account before ReelPilot gets its date from its own page when the profile did not show one.
          if (raw?.postedAt && !post.finished_at) run('UPDATE posts SET finished_at = ? WHERE id = ?', raw.postedAt, post.id);
          metrics = clean(raw);
          if (!hasAnyMetric(metrics)) {
            // The scripted reader found nothing; let the model read the page text if AI is on.
            const user = get('SELECT ai_enabled FROM users WHERE id = ?', post.user_id);
            if (user?.ai_enabled) {
              const text = (await page.evaluate(() => document.body.innerText)).replace(/\n{2,}/g, '\n').slice(0, 6000);
              metrics = clean(await extractMetrics(post.user_id, platform.name, text));
              source = 'ai';
            }
          }
        } catch (err) {
          console.error(`[metrics ${post.id}]`, err.message);
        }
        if (hasAnyMetric(metrics)) {
          run(
            'INSERT INTO metrics (post_id, views, likes, comments, shares, saves, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
            post.id, metrics.views, metrics.likes, metrics.comments, metrics.shares, metrics.saves, source,
          );
          await readComments(platform, page, post, metrics.comments).catch((err) => console.error(`[comments ${post.id}]`, err.message));
        }
        run('UPDATE posts SET metrics_checked_at = ?, comments_checked_at = ? WHERE id = ?', now(), now(), post.id);
        emit(post.user_id, 'changed', { kind: 'metrics', id: post.id });
        onEach?.(post);
      }
    }).catch((err) => console.error(`[metrics account ${accountId}]`, err.message))
      .finally(() => group.forEach((p) => refreshing.delete(p.id)))));

  // Fresh numbers, fresh suggestions (worked out from the numbers; no model is asked here).
  for (const projectId of new Set(posts.map((p) => p.project_id))) {
    await refreshSuggestions(projectId).catch((err) => console.error(`[suggestions ${projectId}]`, err.message));
    emit(ownerOfProject(projectId), 'changed', { kind: 'metrics', id: 0 });
  }
}

export const METRICS_INTERVALS = [0, 1, 12, 24];
export const EARLIER_EVERY_DAYS = 7;

/** When analytics were last collected for this person, and when they are next due. */
export function metricsSchedule(userId) {
  const u = get('SELECT metrics_every_hours AS everyHours, metrics_ran_at AS ranAt FROM users WHERE id = ?', userId);
  // Never collected yet: the first run is due straight away.
  const nextAt = u.everyHours ? new Date(u.ranAt ? new Date(u.ranAt).getTime() + u.everyHours * 3.6e6 : Date.now()).toISOString() : null;
  return { everyHours: u.everyHours, ranAt: u.ranAt, nextAt, running: refreshing.size > 0 };
}

/** Collects analytics now for every published post of one person. */
export function collectMetrics(userId, projectId = null) {
  // Posts from before ReelPilot change slowly, so they are read again once a week, not on every run.
  // One whose comments were never looked at is read straight away.
  const weekAgo = new Date(Date.now() - EARLIER_EVERY_DAYS * 86.4e6).toISOString();
  const ids = all(
    `SELECT p.id FROM posts p JOIN projects pr ON pr.id = p.project_id JOIN campaigns c ON c.id = p.campaign_id
     WHERE pr.user_id = ? AND p.status = 'published' AND p.post_url IS NOT NULL
       AND (c.imported = 0 OR p.metrics_checked_at IS NULL OR p.comments_checked_at IS NULL OR p.metrics_checked_at < ?) ${projectId ? 'AND p.project_id = ?' : ''}`,
    ...(projectId ? [userId, weekAgo, projectId] : [userId, weekAgo]),
  ).map((r) => r.id);
  if (!projectId) run('UPDATE users SET metrics_ran_at = ? WHERE id = ?', now(), userId);
  emit(userId, 'changed', { kind: 'metrics', id: 0 });
  refreshMetrics(ids).catch((err) => console.error('[metrics]', err.message))
    // The same job then works out what to post next from the fresh numbers.
    .then(() => suggestFor(userId, projectId))
    .finally(() => emit(userId, 'changed', { kind: 'metrics', id: 0 }));
  return ids.length;
}

async function suggestFor(userId, projectId = null) {
  const projects = projectId ? [{ id: projectId }] : all('SELECT id FROM projects WHERE user_id = ?', userId);
  for (const p of projects) {
    await refreshSuggestions(p.id, { ai: true }).catch((err) => console.error(`[suggestions ${p.id}]`, err.message));
  }
}

/** Runs each person's analytics on the schedule they chose (never, or every 1, 12 or 24 hours). */
function metricsTick() {
  for (const u of all('SELECT id, metrics_every_hours AS everyHours, metrics_ran_at AS ranAt FROM users WHERE metrics_every_hours > 0')) {
    const due = !u.ranAt || Date.now() - new Date(u.ranAt).getTime() >= u.everyHours * 3.6e6;
    if (due) collectMetrics(u.id);
  }
  // A new post gets its first reading a few minutes after it goes up, whatever the interval.
  const fresh = all(
    `SELECT p.id FROM posts p JOIN projects pr ON pr.id = p.project_id JOIN users u ON u.id = pr.user_id
     WHERE u.metrics_every_hours > 0 AND p.status = 'published' AND p.post_url IS NOT NULL
       AND p.metrics_checked_at IS NULL AND p.finished_at <= ?`, new Date(Date.now() - 5 * 60e3).toISOString(),
  ).map((r) => r.id).filter((id) => !refreshing.has(id));
  if (fresh.length) refreshMetrics(fresh).catch((err) => console.error('[metrics]', err.message));
}

export function startWorker() {
  setInterval(tick, 3000).unref();
  setInterval(metricsTick, 60e3).unref();
  kick();
}
