import { uploadTimeout } from '../browser/flow.js';
import { agoToDate, tidyComments } from './comments.js';
import { countsFromText, uniquePosts, postDate, tileTitle } from './util.js';

export default {
  id: 'linkedin',
  name: 'LinkedIn',
  color: '#0a66c2',
  loginUrl: 'https://www.linkedin.com/login',
  cookieUrl: 'https://www.linkedin.com',
  sessionCookies: ['li_at'],
  limits: { caption: 3000 },
  usesTitle: false,
  kinds: ['video', 'image', 'text'],
  notes: 'Posts to your personal feed. To post as a company page, set the account\'s start page to that page\'s admin "Create a post" address.',

  async detectHandle(page) {
    await page.goto('https://www.linkedin.com/in/me/', { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForURL(/linkedin\.com\/in\/(?!me\/)/, { timeout: 10000 }).catch(() => {});
    return /linkedin\.com\/in\/([^/?#]+)/.exec(page.url())?.[1]?.replace(/^me$/, '') || null;
  },

  async upload(flow, { kind, video, image, text, account }) {
    const { page } = flow;
    const media = kind === 'video' ? video : kind === 'image' ? image : null;
    await flow.goto(account.start_url || 'https://www.linkedin.com/feed/');
    if (kind === 'text') {
      await flow.click('start-post', 'the "Start a post" box', [
        'button.share-box-feed-entry__trigger', 'button:has-text("Start a post")', '[role="button"]:has-text("Start a post")',
      ], { timeout: 30000 });
    } else {
      const photo = kind === 'image';
      await flow.click(photo ? 'add-photo' : 'add-video', `the ${photo ? 'Photo' : 'Video'} button in the "Start a post" box`, photo
        ? ['button[aria-label="Add a photo"]', 'button[aria-label*="photo" i]', '.share-box-feed-entry__top-bar button:has-text("Photo")', 'button:has-text("Photo")']
        : ['button[aria-label="Add a video"]', 'button[aria-label*="video" i]', '.share-box-feed-entry__top-bar button:has-text("Video")', 'button:has-text("Video")'],
      { timeout: 30000 });
      await flow.attach('file', 'the file chooser', photo
        ? ['input#media-editor-file-selector__file-input', 'input[type="file"][accept*="image"]', 'input[type="file"]']
        : ['input#media-editor-file-selector__file-input', 'input[type="file"][accept*="video"]', 'input[type="file"]'],
      media.file_path);
      flow.progress('Uploading the file');

      await flow.click('next', 'the Next button in the media editor', [
        'button[aria-label="Next"]', '.share-box-footer__primary-btn', 'div[role="dialog"] button:text-is("Next")',
      ], { enabled: true, timeout: uploadTimeout(media.size) });
    }

    await flow.write('caption', 'the post text box', [
      'div.ql-editor[contenteditable="true"]', 'div[role="dialog"] div[role="textbox"][contenteditable="true"]',
    ], text.caption);

    const clicked = await flow.publish('publish', 'the Post button', [
      'button.share-actions__primary-action', 'div[role="dialog"] button:text-is("Post")',
    ], { timeout: uploadTimeout(media?.size || 0) });
    if (!clicked) return { url: null };

    flow.progress('Waiting for LinkedIn to accept the post');
    const toast = await flow.waitFor('published', 'the "Post successful" notice', [
      '.artdeco-toast-item a[href*="/feed/update/"]', 'a[href*="/feed/update/"]:has-text("View post")',
      '.artdeco-toast-item:has-text("Post successful")', '.artdeco-toast-item:has-text("processing")', '.artdeco-toast-item',
    ], { timeout: uploadTimeout(media?.size || 0) + 60000 });
    const href = await toast.getAttribute('href').catch(() => null)
      || await page.locator('.artdeco-toast-item a[href*="/feed/update/"]').first().getAttribute('href', { timeout: 60000 }).catch(() => null);
    return { url: href ? (href.startsWith('http') ? href : `https://www.linkedin.com${href}`).split('?')[0] : null };
  },

  async metrics(page, post) {
    await page.goto(post.post_url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3500);
    const raw = await page.evaluate(() => ({
      reactions: document.querySelector('.social-details-social-counts__reactions-count, [data-test-id="social-actions__reaction-count"]')?.textContent || '',
      body: (document.querySelector('main') || document.body).innerText.slice(0, 8000),
    }));
    const fromBody = countsFromText(raw.body, {
      views: 'impressions|views', comments: 'comments?', shares: 'reposts?', likes: 'reactions?',
    });
    const likes = countsFromText(`${raw.reactions.trim()} reactions`, { likes: 'reactions' }).likes;
    return { ...fromBody, ...(Number.isFinite(likes) ? { likes } : {}) };
  },

  /** The comments on the page that metrics() left open. */
  async comments(page, post, { limit = 50 } = {}) {
    const items = page.locator('article.comments-comment-entity, article.comments-comment-item');
    await items.first().waitFor({ timeout: 8000 }).catch(() => {});
    const rows = await items.evaluateAll((els) => els.map((el) => {
      const text = (sel) => el.querySelector(sel)?.innerText?.trim() || '';
      return {
        key: el.getAttribute('data-id'),
        author: text('.comments-comment-meta__description-title, .comments-post-meta__name-text').split('\n')[0],
        text: text('.comments-comment-item__main-content, .update-components-text'),
        likes: text('.comments-comment-social-bar__reactions-count--cr, .comments-comment-social-bar__reactions-count') || '0',
        ago: text('time'),
      };
    })).catch(() => []);
    if (!rows.length) return null;
    return tidyComments(rows.map((r) => ({ ...r, replies: null, postedAt: agoToDate(r.ago) })), limit);
  },

  postKey: (url) => /(?:activity|ugcPost|share)[:-](\d{10,})/.exec(decodeURIComponent(url || ''))?.[1] || url,

  /**
   * The posts on the person's activity page, or on the company page when the
   * account's start page is one. A LinkedIn post id starts with the time it was made.
   */
  async existing(page, account, { limit = 30 } = {}) {
    const company = /linkedin\.com\/company\/([^/?#]+)/.exec(account.start_url || '')?.[1];
    if (!company && !account.handle) return [];
    const url = company
      ? `https://www.linkedin.com/company/${company}/posts/`
      : `https://www.linkedin.com/in/${account.handle}/recent-activity/all/`;
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    } catch {
      return [];
    }
    const card = '[data-urn^="urn:li:activity:"], [data-id^="urn:li:activity:"]';
    await page.locator(card).first().waitFor({ timeout: 20000 }).catch(() => {});
    const found = new Map();
    let idle = 0;
    for (let round = 0; round < 25 && idle < 3 && found.size < limit; round += 1) {
      const rows = await page.evaluate((sel) => [...document.querySelectorAll(sel)].map((el) => ({
        urn: el.getAttribute('data-urn') || el.getAttribute('data-id') || '',
        text: (el.querySelector('.update-components-text, .feed-shared-update-v2__description, .break-words')?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300),
        video: !!el.querySelector('video, .update-components-linkedin-video'),
        photo: !!el.querySelector('.update-components-image img'),
        // A repost shows whose post it is in a header above the post itself.
        repost: !!el.querySelector('.update-components-header'),
      })), card).catch(() => []);
      const before = found.size;
      for (const r of rows) if (r.urn && !found.has(r.urn)) found.set(r.urn, r);
      idle = found.size === before ? idle + 1 : 0;
      await page.evaluate(() => window.scrollBy(0, window.innerHeight * 2)).catch(() => {});
      await page.waitForTimeout(1500);
    }
    return uniquePosts([...found.values()].filter((r) => !r.repost).map((r) => {
      const id = /activity:(\d{10,})/.exec(r.urn)?.[1];
      if (!id) return null;
      return {
        key: id,
        url: `https://www.linkedin.com/feed/update/urn:li:activity:${id}/`,
        kind: r.video ? 'video' : r.photo ? 'image' : 'text',
        title: tileTitle(r.text),
        postedAt: postDate(Number(BigInt(id) >> 22n)),
      };
    }), limit);
  },
};
