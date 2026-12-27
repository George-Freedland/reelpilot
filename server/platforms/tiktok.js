import { uploadTimeout } from '../browser/flow.js';
import { parseCount } from './util.js';

export default {
  id: 'tiktok',
  name: 'TikTok',
  color: '#fe2c55',
  loginUrl: 'https://www.tiktok.com/login',
  cookieUrl: 'https://www.tiktok.com',
  sessionCookies: ['sessionid'],
  limits: { caption: 2200 },
  usesTitle: false,

  async detectHandle(page) {
    await page.goto('https://www.tiktok.com/profile', { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForURL(/tiktok\.com\/@/, { timeout: 10000 }).catch(() => {});
    return /tiktok\.com\/(@[\w.]+)/.exec(page.url())?.[1] || null;
  },

  async upload(flow, { video, text, account }) {
    const { page } = flow;
    await flow.goto('https://www.tiktok.com/tiktokstudio/upload?from=webapp');
    await flow.attach('file', 'the video file chooser', [
      'input[type="file"][accept*="video"]', 'input[type="file"]',
    ], video.file_path, { timeout: 40000 });
    flow.progress('Uploading the file');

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

    const clicked = await flow.publish('publish', 'the Post button', [
      'button[data-e2e="post_video_button"]', 'button:text-is("Post")',
    ], { timeout: uploadTimeout(video.size) });
    if (!clicked) return { url: null };

    // TikTok sometimes asks to confirm while its content check is still running.
    await flow.click('post-now', 'the "Post now" confirmation', [
      'button:text-is("Post now")', 'div[role="dialog"] button:has-text("Post now")',
    ], { optional: true, timeout: 6000 });

    await flow.until('the "published" confirmation', async () =>
      /tiktokstudio\/content|\/manage/.test(page.url())
      || page.locator('text=/Video published|has been uploaded|Your video is being uploaded|Manage posts/i').first().isVisible(),
    180000);

    return { url: await latestVideoUrl(page, account.handle) };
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

  feed: {
    name: 'For You feed',
    url: 'https://www.tiktok.com/foryou',
    next: (page) => page.keyboard.press('ArrowDown'),
    like: async (page) => {
      await page.keyboard.press('l');
      return true;
    },
  },
};

async function latestVideoUrl(page, handle) {
  try {
    if (handle) {
      const at = handle.startsWith('@') ? handle : `@${handle}`;
      await page.goto(`https://www.tiktok.com/${at}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
      const link = page.locator('[data-e2e="user-post-item"] a[href*="/video/"]').first();
      await link.waitFor({ timeout: 20000 });
      return await link.getAttribute('href');
    }
    const link = page.locator('a[href*="/video/"]').first();
    await link.waitFor({ timeout: 15000 });
    const href = await link.getAttribute('href');
    return href?.startsWith('http') ? href : `https://www.tiktok.com${href}`;
  } catch {
    return null;
  }
}
