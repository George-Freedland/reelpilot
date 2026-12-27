import { all, get, run, now } from './db.js';
import { platforms } from './platforms/index.js';
import { normalizeHashtags } from './captions.js';
import * as llm from './llm.js';

// Suggestions: what a project's own numbers say about what to post next.
// They are worked out after every analytics run. The rules below cost nothing;
// with AI assist on, a model also turns the same numbers into ideas, at most
// twice a day per project.

const KIND = { video: 'video', image: 'picture', text: 'text-only' };
const AI_EVERY_HOURS = 12;

const sum = (rows, key) => rows.reduce((n, r) => n + (r[key] || 0), 0);
const avg = (rows, key) => (rows.length ? sum(rows, key) / rows.length : 0);
const n0 = (v) => Math.round(v).toLocaleString('en-US');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const list = (items) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);
const nameOf = (id) => platforms[id]?.name || id;
const reactions = (r) => (r.likes || 0) + (r.comments || 0) + (r.shares || 0) + (r.saves || 0);
const shorten = (text, max = 60) => {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

/** Everything the rules (and the model) look at: published posts with their latest numbers. */
export function gather(projectId) {
  const posts = all(
    `SELECT x.id, x.campaign_id, x.platform, x.kind, x.finished_at, x.warmup_minutes, x.warmup_done_at, x.title AS post_title,
       c.imported, c.name AS campaign, c.title, c.description, c.hashtags, v.duration,
       m.views, m.likes, m.comments, m.shares, m.saves,
       (SELECT views FROM metrics WHERE post_id = x.id AND id < m.id ORDER BY id DESC LIMIT 1) AS views_before
     FROM posts x JOIN campaigns c ON c.id = x.campaign_id LEFT JOIN videos v ON v.id = x.video_id
     JOIN metrics m ON m.id = (SELECT MAX(id) FROM metrics WHERE post_id = x.id)
     WHERE x.project_id = ? AND x.status = 'published' ORDER BY x.id`, projectId,
  );
  const accounts = all(`SELECT id, platform, label, status FROM accounts WHERE project_id = ?`, projectId);
  const lastOut = get(`SELECT MAX(finished_at) AS at FROM posts WHERE project_id = ? AND status = 'published'`, projectId)?.at || null;
  return { posts, accounts, lastOut };
}

/** @returns {{ title: string, detail: string }[]} most useful first */
export function suggestionsFrom({ posts, accounts, lastOut }, today = Date.now()) {
  if (!posts.length) return [];
  const out = [];
  const add = (title, detail) => out.push({ title, detail });

  // Campaigns sent with ReelPilot, and the posts that were on the accounts before it.
  const sent = posts.filter((p) => !p.imported);
  const earlier = posts.filter((p) => p.imported);
  const campaigns = [...new Set(sent.map((p) => p.campaign_id))].map((id) => {
    const mine = sent.filter((p) => p.campaign_id === id);
    return { id, name: mine[0].campaign, hashtags: mine[0].hashtags, duration: mine[0].duration, posts: mine, views: sum(mine, 'views'), kinds: [...new Set(mine.map((p) => p.kind))] };
  });
  const titleOf = (p) => (p.imported ? shorten(p.post_title) || `an earlier ${KIND[p.kind]} post` : p.campaign);

  // Where the views are.
  const byPlatform = [...new Set(posts.map((p) => p.platform))]
    .map((id) => ({ id, rows: posts.filter((p) => p.platform === id) }))
    .map((g) => ({ ...g, avg: avg(g.rows, 'views'), views: sum(g.rows, 'views'), reactions: g.rows.reduce((n, r) => n + reactions(r), 0) }))
    .sort((a, b) => b.avg - a.avg);
  if (byPlatform.length > 1 && byPlatform[0].avg > 0 && byPlatform[0].avg >= byPlatform[1].avg * 1.25) {
    const [top, ...rest] = byPlatform;
    add(`Lead with ${nameOf(top.id)}`,
      `Its posts average ${n0(top.avg)} views, against ${list(rest.map((g) => `${n0(g.avg)} on ${nameOf(g.id)}`))}. Put your strongest clip there first, and consider posting there more often.`);
  }

  // Where people react, which is not always where the views are.
  const reacting = byPlatform.filter((g) => g.views >= 20).map((g) => ({ ...g, rate: g.reactions / g.views })).sort((a, b) => b.rate - a.rate);
  if (reacting.length > 1 && reacting[0].rate > 0 && reacting[0].rate >= reacting[1].rate * 1.25 && reacting[0].id !== byPlatform[0].id) {
    add(`${nameOf(reacting[0].id)} viewers react the most`,
      `${(reacting[0].rate * 100).toFixed(1)}% of views there turn into a like, comment, share or save, the highest of your platforms. End the text there with a question or a call to action.`);
  }

  // The campaign to repeat.
  const ranked = [...campaigns].sort((a, b) => b.views - a.views);
  if (ranked.length > 1 && ranked[0].views > 0) {
    const best = ranked[0];
    const others = avg(ranked.slice(1), 'views');
    const times = others > 0 ? best.views / others : 0;
    const tags = normalizeHashtags(best.hashtags || '').slice(0, 4).join(' ');
    const how = `It went out as ${best.kinds.map((k) => KIND[k]).join(' and ')}${best.duration && best.kinds.includes('video') ? `, a ${Math.round(best.duration)}-second clip` : ''}${tags ? `, tagged ${tags}` : ''}.`;
    add(`Make another like "${best.name}"`,
      `It is your best campaign so far with ${n0(best.views)} views${times >= 1.3 ? `, ${times.toFixed(1)} times the average of the others` : ''}. ${how} Reuse its opening and subject for the next one.`);
  }

  // The earlier post to build on.
  const old = earlier.filter((p) => p.views > 0).sort((a, b) => b.views - a.views);
  if (old.length >= 3) {
    const best = old[0];
    const others = avg(old.slice(1), 'views');
    if (best.views >= others * 1.5) {
      add(`Build on your top earlier post${best.post_title ? `: "${shorten(best.post_title)}"` : ''}`,
        `Of the ${old.length} earlier posts read in, this ${KIND[best.kind]} post on ${nameOf(best.platform)} has the most views: ${n0(best.views)}, ${(best.views / Math.max(1, others)).toFixed(1)} times the average of the others. Make a new campaign on the same subject.`);
    }
  }

  // Which format works.
  const byKind = Object.keys(KIND).map((k) => ({ k, rows: posts.filter((p) => p.kind === k) })).filter((g) => g.rows.length)
    .map((g) => ({ ...g, avg: avg(g.rows, 'views') })).sort((a, b) => b.avg - a.avg);
  if (byKind.length > 1 && byKind[0].avg >= byKind[1].avg * 1.25) {
    add(`${KIND[byKind[0].k][0].toUpperCase()}${KIND[byKind[0].k].slice(1)} posts do best`,
      `They average ${n0(byKind[0].avg)} views, against ${list(byKind.slice(1).map((g) => `${n0(g.avg)} for ${KIND[g.k]} posts`))}.`);
  }

  // Short or long clips.
  const clips = campaigns.filter((c) => c.duration && c.kinds.includes('video'));
  if (clips.length >= 4) {
    const cut = [...clips].sort((a, b) => a.duration - b.duration)[Math.floor(clips.length / 2)].duration;
    const short = clips.filter((c) => c.duration < cut);
    const long = clips.filter((c) => c.duration >= cut);
    if (short.length >= 2 && long.length >= 2) {
      const [s, l] = [avg(short, 'views'), avg(long, 'views')];
      if (Math.max(s, l) >= Math.min(s, l) * 1.3 && Math.max(s, l) > 0) {
        add(s > l ? `Keep clips under ${Math.round(cut)} seconds` : `Clips of ${Math.round(cut)} seconds or more do better`,
          `Campaigns with clips shorter than ${Math.round(cut)} seconds average ${n0(s)} views; longer ones average ${n0(l)}.`);
      }
    }
  }

  // When to post.
  const parts = [['in the morning', 5, 12], ['in the afternoon', 12, 17], ['in the evening', 17, 22], ['at night', 22, 29]];
  const partOf = (at) => {
    const h = new Date(at).getHours();
    return parts.find(([, from, to]) => (h >= from && h < to) || (h + 24 >= from && h + 24 < to))?.[0];
  };
  const timed = parts.map(([label]) => ({ label, rows: posts.filter((p) => p.finished_at && partOf(p.finished_at) === label) })).filter((g) => g.rows.length >= 2)
    .map((g) => ({ ...g, avg: avg(g.rows, 'views') })).sort((a, b) => b.avg - a.avg);
  if (timed.length > 1 && timed[0].avg >= timed[1].avg * 1.3) {
    add(`Post ${timed[0].label}`,
      `Posts that went out ${timed[0].label} average ${n0(timed[0].avg)} views, against ${list(timed.slice(1).map((g) => `${n0(g.avg)} ${g.label}`))}. Use the schedule field to hit that time.`);
  }

  // Does the warm-up pay off on the platforms that have a feed?
  const feedPosts = sent.filter((p) => platforms[p.platform]?.feed);
  const warm = feedPosts.filter((p) => p.warmup_done_at);
  const cold = feedPosts.filter((p) => !p.warmup_done_at);
  if (warm.length >= 2 && cold.length >= 2) {
    const [w, c] = [avg(warm, 'views'), avg(cold, 'views')];
    if (w >= c * 1.2) add('Keep warming up before you post', `Posts that went out after a feed warm-up average ${n0(w)} views, against ${n0(c)} without one.`);
    else if (c >= w * 1.2) add('The warm-up is not paying off yet', `Posts after a feed warm-up average ${n0(w)} views, against ${n0(c)} without one. It may not be worth the extra minutes.`);
  }

  // Hashtags that travel.
  const tagged = new Map();
  for (const c of campaigns) for (const tag of normalizeHashtags(c.hashtags || '')) tagged.set(tag, [...(tagged.get(tag) || []), c]);
  const overall = avg(campaigns, 'views');
  const tags = [...tagged].filter(([, cs]) => cs.length >= 2 && cs.length < campaigns.length).map(([tag, cs]) => ({ tag, avg: avg(cs, 'views'), n: cs.length })).sort((a, b) => b.avg - a.avg);
  if (tags.length && overall > 0 && tags[0].avg >= overall * 1.3) {
    add(`Use ${tags[0].tag} again`, `The ${plural(tags[0].n, 'campaign')} tagged ${tags[0].tag} average ${n0(tags[0].avg)} views, against ${n0(overall)} across all campaigns.`);
  }

  // Something still being shown.
  const rising = posts.filter((p) => p.views_before != null && p.views - p.views_before >= 10 && p.views - p.views_before >= p.views_before * 0.2)
    .sort((a, b) => (b.views - b.views_before) - (a.views - a.views_before))[0];
  if (rising) {
    add(`"${titleOf(rising)}" is still climbing on ${nameOf(rising.platform)}`,
      `It gained ${n0(rising.views - rising.views_before)} views since the previous collection (${n0(rising.views_before)} to ${n0(rising.views)}). Reply to its comments and post a follow-up on the same subject while it is being shown.`);
  }

  // Things not tried yet.
  const connected = accounts.filter((a) => a.status === 'connected' && a.platform !== 'sandbox');
  const unused = [...new Set(connected.filter((a) => !posts.some((p) => p.platform === a.platform)).map((a) => a.platform))];
  if (unused.length) {
    add(`Nothing published on ${list(unused.map(nameOf))} yet`, `${unused.length === 1 ? 'That account is' : 'Those accounts are'} connected but ${unused.length === 1 ? 'has' : 'have'} no published post. Include ${unused.length === 1 ? 'it' : 'them'} in the next campaign to see how the same content does there.`);
  }
  const takesText = [...new Set(connected.filter((a) => (platforms[a.platform]?.kinds || []).includes('text')).map((a) => a.platform))];
  if (takesText.length && !posts.some((p) => p.kind === 'text') && campaigns.length >= 2) {
    add(`Try a text-only post on ${list(takesText.map(nameOf))}`, 'Every campaign so far was a video or a picture. A short text post between videos keeps the account active and shows whether your audience there reads as well as watches.');
  }

  // How often.
  const days = lastOut ? Math.floor((today - new Date(lastOut).getTime()) / 86.4e6) : 0;
  if (days >= 7) add(`Nothing has gone out for ${days} days`, 'Accounts that post regularly are shown more. Schedule the next campaign now, even a short one.');

  const top = out.slice(0, 6);
  if (campaigns.length < 3 && earlier.length < 5) {
    const what = campaigns.length || !earlier.length ? plural(campaigns.length, 'campaign') : plural(earlier.length, 'earlier post');
    const one = (campaigns.length || earlier.length) === 1;
    top.push({ title: 'These are early signals', detail: `Only ${what} ${one ? 'has' : 'have'} numbers so far. Comparisons become reliable after three or more campaigns, ideally posted on different days.` });
  }
  return top;
}

const earlierFact = (p) => ({
  platform: nameOf(p.platform), format: KIND[p.kind], text: shorten(p.post_title, 200) || null, postedAt: p.finished_at,
  views: p.views, likes: p.likes, comments: p.comments, shares: p.shares, saves: p.saves,
});

/** The numbers in a compact form for the model. */
export function factsFor(project, data) {
  const { accounts } = data;
  const posts = data.posts.filter((p) => !p.imported);
  const earlier = data.posts.filter((p) => p.imported).sort((a, b) => (b.views || 0) - (a.views || 0));
  const campaigns = [...new Set(posts.map((p) => p.campaign_id))].map((id) => {
    const mine = posts.filter((p) => p.campaign_id === id);
    const c = mine[0];
    return {
      name: c.campaign, title: c.title, text: (c.description || '').slice(0, 300), hashtags: c.hashtags, videoSeconds: c.duration ? Math.round(c.duration) : null,
      posts: mine.map((p) => ({
        platform: nameOf(p.platform), format: KIND[p.kind], postedAt: p.finished_at, warmedUp: !!p.warmup_done_at,
        views: p.views, likes: p.likes, comments: p.comments, shares: p.shares, saves: p.saves, viewsAtPreviousReading: p.views_before,
      })),
    };
  });
  return {
    project: project.name,
    connectedAccounts: accounts.filter((a) => a.status === 'connected').map((a) => `${nameOf(a.platform)} (takes ${(platforms[a.platform]?.kinds || ['video']).map((k) => KIND[k]).join(', ')})`),
    campaigns,
    // What was on the accounts before ReelPilot: the most viewed, and the least viewed for contrast.
    earlierPosts: earlier.length ? {
      count: earlier.length,
      averageViews: Math.round(avg(earlier, 'views')),
      mostViewed: earlier.slice(0, 15).map(earlierFact),
      leastViewed: earlier.length > 20 ? earlier.slice(-5).map(earlierFact) : [],
    } : null,
    findings: suggestionsFrom(data).map((s) => `${s.title}: ${s.detail}`),
  };
}

const read = (row) => ({
  items: JSON.parse(row.items), aiItems: JSON.parse(row.ai_items), aiAt: row.ai_at, at: row.created_at,
});

/**
 * Works the suggestions out again and saves them. With `ai`, and AI assist on
 * for the project's owner, the model also writes its ideas, at most every 12 hours.
 */
export async function refreshSuggestions(projectId, { ai = false } = {}) {
  const project = get('SELECT p.*, u.ai_enabled FROM projects p JOIN users u ON u.id = p.user_id WHERE p.id = ?', projectId);
  if (!project) return null;
  const data = gather(projectId);
  const items = suggestionsFrom(data);
  run(
    `INSERT INTO suggestions (project_id, items, created_at) VALUES (?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET items = excluded.items, created_at = excluded.created_at`,
    projectId, JSON.stringify(items), now(),
  );
  const row = get('SELECT * FROM suggestions WHERE project_id = ?', projectId);
  const due = !row.ai_at || Date.now() - new Date(row.ai_at).getTime() >= AI_EVERY_HOURS * 3.6e6;
  if (ai && project.ai_enabled && data.posts.length && due) {
    try {
      const written = await llm.writeSuggestions(project.user_id, factsFor(project, data));
      run('UPDATE suggestions SET ai_items = ?, ai_at = ? WHERE project_id = ?', JSON.stringify(written), now(), projectId);
    } catch (err) {
      if (!(err instanceof llm.AiUnavailable)) console.error(`[suggestions ${projectId}]`, err.message);
    }
  }
  return read(get('SELECT * FROM suggestions WHERE project_id = ?', projectId));
}

/** The saved suggestions, worked out on the spot the first time. */
export async function currentSuggestions(projectId) {
  const row = get('SELECT * FROM suggestions WHERE project_id = ?', projectId);
  return row ? read(row) : refreshSuggestions(projectId);
}
