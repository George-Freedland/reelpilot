import { OPTIONS } from '../config.js';
import instagram from './instagram.js';
import tiktok from './tiktok.js';
import youtube from './youtube.js';
import x from './x.js';
import linkedin from './linkedin.js';
import sandbox from './sandbox.js';

const list = [instagram, tiktok, youtube, x, linkedin, ...(OPTIONS.sandbox ? [sandbox] : [])];

export const platforms = Object.fromEntries(list.map((p) => [p.id, p]));

export const platformList = () => list.map((p) => ({
  id: p.id,
  name: p.name,
  color: p.color,
  limits: p.limits,
  usesTitle: !!p.usesTitle,
  notes: p.notes || '',
  // What this platform can be sent: a video, a picture, text only.
  kinds: p.kinds || ['video'],
  // The feed a warm-up watches on this platform, if it has one.
  feed: p.feed?.name || null,
  // Whether a warm-up can leave comments there, and whether a clip's caption can be read to write one.
  comments: !!p.feed?.comment,
  readsClips: !!p.feed?.caption,
}));

/** True when the account's saved browser profile still holds the platform's sign-in cookie. */
export async function isSignedIn(context, platform) {
  const cookies = await context.cookies(platform.cookieUrl);
  const live = (c) => c.value && (c.expires === -1 || c.expires * 1000 > Date.now());
  return platform.sessionCookies.some((name) => cookies.some((c) => c.name === name && live(c)));
}
