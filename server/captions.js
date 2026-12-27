import { platforms } from './platforms/index.js';

// Turns one video's title, description and hashtags into the text each
// platform expects. This is plain string work, so it costs no tokens; the AI
// rewrite in llm.js is optional and stores its result in `overrides`.

export function normalizeHashtags(input) {
  const seen = new Set();
  const out = [];
  for (const raw of String(input || '').split(/[\s,]+/)) {
    const tag = raw.replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '');
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    out.push(`#${tag}`);
  }
  return out;
}

const URL_RE = /https?:\/\/\S+/g;

/** X counts every link as 23 characters whatever its real length. */
export function xLength(text) {
  return [...text.replace(URL_RE, 'x'.repeat(23))].length;
}

export function truncate(text, limit, measure = (t) => [...t].length) {
  if (measure(text) <= limit) return text;
  const chars = [...text];
  let cut = chars.length;
  while (cut > 0 && measure(chars.slice(0, cut).join('')) > limit - 1) cut--;
  let short = chars.slice(0, cut).join('');
  const space = short.lastIndexOf(' ');
  if (space > cut * 0.6) short = short.slice(0, space);
  return `${short.trimEnd()}…`;
}

const joinBlocks = (...blocks) => blocks.map((b) => (b || '').trim()).filter(Boolean).join('\n\n');
const withoutShortsTag = (s) => String(s || '').replace(/\s*#shorts\b/gi, '').trim();

function forX(title, description, tags, limit) {
  const fits = (t) => xLength(t) <= limit;
  let body = joinBlocks(title, description);
  if (!fits(body)) {
    // Keep the hook and any link; drop the long description.
    const links = (description.match(URL_RE) || []).slice(0, 1).join(' ');
    body = joinBlocks(title, links);
    if (!fits(body)) body = truncate(title || description, limit, xLength);
  }
  let line = '';
  for (const tag of tags) {
    const next = line ? `${line} ${tag}` : tag;
    if (!fits(joinBlocks(body, next))) break;
    line = next;
  }
  return joinBlocks(body, line);
}

/**
 * @returns {{ title: string, caption: string }} text for one platform
 */
export function compose(platformId, video) {
  const platform = platforms[platformId];
  const limits = platform?.limits || {};
  const overrides = typeof video.overrides === 'string' ? safeJson(video.overrides) : video.overrides || {};
  const custom = overrides[platformId] || {};

  const baseTitle = (video.title || '').trim() || String(video.original_name || '').replace(/\.[^.]+$/, '');
  const description = (video.description || '').trim();
  const tags = normalizeHashtags(video.hashtags);

  let title = '';
  let caption;
  if (platformId === 'youtube') {
    title = baseTitle;
    caption = joinBlocks(description, tags.join(' '));
  } else if (platformId === 'x') {
    caption = forX(withoutShortsTag(baseTitle), description, tags, limits.caption || 280);
  } else if (platform?.usesTitle) {
    title = withoutShortsTag(baseTitle);
    caption = joinBlocks(description, tags.join(' '));
  } else {
    caption = joinBlocks(withoutShortsTag(baseTitle), description, tags.join(' '));
  }

  if (custom.title) title = custom.title;
  if (custom.caption) caption = custom.caption;

  if (limits.title && title) title = truncate(title, limits.title);
  if (limits.caption) caption = truncate(caption, limits.caption, platformId === 'x' ? xLength : undefined);
  return { title, caption };
}

function safeJson(text) {
  try {
    return JSON.parse(text) || {};
  } catch {
    return {};
  }
}
