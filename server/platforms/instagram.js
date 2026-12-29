import { uploadTimeout } from '../browser/flow.js';
import { captureJson, instagramComments, tidyComments } from './comments.js';
import { countsFromText, parseCount, profileLinks, newPostLink, clickInViewport, commentOnClip, listTiles, uniquePosts, postDate, tileTitle } from './util.js';

export default {
  id: 'instagram',
  name: 'Instagram',
  color: '#d6249f',
  loginUrl: 'https://www.instagram.com/accounts/login/',
  cookieUrl: 'https://www.instagram.com',
  sessionCookies: ['sessionid'],
  limits: { caption: 2200 },
  usesTitle: false,
  kinds: ['video', 'image'],
  // The short-video feed watched during a warm-up.
  feed: {
    name: 'Reels feed',
    url: 'https://www.instagram.com/reels/',
    next: (page) => page.keyboard.press('ArrowDown'),
    like: (page) => clickInViewport(page, 'svg[aria-label="Like"]'),
    // The Reels feed does not show a clip's caption as text, so comments here come from your own lines.
    comment: (page, text) => commentOnClip(page, text, {
      open: 'svg[aria-label="Comment"]',
      box: 'input[placeholder^="Add a comment" i], textarea[placeholder^="Add a comment" i], [aria-label^="Add a comment" i]',
      close: 'svg[aria-label="Close"]',
    }),
  },
  notes: 'Videos are shared as Reels. Pictures taller than 4:5 are cropped to 4:5 by Instagram.',

  async detectHandle(page) {
    await page.goto('https://www.instagram.com/accounts/edit/', { waitUntil: 'domcontentloaded' }).catch(() => {});
    const fromLink = await page
      .locator('a[href^="/"][role="link"]:has(img[alt*="profile picture"])')
      .first()
      .getAttribute('href', { timeout: 8000 })
      .catch(() => null);
    const name = fromLink?.replace(/\//g, '');
    return name ? `@${name}` : null;
  },

  async upload(flow, { kind, video, image, text, account }) {
    const { page } = flow;
    const picture = kind === 'image';
    const media = picture ? image : video;
    // Reels are listed on the Reels tab; picture posts on the profile itself.
    const listPage = account.handle ? (picture ? profileOf(account.handle) : reelsPage(account.handle)) : null;
    const listLink = picture ? POST_LINK : REEL_LINK;
    // What is already on the profile, so the new post can be told apart afterwards.
    const before = !flow.dryRun && listPage ? await profileLinks(page, listPage, listLink) : [];
    await flow.goto('https://www.instagram.com/');
    await flow.click('dismiss-notifications', 'the "Not Now" notifications prompt', [
      'div[role="dialog"] button:text-is("Not Now")', 'button:text-is("Not now")',
    ], { optional: true, timeout: 4000 });

    // The sidebar button has been labelled "New post", "Create" and "Post" over time.
    await flow.click('create', 'the Create (new post) button in the sidebar', [
      'a:has(svg[aria-label="New post"])', 'div[role="button"]:has(svg[aria-label="New post"])',
      'a:has(svg[aria-label="Post"])', 'div[role="button"]:has(svg[aria-label="Post"])',
      'a:has(svg[aria-label="Create"])', 'a:has-text("Create")', 'span:text-is("Create")',
    ]);
    const chooser = ['div[role="dialog"] input[type="file"]', 'form[role="presentation"] input[type="file"]', 'input[type="file"][accept*="video"]'];
    // Usually the "Create new post" dialog opens straight away. Some accounts get a
    // small menu (Post / Live video / Ad) first; only then is there a second click.
    if (!(await flow.find('file-ready', 'the "Create new post" dialog', chooser, { state: 'attached', optional: true, timeout: 5000 }))) {
      await flow.click('create-post', 'the "Post" item in the Create menu', [
        '[role="menu"] a:has(svg[aria-label="Post"])', '[role="menuitem"]:has-text("Post")', 'div[role="dialog"] a:has(svg[aria-label="Post"])', 'span:text-is("Post")',
      ], { optional: true, timeout: 4000 });
    }

    await flow.attach('file', 'the file chooser in the "Create new post" dialog', chooser, media.file_path);
    flow.progress('Uploading the file');

    if (!picture) {
      await flow.click('reels-notice', 'the OK button on the "shared as reels" notice', [
        'div[role="dialog"] button:text-is("OK")',
      ], { optional: true, timeout: 5000 });
    }

    // Keep the full vertical frame instead of the default square crop.
    if (await flow.click('crop', 'the crop size button', [
      'div[role="dialog"] button:has(svg[aria-label="Select crop"])', 'svg[aria-label="Select crop"]',
    ], { optional: true, timeout: 15000 })) {
      const tall = (video?.height || 0) > (video?.width || 0);
      const option = (label) => `div[role="dialog"] span:text-is("${label}")`;
      // A picture can be at most 4:5 tall; "Original" keeps as much of it as Instagram allows.
      const wanted = picture ? ['Original', tall ? '4:5' : '16:9'] : tall ? ['9:16', 'Original'] : ['Original', '16:9'];
      await flow.click(picture ? 'crop-size-picture' : 'crop-size', 'the crop size option', wanted.map(option), { optional: true, timeout: 4000 });
    }

    const next = ['div[role="dialog"] div[role="button"]:text-is("Next")', 'div[role="dialog"] button:text-is("Next")'];
    await flow.click('next-crop', 'the Next button (crop step)', next);
    await flow.sleep(800);
    await flow.click('next-edit', 'the Next button (edit step)', next);

    await flow.write('caption', 'the caption box', [
      'div[aria-label="Write a caption..."]', 'div[role="dialog"] div[role="textbox"][contenteditable="true"]',
    ], text.caption);

    const clicked = await flow.publish('publish', 'the Share button', [
      'div[role="dialog"] div[role="button"]:text-is("Share")', 'div[role="dialog"] button:text-is("Share")',
    ]);
    if (!clicked) return { url: null };

    flow.progress('Waiting for Instagram to finish sharing');
    await flow.waitFor('published', 'the "has been shared" confirmation', [
      'text=/Your reel has been shared|Reel shared|Your post has been shared|Post shared/i', 'img[alt="Animated checkmark"]',
    ], { timeout: uploadTimeout(media.size) + 120000 });

    if (!listPage) return { url: null };
    const href = await newPostLink(page, listPage, listLink, before, postId);
    if (!href) return { url: null };
    return { url: `https://www.instagram.com/${/\/reel\//.test(href) ? 'reel' : 'p'}/${postId(href)}/` };
  },

  async metrics(page, post, account) {
    await page.goto(post.post_url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3000);
    const { meta, body } = await page.evaluate(() => ({
      meta: document.querySelector('meta[property="og:description"], meta[name="description"]')?.content || '',
      body: document.body.innerText.slice(0, 6000),
    }));
    const words = { views: 'views|plays', likes: 'likes', comments: 'comments' };
    // The description reads "1,234 likes, 56 comments - name on ...".
    const out = { ...countsFromText(body, words), ...countsFromText(meta, words) };
    // A reel's own page has no view count; its tile on the profile's Reels tab does.
    if (out.views === undefined && account?.handle && /\/reel\//.test(post.post_url)) {
      const tile = `a[href*="/reel/${reelId(post.post_url)}"]`;
      await page.goto(reelsPage(account.handle), { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      // The tab loads a dozen reels at a time, so an older one appears only after scrolling down to it.
      await page.locator('a[href*="/reel/"]').first().waitFor({ timeout: 12000 }).catch(() => {});
      for (let round = 0; round < 15 && !(await page.locator(tile).count()); round += 1) {
        await page.mouse.wheel(0, 2600);
        await page.waitForTimeout(1100);
      }
      const text = await page.locator(tile).first().innerText({ timeout: 3000 }).catch(() => '');
      const views = /\d/.test(text) ? parseCount(text) : null;
      if (views !== null) out.views = views;
    }
    return out;
  },

  /** The comments on the post's own page, from the data Instagram sends that page. */
  async comments(page, post, { limit = 50 } = {}) {
    const code = postId(post.post_url);
    const heard = captureJson(page, /instagram\.com\/(?:graphql|api\/graphql)/);
    let inPage = [];
    let received = [];
    try {
      // A /reel/ address opens the endless Reels feed, which has no comments in it; /p/ is the post alone.
      await page.goto(`https://www.instagram.com/p/${code}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(4000);
      inPage = await page.evaluate(() => [...document.querySelectorAll('script[type="application/json"]')]
        .map((s) => s.textContent).filter((t) => t.includes('comments_connection')));
    } finally {
      received = await heard.stop();
    }
    const parsed = inPage.map((t) => { try { return JSON.parse(t); } catch { return null; } }).filter(Boolean);
    const rows = instagramComments([...parsed, ...received], code);
    return rows && tidyComments(rows, limit);
  },

  postKey: (url) => postId(url || ''),

  /** The posts already on the profile: reels as videos, everything else as pictures. */
  async existing(page, account, { limit = 30 } = {}) {
    if (!account.handle) return [];
    const rows = await listTiles(page, profileOf(account.handle), POST_LINK, limit);
    return uniquePosts(rows.map((r) => {
      const id = /\/(?:reel|p)\/([\w-]+)/.exec(r.href)?.[1];
      if (!id) return null;
      const reel = /\/reel\//.test(r.href);
      return {
        key: id,
        url: `https://www.instagram.com/${reel ? 'reel' : 'p'}/${id}/`,
        kind: reel ? 'video' : 'image',
        title: tileTitle(r.alt.replace(/^Photo (?:shared )?by .*? on [^.]*\.\s*/i, ''), r.label),
        postedAt: dateOf(id),
      };
    }), limit);
  },
};

const REEL_LINK = 'a[href*="/reel/"]';
const reelsPage = (handle) => `https://www.instagram.com/${handle.replace(/^@/, '')}/reels/`;
const POST_LINK = 'a[href*="/p/"], a[href*="/reel/"]';
const profileOf = (handle) => `https://www.instagram.com/${handle.replace(/^@/, '')}/`;
const postId = (href) => /\/(?:reel|p)\/([\w-]+)/.exec(href)?.[1] || href;
const reelId = postId;

// A post's short code is its numeric id in base 64, and the id starts with the time it was made.
const CODE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
export function dateOf(code) {
  if (!/^[\w-]{6,12}$/.test(code)) return null;
  let id = 0n;
  for (const ch of code) id = id * 64n + BigInt(CODE.indexOf(ch));
  return postDate(Number((id >> 23n) + 1314220021721n));
}
