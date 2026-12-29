import { parseCount, postDate } from './util.js';

// Reading what people wrote under the account's own posts. Every platform's reader
// returns rows of { key, author, text, likes, replies, postedAt }, or null when the
// comments could not be read, so "no comments" and "could not look" stay different.

const UNITS = { s: 1e3, m: 6e4, h: 3.6e6, d: 86.4e6, w: 6.048e8, mo: 2.592e9, y: 3.1536e10 };
const unitOf = (word) => (/^mo/i.test(word) ? 'mo' : word[0].toLowerCase());

/** "7 years ago", "3 days ago (edited)", "8h" or "2w" as a rough ISO date; null when it says something else. */
export function agoToDate(text, from = Date.now()) {
  const m = /^\s*(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w|months?|mos?|years?|yrs?|y)\b/i.exec(text || '');
  return m ? postDate(from - Number(m[1]) * UNITS[unitOf(m[2])]) : null;
}

const count = (v) => parseCount(v) ?? null;
const seconds = (v) => (Number(v) ? postDate(Number(v) * 1000) : null);

/** Tidies rows from a reader: one per key, at most `limit`, none without an author. */
export function tidyComments(rows, limit) {
  const seen = new Map();
  for (const r of rows) {
    if (!r?.key || !r.author || seen.has(String(r.key))) continue;
    seen.set(String(r.key), {
      key: String(r.key).slice(0, 200),
      author: String(r.author).trim().slice(0, 100),
      text: String(r.text || '').trim().slice(0, 2000),
      likes: count(r.likes),
      replies: count(r.replies),
      postedAt: r.postedAt || null,
    });
    if (seen.size >= limit) break;
  }
  return [...seen.values()];
}

/** Every value stored under a key matching `pattern`, however deep in `data`. */
export function valuesUnder(data, pattern, out = []) {
  if (Array.isArray(data)) for (const item of data) valuesUnder(item, pattern, out);
  else if (data && typeof data === 'object') {
    for (const [key, value] of Object.entries(data)) {
      if (pattern.test(key)) out.push(value);
      else valuesUnder(value, pattern, out);
    }
  }
  return out;
}

const CODE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
/** The number behind an Instagram short code: "Dhg9rsMBgo0" is post 4062518147109227060. */
const mediaId = (code) => String([...code].reduce((n, c) => n * 64n + BigInt(CODE.indexOf(c)), 0n));

/** The post's comments in the data Instagram sends its page. Null when that data holds no list for this very post. */
export function instagramComments(payloads, code) {
  const id = mediaId(code);
  const lists = valuesUnder(payloads, /^comments_media$/)
    .filter((m) => String(m?.id).replace(/^\D+/, '') === id)
    .map((m) => m.comments_connection?.edges?.map((e) => e.node)).filter(Array.isArray);
  if (!lists.length) return null;
  return lists.flat().filter(Boolean).map((c) => ({
    key: c.pk || c.id, author: c.user?.username && `@${c.user.username}`, text: c.text,
    likes: c.comment_like_count, replies: c.child_comment_count, postedAt: seconds(c.created_at),
  }));
}

/** Comments in the answers TikTok's page gets for its comment list. */
export function tiktokComments(payloads) {
  const lists = payloads.filter((p) => p && 'comments' in p).map((p) => p.comments || []);
  if (!lists.length) return null;
  return lists.flat().map((c) => ({
    key: c.cid, author: c.user?.unique_id && `@${c.user.unique_id}`, text: c.text,
    likes: c.digg_count, replies: c.reply_comment_total, postedAt: seconds(c.create_time),
  }));
}

/** Keeps the JSON a page receives from addresses matching `pattern`, from now until stop(). */
export function captureJson(page, pattern) {
  const reads = [];
  const onResponse = (res) => {
    if (pattern.test(res.url())) reads.push(res.text().then((t) => JSON.parse(t.replace(/^for \(;;\);/, ''))).catch(() => null));
  };
  page.on('response', onResponse);
  return {
    async stop() {
      page.off('response', onResponse);
      return (await Promise.all(reads)).filter(Boolean);
    },
  };
}
