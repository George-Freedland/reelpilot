import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// Point the app at a throwaway data folder before anything imports config.js.
process.env.REELPILOT_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'reelpilot-unit-'));

const { compose, normalizeHashtags, truncate, xLength } = await import('../server/captions.js');
const { parseCount, countsFromText } = await import('../server/platforms/util.js');
const { parseCaptionSheet } = await import('../server/media.js');
const { encrypt, decrypt, hashPassword, verifyPassword } = await import('../server/crypto.js');

const video = {
  original_name: '01-founders.mp4',
  title: 'Find investors who actually fit your startup #shorts',
  description: 'Stop cold-emailing the wrong investors. On SeedHub you pick your startup and see investors ranked by stage, sector and geography. Send a personal note, and chat as soon as they accept.\n\nCreate your free profile: https://seedhub.ai',
  hashtags: '#startup #fundraising founders, #venturecapital #Startup',
  overrides: '{}',
};

test('hashtags are normalised and de-duplicated', () => {
  assert.deepEqual(normalizeHashtags(video.hashtags), ['#startup', '#fundraising', '#founders', '#venturecapital']);
});

test('YouTube keeps the title and puts hashtags in the description', () => {
  const t = compose('youtube', video);
  assert.equal(t.title, video.title);
  assert.ok(t.caption.endsWith('#startup #fundraising #founders #venturecapital'));
});

test('Instagram and TikTok lead with the hook, without the #shorts tag', () => {
  for (const id of ['instagram', 'tiktok', 'linkedin']) {
    const t = compose(id, video);
    assert.equal(t.title, '');
    assert.ok(t.caption.startsWith('Find investors who actually fit your startup\n\nStop cold-emailing'), id);
    assert.ok(!/#shorts/i.test(t.caption));
  }
});

test('X stays within 280 characters and keeps the link', () => {
  const t = compose('x', video);
  assert.ok(xLength(t.caption) <= 280, `${xLength(t.caption)} characters`);
  assert.match(t.caption, /https:\/\/seedhub\.ai/);
  assert.match(t.caption, /#startup/);
});

test('a per-platform override wins', () => {
  const t = compose('x', { ...video, overrides: JSON.stringify({ x: { caption: 'Custom text' } }) });
  assert.equal(t.caption, 'Custom text');
});

test('truncate cuts on a word and adds an ellipsis', () => {
  const out = truncate('one two three four five', 14);
  assert.ok(out.length <= 14);
  assert.ok(out.endsWith('…'));
});

test('counts are parsed from the formats platforms use', () => {
  assert.equal(parseCount('1,234'), 1234);
  assert.equal(parseCount('1.2K'), 1200);
  assert.equal(parseCount('3,4M'), 3400000);
  assert.equal(parseCount('12'), 12);
  assert.equal(parseCount('1.234.567'), 1234567);
  assert.equal(parseCount('no number'), null);
  assert.deepEqual(
    countsFromText('3 replies, 2 reposts, 14 likes, 1 bookmark, 1.5K views', { views: 'views?', likes: 'likes?', comments: 'repl(?:y|ies)', shares: 'reposts?', saves: 'bookmarks?' }),
    { views: 1500, likes: 14, comments: 3, shares: 2, saves: 1 },
  );
});

test('a caption sheet is read per file', () => {
  const sheet = parseCaptionSheet([
    '# Shorts', '', 'Intro text.', '', '---', '',
    '## 1. `01-a.mp4`', '', '**Title:** First #shorts', '', '**Description:**', 'Body line.', '', 'Link: https://example.com', '', '**Hashtags:** #a #b', '', '---', '',
    '## 2. `02-b.mp4`', '', '**Title:** Second', '', '**Description:** One line.', '', '**Hashtags:** #c',
  ].join('\n'));
  assert.deepEqual(Object.keys(sheet), ['01-a.mp4', '02-b.mp4']);
  assert.equal(sheet['01-a.mp4'].title, 'First #shorts');
  assert.equal(sheet['01-a.mp4'].description, 'Body line.\n\nLink: https://example.com');
  assert.equal(sheet['01-a.mp4'].hashtags, '#a #b');
  assert.equal(sheet['02-b.mp4'].description, 'One line.');
});

test('secrets round-trip and passwords verify', () => {
  const blob = encrypt('sk-ant-test-value');
  assert.notEqual(blob, 'sk-ant-test-value');
  assert.equal(decrypt(blob), 'sk-ant-test-value');
  const hash = hashPassword('correct horse');
  assert.ok(verifyPassword('correct horse', hash));
  assert.ok(!verifyPassword('wrong horse', hash));
});

// --- videos the assistant makes ---------------------------------------------------------

const { normalizeStoryboard, storyboardHtml, DEFAULT_STYLE } = await import('../server/studio/render.js');

test('a storyboard is tidied, timed and limited', () => {
  const sb = normalizeStoryboard({
    scenes: [
      { headline: '  Find   *investors* ', bullets: ['a', '', 'b', 'c', 'd', 'e'], seconds: 99, animation: 'spin' },
      { headline: 'Second scene with a few more words to read', align: 'left', animation: 'zoom' },
    ],
    style: { accent: 'not-a-colour', brand: 'SeedHub' },
  });
  assert.equal(sb.format, 'vertical');
  assert.deepEqual([sb.width, sb.height], [1080, 1920]);
  assert.equal(sb.scenes[0].headline, 'Find *investors*');
  assert.deepEqual(sb.scenes[0].bullets, ['a', 'b', 'c', 'd']);
  assert.equal(sb.scenes[0].seconds, 12, 'a scene is capped at 12 seconds');
  assert.equal(sb.scenes[0].animation, 'rise', 'an unknown animation falls back');
  assert.equal(sb.scenes[1].align, 'left');
  assert.ok(sb.scenes[1].seconds > 3, 'a scene with no length gets time to be read');
  assert.equal(sb.duration, sb.scenes[0].seconds + sb.scenes[1].seconds);
  assert.equal(sb.style.accent, DEFAULT_STYLE.accent, 'a bad colour is ignored');

  assert.throws(() => normalizeStoryboard({ scenes: [] }), /at least one scene/);
  assert.throws(() => normalizeStoryboard({ scenes: [{ body: 'no headline' }] }), /headline or an image/);
  assert.throws(() => normalizeStoryboard({ scenes: Array.from({ length: 25 }, () => ({ headline: 'x' })) }), /At most/);
  assert.throws(() => normalizeStoryboard({ scenes: Array.from({ length: 11 }, () => ({ headline: 'x', seconds: 12 })) }), /limit is/);
});

test('a storyboard can only use files from the project video folder', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'reelpilot-assets-'));
  fs.writeFileSync(path.join(folder, 'logo.png'), 'png');
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reelpilot-other-')), 'secret.png');
  fs.writeFileSync(outside, 'png');
  fs.symlinkSync(outside, path.join(folder, 'link.png'));
  const one = (image) => normalizeStoryboard({ scenes: [{ image }] }, { assetsDir: folder });

  assert.equal(one('logo.png').scenes[0].image, fs.realpathSync(path.join(folder, 'logo.png')));
  assert.throws(() => one('../secret.png'));
  assert.throws(() => one(outside));
  assert.throws(() => one('link.png'), 'a link that points outside the folder is refused');
  assert.throws(() => one('missing.png'));
  assert.throws(() => normalizeStoryboard({ scenes: [{ headline: 'x' }], audio: 'logo.png' }, { assetsDir: folder }), 'a picture is not music');
});

test('text from a storyboard is escaped in the page that is filmed', () => {
  const html = storyboardHtml(normalizeStoryboard({
    scenes: [{ kicker: '<script>alert(1)</script>', headline: 'Fast & *easy* <b>', bullets: ['"quoted"'] }],
    style: { brand: '</style><img src=x onerror=alert(1)>' },
  }));
  assert.ok(!html.includes('<script>alert(1)'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('<em>easy</em>'), 'the *highlight* is kept');
});

test('the new post link is the one that was not on the profile before', async () => {
  const { profileLinks, newPostLink } = await import('../server/platforms/util.js');
  const fakePage = (lists) => {
    let looks = 0;
    return {
      goto: async () => {},
      locator: () => ({ first: () => ({ waitFor: async () => {} }) }),
      evaluate: async () => lists[Math.min(looks++, lists.length - 1)],
      waitForTimeout: async () => {},
    };
  };
  const id = (href) => /status\/(\d+)/.exec(href)[1];
  const pinned = ['https://x.com/a/status/1', 'https://x.com/a/status/2'];
  // The pinned post stays first; the new one shows up on a later look.
  const page = fakePage([pinned, pinned, ['https://x.com/a/status/1', 'https://x.com/a/status/9/analytics', 'https://x.com/a/status/2']]);
  const before = await profileLinks(page, 'u', 's');
  assert.equal(id(await newPostLink(page, 'u', 's', before, id)), '9');
  // Nothing new ever shows: no link, rather than an old post's.
  assert.equal(await newPostLink(fakePage([pinned]), 'u', 's', pinned, id, { tries: 2, pause: 0 }), null);
  // The first look failed, so there is no telling which post is new.
  assert.equal(await newPostLink(fakePage([pinned]), 'u', 's', [], id, { tries: 2, pause: 0 }), null);
});

test('a campaign plan checks what each platform can take', async () => {
  const { db } = await import('../server/db.js');
  const { planCampaign } = await import('../server/library.js');
  const user = db.prepare("INSERT INTO users (email, name, password_hash) VALUES ('plan@example.test', 'Plan', 'x')").run().lastInsertRowid;
  const project = { id: Number(db.prepare("INSERT INTO projects (user_id, name) VALUES (?, 'Plan')").run(user).lastInsertRowid), name: 'Plan' };
  const account = (platform) => Number(db.prepare("INSERT INTO accounts (project_id, platform, label, status) VALUES (?, ?, ?, 'connected')").run(project.id, platform, platform).lastInsertRowid);
  const [x, tiktok, instagram] = ['x', 'tiktok', 'instagram'].map(account);
  const clip = Number(db.prepare("INSERT INTO videos (project_id, original_name, file_path, title, description, hashtags, duration) VALUES (?, 'a.mp4', '/tmp/a.mp4', 'Saved title', 'Saved text', '#saved', 8)").run(project.id).lastInsertRowid);

  // Text only: no video needed, and only platforms that take text.
  const words = planCampaign(project, { title: 'Hello', description: 'Just words', targets: [{ accountId: x, kind: 'text' }] });
  assert.equal(words.video, null);
  assert.deepEqual(words.posts.map((p) => p.kind), ['text']);
  assert.throws(() => planCampaign(project, { description: 'Just words', targets: [{ accountId: tiktok, kind: 'text' }] }), /TikTok cannot take a text-only post/);
  assert.throws(() => planCampaign(project, { targets: [{ accountId: x, kind: 'text' }] }), /Write the text/);
  assert.throws(() => planCampaign(project, { description: 'x', targets: [{ accountId: instagram, kind: 'image' }] }), /Pick a video/);

  // One campaign can mix formats; text left out comes from the video.
  const mixed = planCampaign(project, { videoId: clip, pictureAt: 99, targets: [{ accountId: instagram, kind: 'image' }, { accountId: tiktok, kind: 'video' }, { accountId: x, kind: 'text' }] });
  assert.deepEqual(mixed.posts.map((p) => p.kind), ['image', 'video', 'text']);
  assert.equal(mixed.text.title, 'Saved title');
  assert.ok(mixed.pictureAt < 8, 'the picture is taken inside the video');
  assert.equal(mixed.name, 'Saved title');

  // "Everywhere" picks the connected accounts that can take the format.
  assert.deepEqual(planCampaign(project, { description: 'To all', kind: 'text', allConnected: true }).targets.map((t) => t.account.id), [x]);
  assert.equal(planCampaign(project, { videoId: clip, allConnected: true }).targets.length, 3);
  assert.throws(() => planCampaign(project, { videoId: clip, accountIds: [] }), /Pick at least one account/);

  // Warm-up: only where it was ticked and only on platforms with a feed; never longer than the limit.
  const warm = planCampaign(project, { videoId: clip, warmupMinutes: 99, targets: [{ accountId: instagram, kind: 'video', warmup: true }, { accountId: tiktok, kind: 'video' }, { accountId: x, kind: 'video', warmup: true }] });
  assert.deepEqual(warm.posts.map((p) => p.warmupMinutes), [15, 0, 0]);
  assert.equal(warm.warmupLikes, 3);
  assert.deepEqual(planCampaign(project, { videoId: clip, warmupMinutes: 2, allConnected: true }).posts.map((p) => [p.account.platform, p.warmupMinutes]),
    [['instagram', 2], ['tiktok', 2], ['x', 0]], 'without per-account choices, every account with a feed warms up');
  assert.ok(planCampaign(project, { videoId: clip, allConnected: true }).posts.every((p) => p.warmupMinutes === 0), 'no warm-up unless asked');
});

test('suggestions come from the numbers', async () => {
  const { suggestionsFrom } = await import('../server/insights.js');
  assert.deepEqual(suggestionsFrom({ posts: [], accounts: [], lastOut: null }), []);
  const at = (hour) => new Date(2026, 0, 5, hour).toISOString();
  const post = (campaign, platform, views, extra = {}) => ({
    campaign_id: campaign, campaign: `Campaign ${campaign}`, platform, kind: 'video', finished_at: at(9), hashtags: '#a', duration: 20,
    views, likes: 0, comments: 0, shares: 0, saves: 0, views_before: null, warmup_done_at: null, ...extra,
  });
  const accounts = [{ platform: 'instagram', status: 'connected' }, { platform: 'x', status: 'connected' }, { platform: 'linkedin', status: 'connected' }];
  const data = {
    accounts,
    lastOut: at(9),
    posts: [
      post(1, 'instagram', 900, { likes: 9 }), post(1, 'x', 100, { likes: 20 }),
      post(2, 'instagram', 300, { views_before: 100 }), post(2, 'x', 40),
      post(3, 'instagram', 200), post(3, 'x', 30),
    ],
  };
  const titles = suggestionsFrom(data, new Date(2026, 0, 6).getTime()).map((s) => s.title);
  assert.ok(titles.includes('Lead with Instagram'), titles.join(' | '));
  assert.ok(titles.includes('X viewers react the most'));
  assert.ok(titles.includes('Make another like "Campaign 1"'));
  assert.ok(titles.includes('"Campaign 2" is still climbing on Instagram'));
  assert.ok(titles.includes('Nothing published on LinkedIn yet'));
  assert.ok(titles.some((t) => /^Try a text-only post on/.test(t)));
  assert.ok(!titles.includes('These are early signals'), 'three campaigns are enough to compare');

  // One campaign says little, and the suggestions say so.
  const early = suggestionsFrom({ ...data, posts: data.posts.slice(0, 2) }, new Date(2026, 0, 20).getTime());
  assert.equal(early.at(-1).title, 'These are early signals');
  assert.ok(early.some((s) => s.title === 'Nothing has gone out for 14 days'));
  assert.ok(early.length <= 7);
});

test('earlier posts count towards the suggestions', async () => {
  const { suggestionsFrom } = await import('../server/insights.js');
  const old = (title, platform, views, kind = 'video') => ({
    campaign_id: 99, campaign: 'Earlier posts', imported: 1, post_title: title, platform, kind, finished_at: null,
    views, likes: 1, comments: 0, shares: 0, saves: 0, views_before: null, warmup_done_at: null,
  });
  const data = {
    accounts: [{ platform: 'instagram', status: 'connected' }, { platform: 'x', status: 'connected' }],
    lastOut: null,
    posts: [old('The day we opened', 'instagram', 5000), old('Menu update', 'instagram', 400), old('Closed on Monday', 'instagram', 300), old('', 'x', 20, 'text'), old('A thread', 'x', 30, 'text')],
  };
  const out = suggestionsFrom(data);
  const titles = out.map((s) => s.title);
  assert.ok(titles.includes('Lead with Instagram'), titles.join(' | '));
  assert.ok(titles.includes('Build on your top earlier post: "The day we opened"'), titles.join(' | '));
  assert.ok(!titles.some((t) => /^Make another like/.test(t)), 'earlier posts are not campaigns');
  assert.ok(!titles.includes('These are early signals'), 'five earlier posts are enough to say something');
});

test('a post date is read from its id where the platform encodes one', async () => {
  const { dateOf } = await import('../server/platforms/instagram.js');
  const { postDate } = await import('../server/platforms/util.js');
  assert.match(dateOf('DhWiSV7A7hD'), /^2026-12-2\d/);
  assert.equal(dateOf('not a code!'), null);
  assert.equal(postDate(Number(BigInt('7420013311000000000') >> 32n) * 1000).slice(0, 10), '2024-09-29');
  assert.equal(postDate(0), null);
});

test('an idea from the model becomes a draft only for accounts that can take it', async () => {
  const { shapeDraft } = await import('../server/drafts.js');
  const accounts = [{ id: 1, platform: 'instagram' }, { id: 2, platform: 'x' }, { id: 3, platform: 'tiktok' }];
  const videos = [{ id: 7 }];
  const idea = (extra) => ({ name: 'Idea', why: 'Because 900 views', format: 'video', platforms: [], title: 'Hook', description: 'Text', hashtags: '#a', videoId: null, scenes: [], ...extra });

  const fromLibrary = shapeDraft(idea({ videoId: 7 }), accounts, videos);
  assert.deepEqual([fromLibrary.kind, fromLibrary.videoId, fromLibrary.storyboard, fromLibrary.accountIds], ['video', 7, null, [1, 2, 3]]);

  const used = new Set([7]);
  const made = shapeDraft(idea({ videoId: 7, scenes: [{ headline: 'One *thing*', bullets: ['a', '', 'b'] }, { headline: '' }] }), accounts, videos, used);
  assert.equal(made.videoId, null, 'a library video is used by one draft only');
  assert.deepEqual(made.storyboard.scenes.map((s) => [s.headline, s.bullets]), [['One *thing*', ['a', 'b']]]);

  const text = shapeDraft(idea({ format: 'text', platforms: ['x', 'instagram'], videoId: 7 }), accounts, videos);
  assert.deepEqual([text.kind, text.videoId, text.accountIds], ['text', null, [2]], 'text goes only where text is taken');

  const picture = shapeDraft(idea({ format: 'picture', videoId: 7, platforms: ['tiktok'] }), accounts, videos);
  assert.deepEqual([picture.kind, picture.accountIds], ['image', [1, 2]], 'TikTok takes no pictures, so the other accounts get it');

  const nothingToShow = shapeDraft(idea({ videoId: 404 }), accounts, videos);
  assert.deepEqual([nothingToShow.kind, nothingToShow.accountIds], ['text', [2]]);
  assert.equal(shapeDraft(idea({ format: 'text' }), [{ id: 1, platform: 'instagram' }], videos), null, 'no account takes it: no draft');
  assert.equal(shapeDraft(idea({ title: '', description: '' }), accounts, videos), null);
});

test('a generator command is split into words and checked before it is saved', async () => {
  const { commandWords, checkGenerator, generatorOf } = await import('../server/generator.js');
  assert.deepEqual(commandWords('node --import tsx "scripts/my studio.ts" --look \'night sky\''), ['node', '--import', 'tsx', 'scripts/my studio.ts', '--look', 'night sky']);
  assert.deepEqual(checkGenerator({ dir: '', command: ' ' }), { dir: null, command: null });
  assert.throws(() => checkGenerator({ dir: os.tmpdir(), command: '' }), /command/);
  assert.throws(() => checkGenerator({ dir: '', command: 'node x.mjs' }), /folder/);
  assert.throws(() => checkGenerator({ dir: path.join(os.tmpdir(), 'no-such-folder-here'), command: 'node x.mjs' }), /does not exist/);
  assert.deepEqual(checkGenerator({ dir: os.tmpdir(), command: 'node x.mjs' }), { dir: path.resolve(os.tmpdir()), command: 'node x.mjs' });
  assert.equal(generatorOf({ generator_dir: null, generator_cmd: null }), null);
  assert.deepEqual(generatorOf({ generator_dir: '/repo', generator_cmd: 'node make.mjs' }), { dir: '/repo', words: ['node', 'make.mjs'] });
});

test('a draft asks the project generator for its video only when the project has one', async () => {
  const { shapeDraft } = await import('../server/drafts.js');
  const accounts = [{ id: 1, platform: 'instagram' }, { id: 2, platform: 'x' }];
  const idea = { name: 'Skit', why: 'w', format: 'video', platforms: [], title: 'Hook', description: 'Text', hashtags: '', videoId: null, scenes: [], studio: '{"reel":"bird"}' };
  const made = shapeDraft(idea, accounts, [], new Set(), { generator: true });
  assert.deepEqual([made.kind, made.studio, made.storyboard], ['video', { reel: 'bird' }, null]);
  assert.equal(shapeDraft(idea, accounts, [], new Set()).kind, 'text', 'without a generator there is nothing to show, so it is text');
  assert.equal(shapeDraft({ ...idea, studio: 'not json' }, accounts, [], new Set(), { generator: true }).kind, 'text');
  const fromLibrary = shapeDraft({ ...idea, videoId: 7 }, accounts, [{ id: 7 }], new Set(), { generator: true });
  assert.deepEqual([fromLibrary.videoId, fromLibrary.studio], [7, null], 'a library video wins over the generator');
});

test('a Chrome only starts once no other one is quitting and the last has settled', async () => {
  const { createStartGate } = await import('../server/browser/manager.js');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const gate = createStartGate(200);
  const seen = [];
  let quitAt;
  const quit = gate.quit(async () => { seen.push('quitting'); await wait(100); seen.push('quit'); quitAt = Date.now(); });
  const first = gate.start(async () => { seen.push('first'); assert.ok(Date.now() - quitAt >= 190); await wait(80); seen.push('first up'); });
  const second = gate.start(async () => { seen.push('second'); });
  await Promise.all([quit, first, second]);
  assert.deepEqual(seen, ['quitting', 'quit', 'first', 'first up', 'second']);

  // Quitting holds off while another Chrome is halfway through starting.
  const order = [];
  const starting = gate.start(async () => { order.push('start'); await wait(100); order.push('up'); });
  await wait(20);
  await Promise.all([starting, gate.quit(async () => { order.push('quit'); })]);
  assert.deepEqual(order, ['start', 'up', 'quit']);

  await assert.rejects(gate.start(async () => { throw new Error('no'); }), /no/);
  assert.equal(await gate.start(async () => 'ok'), 'ok', 'a failed start does not block the next one');
});

test('a process killed by a signal counts as gone', async () => {
  const { spawn } = await import('node:child_process');
  const { hasExited, waitForExit } = await import('../server/browser/manager.js');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  assert.equal(await waitForExit(child, 50), false);
  child.kill('SIGKILL');
  assert.equal(await waitForExit(child, 5000), true);
  assert.equal(child.exitCode, null);
  assert.equal(hasExited(child), true);
  assert.equal(await waitForExit(child, 5000), true);
});

const { agoToDate, instagramComments, tiktokComments, tidyComments } = await import('../server/platforms/comments.js');

test('a comment\'s age is read in the ways sites write it', () => {
  const at = Date.UTC(2026, 11, 29);
  const days = (text) => { const d = agoToDate(text, at); return d && Math.round((at - new Date(d)) / 864e4) / 10; };
  assert.equal(days('3 days ago (edited)'), 3);
  assert.equal(days('2w'), 14);
  assert.equal(days('1 month ago'), 30);
  assert.equal(days('1mo'), 30);
  assert.equal(days('12 hours ago'), 0.5);
  assert.equal(days('yesterday'), null);
  assert.equal(days(''), null);
});

test('Instagram and TikTok comments are read from their page data, and a missing list is not an empty one', () => {
  const node = { pk: '17', user: { username: 'ana' }, text: 'So good', comment_like_count: 2, child_comment_count: 1, created_at: 1798487776 };
  const code = 'Dhg9rsMBgo0'; // post 4062518147109227060
  const list = (nodes, id = 'POLARIS_4062518147109227060') => ({ data: { comments_media: { id, comments_connection: { edges: nodes.map((n) => ({ node: n })) } }, other: { caption: { text: 'My caption' } } } });
  const someoneElses = list([{ ...node, pk: '99' }], 'POLARIS_4060457878378513997');
  const ig = instagramComments([someoneElses, list([node])], code);
  assert.deepEqual(tidyComments([...ig, ...ig], 50), [{ key: '17', author: '@ana', text: 'So good', likes: 2, replies: 1, postedAt: new Date(1798487776000).toISOString() }]);
  assert.deepEqual(instagramComments([list([])], code), []);
  assert.equal(instagramComments([someoneElses], code), null);
  assert.equal(instagramComments([{ data: { caption: { text: 'x' } } }], code), null);
  assert.equal(tiktokComments([{ comments: [{ cid: '5', user: { unique_id: 'bo' }, text: 'ha', digg_count: 0 }] }])[0].author, '@bo');
  assert.deepEqual(tiktokComments([{ comments: null }]), []);
  assert.equal(tiktokComments([]), null);
});

test('comments are kept, updated, and dropped only after a complete reading', async () => {
  const { all, run } = await import('../server/db.js');
  const { saveComments } = await import('../server/worker.js');
  const id = (sql, ...args) => Number(run(sql, ...args).lastInsertRowid);
  const user = id("INSERT INTO users (email, name, password_hash) VALUES ('c@example.com', 'C', 'x')");
  const project = id("INSERT INTO projects (user_id, name) VALUES (?, 'C')", user);
  const account = id("INSERT INTO accounts (project_id, platform, label) VALUES (?, 'youtube', 'C')", project);
  const campaign = id("INSERT INTO campaigns (project_id, name) VALUES (?, 'C')", project);
  const post = id("INSERT INTO posts (campaign_id, project_id, account_id, platform, kind, status) VALUES (?, ?, ?, 'youtube', 'video', 'published')", campaign, project, account);
  const c = (key, text) => ({ key, author: '@a', text, likes: 0, replies: 0, postedAt: null });
  const texts = () => all('SELECT text FROM post_comments WHERE post_id = ? ORDER BY key', post).map((r) => r.text);
  saveComments(post, [c('1', 'one'), c('2', 'two')], 2);
  saveComments(post, [c('1', 'one, edited')], 2);
  assert.deepEqual(texts(), ['one, edited', 'two'], 'a partial reading removes nothing');
  saveComments(post, [c('1', 'one')], 1);
  assert.deepEqual(texts(), ['one']);
  saveComments(post, [], null);
  assert.deepEqual(texts(), ['one'], 'an unknown count removes nothing');
  saveComments(post, [], 0);
  assert.deepEqual(texts(), []);
});
