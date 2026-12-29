import { uploadTimeout } from '../browser/flow.js';
import { captureJson, tidyComments, tiktokComments } from './comments.js';
import { parseCount, profileLinks, newPostLink, clickInViewport, textInViewport, commentOnClip, listTiles, uniquePosts, postDate, tileTitle } from './util.js';

const HUMAN_CHECK = 'TikTok is asking this account to prove a person is there (a puzzle). ReelPilot does not solve these. Open the account with Connect on the Accounts page, solve it yourself in that window, then try again.';
/** True while TikTok shows its "are you human" puzzle over the page. */
const humanCheck = (page) => page.evaluate(() => [...document.querySelectorAll('#captcha_close_button, [id^="captcha" i], [class*="captcha" i]')].some((el) => el.getClientRects().length > 0)).catch(() => false);

export default {
  id: 'tiktok',
  name: 'TikTok',
  color: '#fe2c55',
  loginUrl: 'https://www.tiktok.com/login',
  cookieUrl: 'https://www.tiktok.com',
  sessionCookies: ['sessionid'],
  limits: { caption: 2200 },
  kinds: ['video'],
  // The short-video feed watched during a warm-up.
  feed: {
    name: 'For You feed',
    url: 'https://www.tiktok.com/foryou',
    next: (page) => page.keyboard.press('ArrowDown'),
    // The heart beside the clip; "L" is TikTok's own shortcut for the same thing.
    like: async (page) => {
      if (await clickInViewport(page, '[data-e2e="like-icon"][aria-pressed="false"], [data-e2e="browse-like-icon"][aria-pressed="false"]')) return true;
      await page.keyboard.press('l');
      return true;
    },
    caption: (page) => textInViewport(page, '[data-e2e="video-desc"], [data-e2e="browse-video-desc"]'),
    comment: (page, text) => commentOnClip(page, text, {
      open: '[data-e2e="comment-icon"], [data-e2e="browse-comment-icon"]',
      box: '[data-e2e="comment-input"] [contenteditable="true"], div[role="textbox"][contenteditable="true"]',
      send: '[data-e2e="comment-post"]',
    }),
    // TikTok's puzzle stops everything until a person solves it.
    blocked: async (page) => ((await humanCheck(page)) ? HUMAN_CHECK : ''),
  },
  usesTitle: false,

  async detectHandle(page) {
    await page.goto('https://www.tiktok.com/profile', { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForURL(/tiktok\.com\/@/, { timeout: 10000 }).catch(() => {});
    return /tiktok\.com\/(@[\w.]+)/.exec(page.url())?.[1] || null;
  },

  async upload(flow, { video, text, account }) {
    const { page } = flow;
    // What is already on the profile, so the new video can be told apart afterwards.
    const before = !flow.dryRun && account.handle ? await profileLinks(page, profilePage(account.handle), VIDEO_LINK) : [];
    // How many posts TikTok Studio lists now. A real post must make this go up.
    const postsBefore = flow.dryRun ? null : await studioPostCount(page);
    await flow.goto('https://www.tiktok.com/tiktokstudio/upload?from=webapp');
    await flow.attach('file', 'the video file chooser', [
      'input[type="file"][accept*="video"]', 'input[type="file"]',
    ], video.file_path, { timeout: 40000 });
    flow.progress('Uploading the file');
    await closeTour(flow);

    // The caption box appears as soon as the upload starts, prefilled with the file name.
    await flow.write('caption', 'the caption box', [
      '.public-DraftEditor-content', 'div[contenteditable="true"][role="combobox"]', '.caption-editor div[contenteditable="true"]', 'div[contenteditable="true"]',
    ], text.caption, { timeout: 60000 });

    flow.progress('Waiting for TikTok to finish the upload');
    await flow.waitFor('uploaded', 'the "Uploaded" status', [
      '[data-e2e="upload-status-success"]', '.info-status.success', 'span:text-matches("^Uploaded", "i")', '.info-status:has-text("Uploaded")',
      'button[data-e2e="post_video_button"]:not([disabled]):not([aria-disabled="true"])',
    ], { timeout: uploadTimeout(video.size) });
    await flow.sleep(1500);

    await closeTour(flow);
    // A post sent while the puzzle is up is accepted and then never shown, so stop here instead.
    if (await humanCheck(page)) throw new Error(HUMAN_CHECK);
    // TikTok's own answers to the post request, so a refusal is reported in its words.
    const answers = [];
    let acceptedId = null;
    const onResponse = async (res) => {
      const req = res.request();
      if (req.method() !== 'POST' || !/tiktok\.com/.test(res.url()) || !/\/post\/|\/project\/|publish|item\/create|commit/i.test(res.url())) return;
      const body = await res.text().catch(() => '');
      answers.push(`${res.status()} ${new URL(res.url()).pathname} ${body.replace(/\s+/g, ' ').slice(0, 600)}`);
      // An accepted post comes back with its id, which is also its link.
      const ok = /"item_id":"(\d+)","status_code":0\b/.exec(body) || /"status_code":0\b[^{}]*"item_id":"(\d+)"/.exec(body);
      if (ok) acceptedId = ok[1];
    };
    if (!flow.dryRun) page.on('response', onResponse);

    const clicked = await flow.publish('publish', 'the Post button', [
      'button[data-e2e="post_video_button"]', 'button:text-is("Post")',
    ], { timeout: uploadTimeout(video.size) });
    if (!clicked) return { url: null };

    // TikTok sometimes asks to confirm while its content check is still running.
    await flow.click('post-now', 'the "Post now" confirmation', [
      'button:text-is("Post now")', 'div[role="dialog"] button:has-text("Post now")',
    ], { optional: true, timeout: 6000 });

    // TikTok sends the post in the background after it shows the post list, so
    // the page must be left alone: reloading or closing it here drops the post.
    flow.progress('Waiting for TikTok to list the new post');
    const countOnPage = async () => {
      const text = await page.locator('text=/^Posts\\s*\\d+$/').first().innerText({ timeout: 1500 }).catch(() => '');
      return /\d+/.test(text) ? Number(/\d+/.exec(text)[0]) : null;
    };
    let listed = false;
    let said = '';
    for (let i = 0; i < 80 && !listed; i++) {
      await flow.sleep(1500);
      if (i === 2) await flow.snap('after-post');
      const notice = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"], [class*="modal" i], [class*="toast" i], [class*="notice" i], [role="alert"]')]
        .filter((el) => el.offsetParent).map((el) => el.innerText.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' | ').slice(0, 400)).catch(() => '');
      if (notice && notice !== said) { said = notice; flow.log(`TikTok showed: ${notice}`, 'detail'); }
      const now = await countOnPage();
      listed = now !== null && postsBefore !== null && now > postsBefore;
    }
    page.off('response', onResponse);
    for (const line of answers.slice(-6)) flow.log(`TikTok answered: ${line}`, 'detail');

    // Leaving the upload page is not proof. The post only counts once TikTok
    // Studio lists one more post than before, or the profile shows a new video.
    for (let i = 0; i < 6 && !listed; i++) {
      const now = await studioPostCount(page);
      listed = now !== null && postsBefore !== null && now > postsBefore;
      if (!listed) await flow.sleep(8000);
    }
    const href = account.handle ? await newPostLink(page, profilePage(account.handle), VIDEO_LINK, before, videoId, { tries: listed ? 6 : 2 }) : null;
    const own = acceptedId && account.handle ? `${profilePage(account.handle)}/video/${acceptedId}` : null;
    if (!listed && !href) {
      await flow.goto('https://www.tiktok.com/tiktokstudio/content');
      await flow.sleep(2500);
      // Accepted but not showing: TikTok is holding it (a review, most often).
      // Posting again now could put the same video up twice once it is released.
      const err = new Error(acceptedId
        ? 'TikTok accepted the post but does not show it on the account yet. It may be under review, so do not post it again until you have looked.'
        : `TikTok Studio does not list a new post${said ? `. TikTok showed: ${said.slice(0, 160)}` : ''}`);
      err.url = own;
      err.plain = !!acceptedId;
      throw err;
    }
    return { url: href ? href.split('?')[0] : own };
  },

  async metrics(page, post) {
    await page.goto(post.post_url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3000);
    const raw = await page.evaluate(() => {
      const out = {};
      // The page ships its numbers as JSON; that survives layout changes.
      for (const id of ['__UNIVERSAL_DATA_FOR_REHYDRATION__', 'SIGI_STATE']) {
        const text = document.getElementById(id)?.textContent;
        const m = text && /"stats":\{[^}]*"diggCount":(\d+)[^}]*\}/.exec(text);
        if (m) {
          const pick = (k) => new RegExp(`"${k}":"?(\\d+)`).exec(m[0])?.[1];
          out.views = pick('playCount');
          out.likes = pick('diggCount');
          out.comments = pick('commentCount');
          out.shares = pick('shareCount');
          out.saves = pick('collectCount');
          return out;
        }
      }
      const t = (sel) => document.querySelector(sel)?.textContent;
      out.likes = t('[data-e2e="like-count"]');
      out.comments = t('[data-e2e="comment-count"]');
      out.shares = t('[data-e2e="share-count"]');
      out.saves = t('[data-e2e="undefined-count"], [data-e2e="favorite-count"]');
      return out;
    });
    return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, parseCount(v)]));
  },

  /** The comments, from the list the video's page asks TikTok for. */
  async comments(page, post, { limit = 50 } = {}) {
    const heard = captureJson(page, /tiktok\.com\/api\/comment\/list\/\?/);
    let payloads = [];
    try {
      await page.goto(post.post_url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(3500);
      // Some layouts ask for the list only once its panel is opened.
      await clickInViewport(page, '[data-e2e="comment-icon"], [data-e2e="browse-comment-icon"]').catch(() => {});
      await page.waitForTimeout(2500);
    } finally {
      payloads = await heard.stop();
    }
    const rows = tiktokComments(payloads);
    return rows && tidyComments(rows, limit);
  },

  postKey: (url) => videoId(url || ''),

  /** The videos already on the profile. A TikTok video id starts with the time it was posted. */
  async existing(page, account, { limit = 30 } = {}) {
    if (!account.handle) return [];
    const rows = await listTiles(page, profilePage(account.handle), VIDEO_LINK, limit);
    if (!rows.length && await page.getByText('Something went wrong').count().catch(() => 0)) {
      // The profile shows this both for an account with no videos and when TikTok will not
      // list them. The account's own content page says which of the two it is.
      await page.goto('https://www.tiktok.com/tiktokstudio/content', { waitUntil: 'domcontentloaded', timeout: 45000 });
      const empty = await page.getByText('No posts yet').first().waitFor({ timeout: 15000 }).then(() => true, () => false);
      if (!empty) throw new Error('TikTok would not list this account\'s videos just now. Try again later.');
    }
    return uniquePosts(rows.map((r) => {
      const id = /\/video\/(\d+)/.exec(r.href)?.[1];
      if (!id) return null;
      return {
        key: id,
        url: r.href.split('?')[0],
        kind: 'video',
        title: tileTitle(r.alt, r.label),
        postedAt: postDate(Number(BigInt(id) >> 32n) * 1000),
      };
    }), limit);
  },

};

/**
 * TikTok Studio walks new accounts through a tour: a grey sheet over the whole
 * page with one tip after another. It blocks every click until it is closed.
 */
async function closeTour(flow) {
  const { page } = flow;
  const sheet = page.locator('.react-joyride__overlay').first();
  const showing = () => sheet.isVisible().catch(() => false);
  if (!(await showing())) {
    await flow.sleep(1500); // it fades in a moment after the file is chosen
    if (!(await showing())) return;
  }
  for (let i = 0; i < 8 && (await showing()); i++) {
    const button = page.locator([
      '.react-joyride__tooltip button[data-action="skip"]', '.react-joyride__tooltip button[data-action="close"]',
      '.react-joyride__tooltip button:has-text("Skip")', '.react-joyride__tooltip button:has-text("Got it")',
      '.react-joyride__tooltip button[data-action="primary"]', '.react-joyride__tooltip button',
    ].join(', ')).first();
    if (!(await button.isVisible().catch(() => false))) break;
    await button.click({ timeout: 3000 }).catch(() => {});
    await flow.sleep(500);
  }
  if (await showing()) {
    // No button worked: take the sheet away so the page underneath can be used.
    await page.evaluate(() => document.querySelectorAll('#react-joyride-portal, .react-joyride__overlay, .react-joyride__spotlight').forEach((el) => el.remove())).catch(() => {});
  }
  flow.log('Closed the TikTok Studio tour.');
}

/** The number on the "Posts" tab of TikTok Studio, or null when it cannot be read. */
async function studioPostCount(page) {
  try {
    await page.goto('https://www.tiktok.com/tiktokstudio/content', { waitUntil: 'domcontentloaded', timeout: 45000 });
    const tab = page.locator('text=/^Posts\\s*\\d+$/').first();
    await tab.waitFor({ timeout: 15000 });
    const n = /(\d+)/.exec(await tab.innerText())?.[1];
    return n === undefined ? null : Number(n);
  } catch {
    return null;
  }
}

const VIDEO_LINK = 'a[href*="/video/"]';
const profilePage = (handle) => `https://www.tiktok.com/${handle.startsWith('@') ? handle : `@${handle}`}`;
const videoId = (href) => /\/video\/(\d+)/.exec(href)?.[1] || href;
