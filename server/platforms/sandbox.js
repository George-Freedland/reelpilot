import { BASE_URL } from '../config.js';
import { tidyComments } from './comments.js';
import { countsFromText, clickInViewport, textInViewport, commentOnClip, listTiles, uniquePosts, tileTitle } from './util.js';

// A pretend social network served by ReelPilot itself (see sandbox-site.js).
// It behaves like the real ones (sign-in cookie, file chooser, upload wait,
// publish button, post page with counters), so the whole
// pipeline can be tried and tested without touching a real account.
const SITE = `${BASE_URL}/sandbox`;

export default {
  id: 'sandbox',
  name: 'Sandbox',
  color: '#94a3b8',
  loginUrl: `${SITE}/login`,
  cookieUrl: BASE_URL,
  sessionCookies: ['sandbox_session'],
  limits: { title: 100, caption: 2200 },
  usesTitle: true,
  kinds: ['video', 'image', 'text'],
  // The short-video feed watched during a warm-up.
  feed: {
    name: 'Sandbox feed',
    url: `${SITE}/feed`,
    next: (page) => page.keyboard.press('ArrowDown'),
    like: (page) => clickInViewport(page, 'button[data-test="like"]:not(.on)'),
    caption: (page) => textInViewport(page, '.reel h3'),
    comment: (page, text) => commentOnClip(page, text, { box: 'input[data-test="comment-box"]', send: 'button[data-test="comment-send"]' }),
  },
  notes: 'A local test network. Nothing leaves your machine.',

  async detectHandle(page) {
    await page.goto(`${SITE}/`, { waitUntil: 'domcontentloaded' });
    return (await page.locator('[data-test="me"]').first().innerText({ timeout: 5000 }).catch(() => '')).trim() || null;
  },

  async upload(flow, { kind, video, image, text }) {
    await flow.goto(`${SITE}/upload`);
    const file = kind === 'video' ? video : image;
    if (file) {
      await flow.attach('file', 'the file chooser', ['input[type="file"]'], file.file_path);
      flow.progress('Uploading the file');
    }
    if (text.title) await flow.write('title', 'the title box', ['input[name="title"]'], text.title);
    await flow.write('caption', 'the caption box', ['div[data-test="caption"]'], text.caption);
    if (file) await flow.waitFor('uploaded', 'the "Uploaded" status', ['[data-test="status"]:has-text("Uploaded")'], { timeout: 30000 });
    const clicked = await flow.publish('publish', 'the Publish button', ['button[data-test="publish"]']);
    if (!clicked) return { url: null };
    const link = await flow.waitFor('published', 'the "Published" confirmation', ['a[data-test="post-link"]'], { timeout: 20000 });
    return { url: new URL(await link.getAttribute('href'), SITE).href };
  },

  async metrics(page, post) {
    await page.goto(post.post_url, { waitUntil: 'domcontentloaded' });
    const text = await page.locator('[data-test="stats"]').innerText({ timeout: 8000 });
    return countsFromText(text, { views: 'views', likes: 'likes', comments: 'comments', shares: 'shares' });
  },

  /** The comments on the page that metrics() left open. */
  async comments(page, post, { limit = 50 } = {}) {
    const rows = await page.locator('[data-comment]').evaluateAll((els) => els.map((el) => ({
      key: el.dataset.comment, author: el.querySelector('b').innerText, text: el.querySelector('p').innerText,
      likes: el.dataset.likes, replies: 0, postedAt: el.querySelector('time').getAttribute('datetime'),
    })));
    return tidyComments(rows, limit);
  },

  postKey: (url) => /\/p\/(\d+)/.exec(url || '')?.[1] || url,

  /** The posts listed on the signed-in handle's home page. */
  async existing(page, account, { limit = 30 } = {}) {
    const rows = await listTiles(page, `${SITE}/`, 'a[href*="/sandbox/p/"]', limit);
    return uniquePosts(rows.map((r) => {
      const id = /\/p\/(\d+)/.exec(r.href)?.[1];
      return id ? { key: id, url: `${SITE}/p/${id}`, kind: r.label === 'text' ? 'text' : r.label === 'image' ? 'image' : 'video', title: tileTitle(r.text), postedAt: r.time } : null;
    }), limit);
  },
};
