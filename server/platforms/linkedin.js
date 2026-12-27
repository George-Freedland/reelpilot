import { uploadTimeout } from '../browser/flow.js';
import { countsFromText } from './util.js';

export default {
  id: 'linkedin',
  name: 'LinkedIn',
  color: '#0a66c2',
  loginUrl: 'https://www.linkedin.com/login',
  cookieUrl: 'https://www.linkedin.com',
  sessionCookies: ['li_at'],
  limits: { caption: 3000 },
  usesTitle: false,
  notes: 'Posts to your personal feed. To post as a company page, set the account\'s start page to that page\'s admin "Create a post" address.',

  async detectHandle(page) {
    await page.goto('https://www.linkedin.com/in/me/', { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForURL(/linkedin\.com\/in\/(?!me\/)/, { timeout: 10000 }).catch(() => {});
    return /linkedin\.com\/in\/([^/?#]+)/.exec(page.url())?.[1]?.replace(/^me$/, '') || null;
  },

  async upload(flow, { video, text, account }) {
    const { page } = flow;
    await flow.goto(account.start_url || 'https://www.linkedin.com/feed/');
    await flow.click('add-video', 'the Video button in the "Start a post" box', [
      'button[aria-label="Add a video"]', 'button[aria-label*="video" i]', '.share-box-feed-entry__top-bar button:has-text("Video")', 'button:has-text("Video")',
    ], { timeout: 30000 });
    await flow.attach('file', 'the video file chooser', [
      'input#media-editor-file-selector__file-input', 'input[type="file"][accept*="video"]', 'input[type="file"]',
    ], video.file_path);
    flow.progress('Uploading the file');

    await flow.click('next', 'the Next button in the video editor', [
      'button[aria-label="Next"]', '.share-box-footer__primary-btn', 'div[role="dialog"] button:text-is("Next")',
    ], { enabled: true, timeout: uploadTimeout(video.size) });

    await flow.write('caption', 'the post text box', [
      'div.ql-editor[contenteditable="true"]', 'div[role="dialog"] div[role="textbox"][contenteditable="true"]',
    ], text.caption);

    const clicked = await flow.publish('publish', 'the Post button', [
      'button.share-actions__primary-action', 'div[role="dialog"] button:text-is("Post")',
    ], { timeout: uploadTimeout(video.size) });
    if (!clicked) return { url: null };

    flow.progress('Waiting for LinkedIn to accept the post');
    const toast = await flow.waitFor('published', 'the "Post successful" notice', [
      '.artdeco-toast-item a[href*="/feed/update/"]', 'a[href*="/feed/update/"]:has-text("View post")',
      '.artdeco-toast-item:has-text("Post successful")', '.artdeco-toast-item:has-text("processing")', '.artdeco-toast-item',
    ], { timeout: uploadTimeout(video.size) + 60000 });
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
};
