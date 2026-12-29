import { uploadTimeout } from '../browser/flow.js';
import { tidyComments } from './comments.js';
import { countsFromText, profileLinks, newPostLink, listTiles, uniquePosts, postDate, tileTitle } from './util.js';

export default {
  id: 'x',
  name: 'X',
  color: '#71767b',
  loginUrl: 'https://x.com/i/flow/login',
  cookieUrl: 'https://x.com',
  sessionCookies: ['auth_token'],
  limits: { caption: 280 },
  usesTitle: false,
  kinds: ['video', 'image', 'text'],
  notes: 'Posts are limited to 280 characters and 2 min 20 s of video unless the account has Premium.',

  async detectHandle(page) {
    await page.goto('https://x.com/home', { waitUntil: 'domcontentloaded' }).catch(() => {});
    const href = await page
      .locator('nav a[aria-label="Profile"], a[data-testid="AppTabBar_Profile_Link"]')
      .first()
      .getAttribute('href', { timeout: 12000 })
      .catch(() => null);
    const name = href?.replace(/^https?:\/\/[^/]+/, '').replace(/\//g, '');
    return name ? `@${name}` : null;
  },

  async upload(flow, { kind, video, image, text, account }) {
    const { page } = flow;
    const name = account.handle?.replace(/^@/, '');
    const statusLink = `a[href*="/${name}/status/" i]`;
    const statusId = (href) => /\/status\/(\d+)/.exec(href || '')?.[1] || href;
    // What is already on the profile (a pinned post, say), so the new one can be told apart afterwards.
    const before = !flow.dryRun && name ? await profileLinks(page, `https://x.com/${name}`, statusLink) : [];
    await flow.goto(account.start_url || 'https://x.com/compose/post');
    // The home page behind the compose window has a composer of its own, so
    // every step looks inside the window first.
    const box = '[role="dialog"]';
    const postButton = [
      `${box} >> role=button[name="Post"]`, `${box} button:has(span:text-is("Post"))`, `${box} button[data-testid="tweetButton"]`,
      'button[data-testid="tweetButton"]', 'div[data-testid="tweetButton"]', 'button[data-testid="tweetButtonInline"]',
    ];
    const rejected = () => page.locator(`${box} button[aria-label^="Retry"]`).first().isVisible().catch(() => false);

    const media = kind === 'video' ? video : kind === 'image' ? image : null;
    if (media) {
      await flow.attach('file', 'the media file chooser', [
        `${box} input[type="file"]`, 'input[data-testid="fileInput"]', 'input[type="file"][accept*="video"]', 'input[type="file"]',
      ], media.file_path, { timeout: 40000 });
      flow.progress('Uploading the file');
      await flow.find(kind === 'video' ? 'preview' : 'preview-picture', `the ${kind === 'video' ? 'video' : 'picture'} preview in the post`, kind === 'video'
        ? [`${box} video`, `${box} [aria-label^="Preview of"]`, '[data-testid="attachments"] video', '[data-testid="attachments"]']
        : [`${box} img[src^="blob:"]`, `${box} [aria-label^="Preview of"]`, '[data-testid="attachments"] img', '[data-testid="attachments"]'],
      { timeout: 60000 });

      // With no text typed, the Post button stays grey until the file has uploaded.
      // Once there is text it lights up straight away, so wait for the file first.
      let refused = false;
      await flow.until('the file to finish uploading', async () => {
        refused = await rejected();
        if (refused) return true;
        return !!(await flow.find('upload-done', 'the Post button', postButton, { optional: true, timeout: 800, enabled: true }));
      }, uploadTimeout(media.size));
      if (refused) throw new Error('X did not accept the file (it offers "Retry"). Check the length and size limits for this account.');
      flow.log(`The ${kind === 'video' ? 'video' : 'picture'} has uploaded.`);
    }

    await flow.write('caption', 'the post text box', [
      `${box} textarea`, `${box} div[data-testid="tweetTextarea_0"]`, `${box} div[role="textbox"][contenteditable="true"]`,
      'div[data-testid="tweetTextarea_0"]',
    ], text.caption);

    const clicked = await flow.publish('publish', 'the Post button', postButton, { timeout: 30000 });
    if (!clicked) return { url: null };

    // The compose window closes when the post is sent; a notice with a link may follow.
    const notice = 'a[href*="/status/"]:text-matches("view", "i"), div[data-testid="toast"] a[href*="/status/"]';
    await flow.until('the post to be sent', async () =>
      (await page.locator(`${notice}, div[data-testid="toast"]`).first().isVisible().catch(() => false))
      || !(await page.locator(`${box} textarea, ${box} div[data-testid="tweetTextarea_0"]`).first().isVisible().catch(() => false)),
    120000);
    let href = await page.locator(notice).first().getAttribute('href', { timeout: 4000 }).catch(() => null);
    if (!href && name) href = await newPostLink(page, `https://x.com/${name}`, statusLink, before, statusId);
    // ".../status/123/photo/1" and ".../status/123/analytics" are the same post.
    const id = /\/status\/(\d+)/.exec(href || '')?.[1];
    return { url: id ? `https://x.com/${name || 'i'}/status/${id}` : null };
  },

  // X refuses to load in a hidden browser.
  needsWindow: true,

  async metrics(page, post) {
    await page.goto(post.post_url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    // Each number sits in its own label: "3 views", "0 Replies. Reply", "0 Likes. Like", ...
    const post1 = page.locator('article').first();
    await post1.locator('[aria-label*="view" i], [aria-label*="Like" i]').first().waitFor({ timeout: 20000 }).catch(() => {});
    const label = (await post1.locator('[aria-label]').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')).join(', ')).catch(() => ''));
    return countsFromText(label, {
      views: 'views?', likes: 'likes?', comments: 'repl(?:y|ies)', shares: 'reposts?', saves: 'bookmarks?',
    });
  },

  /** The replies under the post, on the page that metrics() left open. */
  async comments(page, post, { limit = 50 } = {}) {
    const own = /\/status\/(\d+)/.exec(post.post_url)?.[1];
    if (!own) return null;
    const found = new Map();
    let sawPost = false;
    // X keeps only the replies near the screen in the page, so they are picked up while scrolling.
    for (let round = 0, idle = 0; round < 15 && idle < 3 && found.size < limit; round += 1) {
      const { rows, end } = await page.evaluate(readPosts, own);
      const at = rows.findIndex((r) => r.key === own);
      if (at >= 0) sawPost = true;
      const before = found.size;
      // What sits above the post is the conversation it answers, not a reply to it.
      if (sawPost) for (const r of rows.slice(at + 1)) if (!found.has(r.key)) found.set(r.key, r);
      idle = found.size === before ? idle + 1 : 0;
      if (end) break;
      await page.mouse.wheel(0, 1400);
      await page.waitForTimeout(1300);
    }
    if (!found.size) return null;
    return tidyComments([...found.values()].map((r) => ({
      ...r, likes: countsFromText(r.labels, { n: 'likes?' }).n ?? 0, replies: countsFromText(r.labels, { n: 'repl(?:y|ies)' }).n ?? 0,
      postedAt: idDate(r.key),
    })), limit);
  },

  postKey: (url) => /\/status\/(\d+)/.exec(url || '')?.[1] || url,

  /** The account's own posts on its profile (reposts of other accounts are left out). */
  async existing(page, account, { limit = 30 } = {}) {
    const name = account.handle?.replace(/^@/, '');
    if (!name) return [];
    const rows = await listTiles(page, `https://x.com/${name}`, `article a[href*="/${name}/status/" i]`, limit * 3);
    const own = new RegExp(`/${name}/status/(\\d+)$`, 'i');
    return uniquePosts(rows.map((r) => {
      const id = own.exec(r.href.split('?')[0])?.[1];
      if (!id) return null;
      return {
        key: id,
        url: `https://x.com/${name}/status/${id}`,
        kind: r.video ? 'video' : r.photo ? 'image' : 'text',
        title: tileTitle(r.body),
        postedAt: idDate(id),
      };
    }), limit);
  },
};

/** A post id starts with the time it was made. */
const idDate = (id) => postDate(Number((BigInt(id) >> 22n) + 1288834974657n));

/** Runs in the page: the posts on it in order, up to where X starts suggesting other posts. */
function readPosts(own) {
  const stop = [...document.querySelectorAll('h1, h2, [role="heading"]')].find((el) => /^\s*(discover more|more posts)/i.test(el.textContent));
  const rows = [];
  for (const el of document.querySelectorAll('article')) {
    if (stop && stop.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) break;
    const links = [...el.querySelectorAll('a[href*="/status/"]')]
      .map((a) => /\/(\w+)\/status\/(\d+)/.exec(a.getAttribute('href'))).filter(Boolean);
    const link = links.find((m) => m[2] === own) || links[0];
    if (!link) continue; // an advert has no link of its own
    rows.push({
      key: link[2],
      author: `@${link[1]}`,
      text: el.querySelector('[data-testid="tweetText"], div[lang]')?.innerText || '',
      labels: [...el.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label')).join(', '),
    });
  }
  return { rows, end: !!stop };
}
