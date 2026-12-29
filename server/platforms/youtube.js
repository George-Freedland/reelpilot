import { uploadTimeout } from '../browser/flow.js';
import { agoToDate, tidyComments } from './comments.js';
import { parseCount, clickInViewport, textInViewport, commentOnClip, listTiles, uniquePosts, tileTitle } from './util.js';

export default {
  id: 'youtube',
  name: 'YouTube',
  color: '#ff0033',
  loginUrl: 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fstudio.youtube.com%2F',
  cookieUrl: 'https://www.youtube.com',
  sessionCookies: ['SAPISID', '__Secure-3PAPISID'],
  limits: { title: 100, caption: 5000 },
  kinds: ['video'],
  // The short-video feed watched during a warm-up.
  feed: {
    name: 'Shorts feed',
    url: 'https://www.youtube.com/shorts',
    next: (page) => page.keyboard.press('ArrowDown'),
    like: (page) => clickInViewport(page, 'ytd-reel-video-renderer[is-active] button[aria-label^="like this video" i][aria-pressed="false"], ytd-reel-video-renderer[is-active] #like-button button, button[aria-label^="like this video" i][aria-pressed="false"]'),
    caption: (page) => textInViewport(page, 'yt-shorts-video-title-view-model, [class*="ShortsVideoTitle"]'),
    comment: async (page, text) => {
      if (!(await clickInViewport(page, 'button[aria-label="View comments"]'))) return false;
      await page.waitForTimeout(2500);
      // The line that says "Add a comment..." turns into the real box when clicked.
      await clickInViewport(page, '#simplebox-placeholder, #placeholder-area');
      return commentOnClip(page, text, { box: '#contenteditable-root', send: '#submit-button button, ytd-button-renderer#submit-button button', close: 'ytd-engagement-panel-section-list-renderer button[aria-label="Close"], #visibility-button button[aria-label="Close"]' });
    },
  },
  usesTitle: true,
  notes: 'Vertical videos up to 3 minutes are published as Shorts automatically.',

  async detectHandle(page) {
    await page.goto('https://www.youtube.com/account', { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.locator('#avatar-btn, button#avatar-btn').first().click({ timeout: 8000 }).catch(() => {});
    const handle = await page.locator('#channel-handle').first().innerText({ timeout: 5000 }).catch(() => '');
    return handle.trim() || null;
  },

  async upload(flow, { video, text }) {
    const { page } = flow;
    // This address opens YouTube Studio with the upload dialog already showing.
    await flow.goto('https://www.youtube.com/upload');
    const picker = ['ytcp-uploads-file-picker input[type="file"]', 'input[type="file"][name="Filedata"]', 'input[type="file"]'];
    if (!(await flow.find('file-quick', 'the upload dialog', picker, { state: 'attached', timeout: 12000, optional: true }))) {
      await flow.click('create', 'the Create button in YouTube Studio', [
        '#create-icon', 'ytcp-button#create-icon', 'button[aria-label="Create"]',
      ]);
      await flow.click('upload-item', 'the "Upload videos" menu item', [
        '#text-item-0', 'tp-yt-paper-item:has-text("Upload video")', 'text=Upload videos',
      ]);
    }
    await flow.attach('file', 'the video file chooser', picker, video.file_path);
    flow.progress('Uploading the file');

    await flow.write('title', 'the video title box', [
      '#title-textarea #textbox', 'ytcp-video-title #textbox', 'div#textbox[aria-label*="title" i]',
    ], text.title, { timeout: 60000 });
    await flow.write('description', 'the video description box', [
      '#description-textarea #textbox', 'ytcp-video-description #textbox', 'div#textbox[aria-label*="Tell viewers" i]',
    ], text.caption);
    await flow.click('not-for-kids', 'the "No, it\'s not made for kids" option', [
      'tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]', 'text=No, it\'s not made for kids',
    ]);

    // Details -> Video elements -> Checks -> Visibility.
    for (let i = 0; i < 3; i++) {
      await flow.click(`next-${i}`, 'the Next button', ['#next-button', 'ytcp-button#next-button'], { enabled: true });
      await flow.sleep(900);
    }
    await flow.click('public', 'the Public visibility option', [
      'tp-yt-paper-radio-button[name="PUBLIC"]', '#privacy-radios tp-yt-paper-radio-button:has-text("Public")',
    ]);

    const link = await page.locator('span.video-url-fadeable a, a.ytcp-video-info').first().getAttribute('href').catch(() => null);

    flow.progress('Waiting for YouTube to finish the upload');
    await flow.waitFor('uploaded', 'the "upload complete" status', [
      'ytcp-video-upload-progress:has-text("Checks complete")',
      'ytcp-video-upload-progress:has-text("Upload complete")',
      'ytcp-video-upload-progress:has-text("Processing")',
      'ytcp-video-upload-progress:has-text("No issues found")',
    ], { timeout: uploadTimeout(video.size) });

    if (!flow.dryRun) {
      // Publishing while YouTube is still checking the video brings up a warning,
      // so give the checks a few minutes to finish first.
      flow.progress('Waiting for YouTube to finish its checks');
      await flow.find('checks', 'the "Checks complete" status', [
        'ytcp-video-upload-progress:has-text("Checks complete")', 'ytcp-video-upload-progress:has-text("No issues found")',
      ], { optional: true, timeout: 6 * 60e3 });
    }
    const clicked = await flow.publish('publish', 'the Publish button', ['#done-button', 'ytcp-button#done-button']);
    if (!clicked) return { url: null };
    await flow.click('publish-anyway', 'the "Publish anyway" button on the still-checking warning', [
      'ytcp-prechecks-warning-dialog #secondary-action-button', 'ytcp-prechecks-warning-dialog button:has-text("Publish anyway")', 'tp-yt-paper-dialog button:has-text("Publish anyway")',
    ], { optional: true, timeout: 5000 });

    await flow.waitFor('published', 'the "Video published" confirmation', [
      'ytcp-video-share-dialog', 'tp-yt-paper-dialog:has-text("Video published")', 'ytcp-uploads-still-processing-dialog',
    ], { timeout: 90000 });
    const shared = await page.locator('ytcp-video-share-dialog a#share-url, ytcp-video-share-dialog a[href*="youtu"]').first().getAttribute('href', { timeout: 3000 }).catch(() => null);
    return { url: link || shared ? normalize(link || shared) : null };
  },

  async metrics(page, post) {
    await page.goto(post.post_url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2500);
    const raw = await page.evaluate(() => {
      const d = window.ytInitialPlayerResponse?.videoDetails;
      const html = document.documentElement.innerHTML;
      const likeLabel = /"accessibilityText":"(?:like this video along with )?([\d.,KMB]+) (?:other people|likes)/i.exec(html)
        || /"likeCountIfIndifferent(?:Number)?":"?([\d.,KMB]+)/i.exec(html)
        || /"likeCount":"?(\d+)/.exec(html);
      const micro = window.ytInitialPlayerResponse?.microformat?.playerMicroformatRenderer;
      return {
        views: d?.viewCount ?? (/"viewCount":"(\d+)"/.exec(html)?.[1] ?? null),
        likes: likeLabel?.[1] ?? null,
        postedAt: micro?.publishDate || micro?.uploadDate || /"(?:publishDate|uploadDate)":"([^"]+)"/.exec(html)?.[1] || null,
      };
    });
    return {
      views: parseCount(raw.views),
      likes: parseCount(raw.likes),
      // The page is sent without its comments; they, and their count, load once scrolled to.
      comments: await commentCount(page),
      // Used for posts that were on the channel before ReelPilot, whose date is not known otherwise.
      postedAt: raw.postedAt && !Number.isNaN(new Date(raw.postedAt).getTime()) ? new Date(raw.postedAt).toISOString() : null,
    };
  },

  /** The comments on the page that metrics() left open. */
  async comments(page, post, { limit = 50 } = {}) {
    const threads = page.locator('ytd-comments ytd-comment-thread-renderer');
    await threads.first().waitFor({ timeout: 10000 }).catch(() => {});
    let had = 0;
    for (let idle = 0; idle < 3;) {
      const n = await threads.count();
      if (n >= limit) break;
      idle = n === had ? idle + 1 : 0;
      had = n;
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await page.waitForTimeout(1200);
    }
    if (!had) return null;
    const rows = await threads.evaluateAll((els) => els.map((el) => {
      const text = (sel) => el.querySelector(sel)?.innerText?.trim() || '';
      const when = el.querySelector('#published-time-text a');
      return {
        key: /[?&]lc=([^&]+)/.exec(when?.getAttribute('href') || '')?.[1],
        author: text('#author-text') || (el.querySelector('#author-text')?.getAttribute('href') || '').replace(/^\//, ''),
        text: text('#content-text'), likes: text('#vote-count-middle') || '0',
        replies: text('#more-replies') || '0', ago: when?.innerText || '',
      };
    }));
    return tidyComments(rows.map((r) => ({ ...r, postedAt: agoToDate(r.ago) })), limit);
  },

  postKey: (url) => videoKey(url || ''),

  /** What is already on the channel: its Shorts and its longer videos, newest first on each tab. */
  async existing(page, account, { limit = 30 } = {}) {
    const handle = account.handle?.trim();
    if (!handle) return [];
    const base = `https://www.youtube.com/${handle.startsWith('@') ? handle : `@${handle}`}`;
    const shorts = await listTiles(page, `${base}/shorts`, 'a[href*="/shorts/"]', limit);
    const videos = await listTiles(page, `${base}/videos`, 'a#video-title-link, a#video-title, ytd-rich-item-renderer a[href*="/watch?v="]', limit);
    const rows = [...shorts.map((r) => ({ ...r, short: true })), ...videos];
    // A tile has two links (the picture and the title); the one with words is kept.
    const titled = new Map();
    for (const r of rows) {
      const id = videoKey(r.href);
      if (!id || id === r.href) continue;
      const title = tileTitle(r.label, r.text.replace(/\s*\d[\d.,]*\s*[KMB]?\s*views?.*$/i, ''));
      if (!titled.has(id) || (!titled.get(id).title && title)) titled.set(id, { key: id, url: `https://www.youtube.com/watch?v=${id}`, kind: 'video', title, postedAt: null });
    }
    return uniquePosts([...titled.values()], limit);
  },

};

/** Scrolls to the comments and reads "12 Comments". Null when they are turned off or never load. */
async function commentCount(page) {
  for (let tries = 0; tries < 12; tries += 1) {
    // Moving a little each time: the section loads when it comes into view, not when it is already there.
    const seen = await page.evaluate((n) => {
      const box = document.querySelector('ytd-comments');
      const top = box?.getBoundingClientRect().height ? box.getBoundingClientRect().top + window.scrollY : 700;
      window.scrollTo(0, Math.max(0, top - 300 + (n % 2) * 200));
      return {
        count: box?.querySelector('#count')?.innerText?.trim() || '',
        off: !!box?.querySelector('ytd-message-renderer')?.innerText?.trim(),
      };
    }, tries).catch(() => ({}));
    if (/\d/.test(seen.count)) return parseCount(seen.count);
    if (seen.off) return null;
    await page.waitForTimeout(1000);
  }
  return null;
}

const videoKey = (url) => /(?:youtu\.be\/|shorts\/|[?&]v=)([\w-]{6,})/.exec(url)?.[1] || url;

function normalize(link) {
  const url = link.startsWith('http') ? link : `https://${link.replace(/^\/\//, '')}`;
  const id = /(?:youtu\.be\/|shorts\/|v=)([\w-]{6,})/.exec(url)?.[1];
  return id ? `https://www.youtube.com/watch?v=${id}` : url;
}
