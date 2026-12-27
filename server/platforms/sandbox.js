import { BASE_URL } from '../config.js';
import { countsFromText, clickInViewport } from './util.js';

// A pretend social network served by ReelPilot itself (see sandbox-site.js).
// It behaves like the real ones (sign-in cookie, file chooser, upload wait,
// publish button, post page with counters, a scrolling feed), so the whole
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
  notes: 'A local test network. Nothing leaves your machine.',

  async detectHandle(page) {
    await page.goto(`${SITE}/`, { waitUntil: 'domcontentloaded' });
    return (await page.locator('[data-test="me"]').first().innerText({ timeout: 5000 }).catch(() => '')).trim() || null;
  },

  async upload(flow, { video, text }) {
    await flow.goto(`${SITE}/upload`);
    await flow.attach('file', 'the video file chooser', ['input[type="file"]'], video.file_path);
    flow.progress('Uploading the file');
    await flow.write('title', 'the title box', ['input[name="title"]'], text.title);
    await flow.write('caption', 'the caption box', ['div[data-test="caption"]'], text.caption);
    await flow.waitFor('uploaded', 'the "Uploaded" status', ['[data-test="status"]:has-text("Uploaded")'], { timeout: 30000 });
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

  feed: {
    name: 'Sandbox feed',
    url: `${SITE}/feed`,
    next: (page) => page.keyboard.press('ArrowDown'),
    like: (page) => clickInViewport(page, 'button[data-test="like"]:not(.on)'),
  },
};
