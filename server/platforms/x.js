import { uploadTimeout } from '../browser/flow.js';
import { countsFromText } from './util.js';

export default {
  id: 'x',
  name: 'X',
  color: '#71767b',
  loginUrl: 'https://x.com/i/flow/login',
  cookieUrl: 'https://x.com',
  sessionCookies: ['auth_token'],
  limits: { caption: 280 },
  usesTitle: false,
  notes: 'Posts are limited to 280 characters and 2 min 20 s of video unless the account has Premium.',

  async detectHandle(page) {
    await page.goto('https://x.com/home', { waitUntil: 'domcontentloaded' }).catch(() => {});
    const href = await page
      .locator('a[data-testid="AppTabBar_Profile_Link"]')
      .first()
      .getAttribute('href', { timeout: 12000 })
      .catch(() => null);
    return href ? `@${href.replace(/\//g, '')}` : null;
  },

  async upload(flow, { video, text, account }) {
    const { page } = flow;
    await flow.goto(account.start_url || 'https://x.com/compose/post');
    await flow.attach('file', 'the media file chooser', [
      'input[data-testid="fileInput"]', 'input[type="file"][accept*="video"]', 'input[type="file"]',
    ], video.file_path, { timeout: 40000 });
    flow.progress('Uploading the file');

    await flow.write('caption', 'the post text box', [
      'div[data-testid="tweetTextarea_0"]', 'div[role="textbox"][contenteditable="true"]',
    ], text.caption);

    // The Post button stays disabled until the video has uploaded and processed.
    const clicked = await flow.publish('publish', 'the Post button', [
      'button[data-testid="tweetButton"]', 'div[data-testid="tweetButton"]', 'button[data-testid="tweetButtonInline"]',
    ], { timeout: uploadTimeout(video.size) });
    if (!clicked) return { url: null };

    const toast = await flow.waitFor('published', 'the "Your post was sent" notice', [
      'div[data-testid="toast"] a[href*="/status/"]', 'div[data-testid="toast"]',
    ], { timeout: 120000 });
    let href = await toast.getAttribute('href').catch(() => null);
    if (!href && account.handle) {
      await page.goto(`https://x.com/${account.handle.replace(/^@/, '')}`, { waitUntil: 'domcontentloaded' }).catch(() => {});
      href = await page.locator('article a[href*="/status/"]').first().getAttribute('href', { timeout: 20000 }).catch(() => null);
    }
    return { url: href ? (href.startsWith('http') ? href : `https://x.com${href}`) : null };
  },

  async metrics(page, post) {
    await page.goto(post.post_url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    // The action bar carries one label like "3 replies, 2 reposts, 14 likes, 1 bookmark, 420 views".
    const label = await page
      .locator('article div[role="group"][aria-label]')
      .first()
      .getAttribute('aria-label', { timeout: 20000 })
      .catch(() => '');
    return countsFromText(label, {
      views: 'views?', likes: 'likes?', comments: 'repl(?:y|ies)', shares: 'reposts?', saves: 'bookmarks?',
    });
  },
};
