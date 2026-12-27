/** "1,234" -> 1234, "1.2K" -> 1200, "3.4M" -> 3400000. Returns null when there is no number. */
export function parseCount(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : null;
  const m = /(\d[\d.,]*)\s*([KMB])?/i.exec(String(value).replace(/\u00a0/g, ' '));
  if (!m) return null;
  let digits = m[1];
  const suffix = (m[2] || '').toUpperCase();
  if (suffix) {
    // "1,2K" (comma decimal) and "1.2K" both mean one point two thousand.
    digits = digits.replace(',', '.');
  } else {
    digits = digits.replace(/[.,](?=\d{3}\b)/g, '').replace(',', '.');
  }
  const n = parseFloat(digits);
  if (!Number.isFinite(n)) return null;
  const scale = { K: 1e3, M: 1e6, B: 1e9 }[suffix] || 1;
  return Math.round(n * scale);
}

/** Pulls "<number> <word>" pairs out of free text, e.g. "12 likes, 3 comments". */
export function countsFromText(text, words) {
  const out = {};
  for (const [key, pattern] of Object.entries(words)) {
    const m = new RegExp(`(\\d[\\d.,]*\\s*[KMB]?)\\s*(?:${pattern})\\b`, 'i').exec(text || '');
    if (m) out[key] = parseCount(m[1]);
  }
  return out;
}

export const hasAnyMetric = (m) => !!m && ['views', 'likes', 'comments', 'shares', 'saves'].some((k) => Number.isFinite(m[k]));

export const clean = (m) => {
  const out = {};
  for (const k of ['views', 'likes', 'comments', 'shares', 'saves']) {
    out[k] = Number.isFinite(m?.[k]) ? Math.max(0, Math.round(m[k])) : null;
  }
  return out;
};

/** The post links showing on a profile page, newest first as the site lists them. */
export async function profileLinks(page, url, selector, { timeout = 15000 } = {}) {
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.locator(selector).first().waitFor({ timeout }).catch(() => {});
    return await page.evaluate((sel) => [...document.querySelectorAll(sel)].slice(0, 40).map((a) => a.href).filter(Boolean), selector);
  } catch {
    return [];
  }
}

/**
 * The link of the post that was just made: the first one on the profile that was
 * not there before. A pinned or older post is never mistaken for the new one; if
 * the new one has not shown up after a few looks, the answer is null.
 */
export async function newPostLink(page, url, selector, before, key = (href) => href, { tries = 6, pause = 7000 } = {}) {
  const known = new Set(before.map(key));
  for (let i = 0; i < tries; i++) {
    const links = await profileLinks(page, url, selector, { timeout: 12000 });
    // Nothing was seen beforehand yet several posts are here now: the first look
    // must have failed, so there is no telling which one is new.
    if (!known.size && new Set(links.map(key)).size > 1) return null;
    const fresh = links.find((href) => !known.has(key(href)));
    if (fresh) return fresh;
    await page.waitForTimeout(pause);
  }
  return null;
}

/**
 * What a profile page lists: one row per element matching `selector`, read as the
 * page is scrolled until `limit` different links are found or nothing new loads.
 * Each row has the link, the texts around it, and a date when the page shows one.
 */
export async function listTiles(page, url, selector, limit = 30) {
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  } catch {
    return [];
  }
  await page.locator(selector).first().waitFor({ timeout: 15000 }).catch(() => {});
  const found = new Map();
  let idle = 0;
  for (let round = 0; round < 25 && idle < 3; round += 1) {
    const rows = await page.evaluate((sel) => [...document.querySelectorAll(sel)].map((a) => {
      const box = a.closest('article') || a;
      const clip = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);
      return {
        href: a.href || a.getAttribute('data-href') || '',
        text: clip(a.innerText, 300),
        alt: clip(a.querySelector('img[alt]')?.alt, 300),
        label: clip(a.getAttribute('aria-label') || a.getAttribute('title'), 300),
        time: box.querySelector('time[datetime]')?.getAttribute('datetime') || null,
        body: clip(box.querySelector('[data-testid="tweetText"], div[lang]')?.innerText, 300),
        video: !!box.querySelector('video, [data-testid="videoPlayer"], [data-testid="videoComponent"], img[src*="video_thumb"]'),
        photo: !!box.querySelector('[data-testid="tweetPhoto"] img, img[src*="pbs.twimg.com/media/"]'),
      };
    }), selector).catch(() => []);
    const before = found.size;
    for (const row of rows) {
      if (!row.href) continue;
      const had = found.get(row.href);
      if (!had) {
        found.set(row.href, row);
        continue;
      }
      // A tile often has two links to the same post (its picture and its title): keep the most of both.
      for (const key of ['text', 'alt', 'label', 'body']) if (row[key].length > had[key].length) had[key] = row[key];
      had.time ||= row.time;
      had.video ||= row.video;
      had.photo ||= row.photo;
    }
    idle = found.size === before ? idle + 1 : 0;
    if (found.size >= limit) break;
    await page.evaluate(() => window.scrollBy(0, window.innerHeight * 2)).catch(() => {});
    await page.waitForTimeout(1300);
  }
  return [...found.values()];
}

/** Keeps the first row for each post id, at most `limit` of them. */
export function uniquePosts(items, limit) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item || !item.key || seen.has(item.key)) continue;
    seen.add(item.key);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

/** An ISO date, or null when the value is not a believable posting date. */
export function postDate(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < Date.UTC(2005, 0, 1) || n > Date.now() + 86.4e6) return null;
  return new Date(n).toISOString();
}

/** A post title from whatever text a profile tile carries: one line, no trailing hashtags run. */
export const tileTitle = (...texts) => {
  const text = texts.find((t) => t && t.trim()) || '';
  return text.replace(/\s+/g, ' ').trim().slice(0, 140);
};

/** Clicks the first match of `selector` that is actually inside the viewport. */
export async function clickInViewport(page, selector) {
  return page.evaluate((sel) => {
    const vh = window.innerHeight;
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      const mid = r.top + r.height / 2;
      if (r.width > 0 && mid > 0 && mid < vh) {
        const target = el.closest('button, [role="button"], a') || el;
        target.click();
        return true;
      }
    }
    return false;
  }, selector);
}

/** The text of the first element matching `selector` whose middle is on screen. */
export async function textInViewport(page, selector, max = 400) {
  return page.evaluate(({ sel, max: limit }) => {
    const vh = window.innerHeight;
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      const mid = r.top + r.height / 2;
      const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (r.width > 0 && mid > 0 && mid < vh && text) return text.slice(0, limit);
    }
    return '';
  }, { sel: selector, max });
}

/**
 * Leaves one comment on the clip in view: open its comments, type, send, close.
 * Each step is a selector for the element on screen. True when the comment was sent.
 */
export async function commentOnClip(page, text, { open, box, send, close }) {
  const pause = (ms) => page.waitForTimeout(ms);
  const onScreen = (selector) => page.evaluateHandle((sel) => {
    const vh = window.innerHeight;
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      const mid = r.top + r.height / 2;
      if (r.width > 0 && r.height > 0 && mid > 0 && mid < vh) return el;
    }
    return null;
  }, selector).then((handle) => handle.asElement());
  if (open && !(await clickInViewport(page, open))) return false;
  let sent = false;
  try {
    let input = null;
    for (let tries = 0; tries < 16 && !input; tries += 1) {
      input = await onScreen(box);
      if (!input) await pause(500);
    }
    if (!input) return false;
    await input.click();
    await pause(300);
    await page.keyboard.type(text, { delay: 30 });
    await pause(500);
    if (!send || !(await clickInViewport(page, send))) await page.keyboard.press('Enter');
    await pause(1500);
    sent = true;
  } catch {
    // A panel that would not open or take text: no comment this time.
  } finally {
    if (close) {
      if (!(await clickInViewport(page, close).catch(() => false))) await page.keyboard.press('Escape').catch(() => {});
      await pause(400);
    }
  }
  return sent;
}
