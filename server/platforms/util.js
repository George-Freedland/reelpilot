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
