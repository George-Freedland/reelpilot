import { uploadTimeout } from '../browser/flow.js';
import { countsFromText, clickInViewport } from './util.js';

export default {
  id: 'instagram',
  name: 'Instagram',
  color: '#d6249f',
  loginUrl: 'https://www.instagram.com/accounts/login/',
  cookieUrl: 'https://www.instagram.com',
  sessionCookies: ['sessionid'],
  limits: { caption: 2200 },
  usesTitle: false,
  notes: 'Videos are shared as Reels.',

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

  async upload(flow, { video, text, account }) {
    const { page } = flow;
    await flow.goto('https://www.instagram.com/');
    await flow.click('dismiss-notifications', 'the "Not Now" notifications prompt', [
      'div[role="dialog"] button:text-is("Not Now")', 'button:text-is("Not now")',
    ], { optional: true, timeout: 4000 });

    await flow.click('create', 'the Create (new post) button in the sidebar', [
      'a:has(svg[aria-label="New post"])', 'div[role="button"]:has(svg[aria-label="New post"])', 'svg[aria-label="New post"]', 'a:has-text("Create")', 'span:text-is("Create")',
    ]);
    // Some accounts get a small menu (Post / Live video / Ad) after Create.
    await flow.click('create-post', 'the "Post" item in the Create menu', [
      'a:has(svg[aria-label="Post"])', 'div[role="button"]:has(svg[aria-label="Post"])', 'span:text-is("Post")',
    ], { optional: true, timeout: 3500 });

    await flow.attach('file', 'the file chooser in the "Create new post" dialog', [
      'div[role="dialog"] input[type="file"]', 'form[role="presentation"] input[type="file"]', 'input[type="file"][accept*="video"]',
    ], video.file_path);
    flow.progress('Uploading the file');

    await flow.click('reels-notice', 'the OK button on the "shared as reels" notice', [
      'div[role="dialog"] button:text-is("OK")',
    ], { optional: true, timeout: 5000 });

    // Keep the full vertical frame instead of the default square crop.
    if (await flow.click('crop', 'the crop size button', [
      'div[role="dialog"] button:has(svg[aria-label="Select crop"])', 'svg[aria-label="Select crop"]',
    ], { optional: true, timeout: 15000 })) {
      const tall = (video.height || 0) > (video.width || 0);
      await flow.click('crop-size', 'the crop size option', tall
        ? ['div[role="dialog"] span:text-is("9:16")', 'div[role="dialog"] span:text-is("Original")']
        : ['div[role="dialog"] span:text-is("Original")', 'div[role="dialog"] span:text-is("16:9")'],
      { optional: true, timeout: 4000 });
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
    await flow.waitFor('published', 'the "Your reel has been shared" confirmation', [
      'text=/Your reel has been shared|Reel shared|Your post has been shared|Post shared/i', 'img[alt="Animated checkmark"]',
    ], { timeout: uploadTimeout(video.size) + 120000 });

    return { url: await latestReelUrl(page, account.handle) };
  },

  async metrics(page, post) {
    await page.goto(post.post_url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3000);
    const { meta, body } = await page.evaluate(() => ({
      meta: document.querySelector('meta[property="og:description"], meta[name="description"]')?.content || '',
      body: document.body.innerText.slice(0, 6000),
    }));
    const words = { views: 'views|plays', likes: 'likes', comments: 'comments' };
    // The description reads "1,234 likes, 56 comments - name on ...".
    return { ...countsFromText(body, words), ...countsFromText(meta, words) };
  },

  feed: {
    name: 'Reels feed',
    url: 'https://www.instagram.com/reels/',
    next: (page) => page.keyboard.press('ArrowDown'),
    like: (page) => clickInViewport(page, 'svg[aria-label="Like"]'),
  },
};

async function latestReelUrl(page, handle) {
  if (!handle) return null;
  try {
    await page.goto(`https://www.instagram.com/${handle.replace(/^@/, '')}/reels/`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const link = page.locator('a[href*="/reel/"]').first();
    await link.waitFor({ timeout: 20000 });
    const href = await link.getAttribute('href');
    return href.startsWith('http') ? href : `https://www.instagram.com${href}`;
  } catch {
    return null;
  }
}
