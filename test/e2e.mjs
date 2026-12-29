// End-to-end check of the whole pipeline against the built-in Sandbox platform:
// sign up, add an account, sign it in, import videos with a caption sheet,
// start campaigns (video, picture and text), read analytics, run a dry run, sign out.
// Needs Google Chrome and ffmpeg. Nothing leaves this machine.
//
//   npm run test:e2e
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 4799;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reelpilot-e2e-'));
const dataDir = path.join(tmp, 'data');
const clipsDir = path.join(tmp, 'clips');
fs.mkdirSync(clipsDir);

// The assistant's model is replaced by a scripted stand-in, so the run needs no API key.
const env = { ...process.env, PORT: String(PORT), REELPILOT_DATA: dataDir, REELPILOT_HEADLESS: '1', REELPILOT_AI_STANDIN: 'test/standin-model.mjs' };
const server = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'inherit'] });
let cookie = '';

async function call(method, url, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'reelpilot', Cookie: cookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${json.error}`);
  return json;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(what, fn, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(500);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const step = (name) => console.log(`\u2713 ${name}`);

try {
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (d) => String(d).includes('running at') && resolve());
    server.once('exit', (code) => reject(new Error(`server exited with ${code}`)));
  });

  // Two tiny vertical clips and a caption sheet, like marketing/shorts/shorts.md.
  for (const name of ['01-first-clip.mp4', '02-second-clip.mp4']) {
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=270x480:rate=15:duration=2', '-pix_fmt', 'yuv420p', path.join(clipsDir, name)]);
  }
  fs.writeFileSync(path.join(clipsDir, 'captions.md'), [
    '# Clips', '',
    '## 1. `01-first-clip.mp4`', '', '**Title:** The first clip #shorts', '', '**Description:**', 'Line one of the description.', '', 'Try it: https://example.com', '', '**Hashtags:** #alpha #beta', '', '---', '',
    '## 2. `02-second-clip.mp4`', '', '**Title:** The second clip', '', '**Description:** Short and sweet.', '', '**Hashtags:** #gamma',
  ].join('\n'));

  // --- accounts and sign-in ---------------------------------------------------
  await assert.rejects(call('GET', '/api/projects'), /401/);
  await call('POST', '/api/auth/register', { email: 'e2e@example.com', name: 'E2E', password: 'correct horse' });
  const { project } = await call('POST', '/api/projects', { name: 'Demo' });
  const { account } = await call('POST', `/api/projects/${project.id}/accounts`, { platform: 'sandbox', label: 'Sandbox main' });
  step('signed up, created a project and an account');

  assert.equal((await call('POST', `/api/accounts/${account.id}/check`)).connected, false);

  // Sign in to the sandbox inside the account's own browser profile, the way a
  // person would in the window that "Connect" opens.
  const profile = path.join(dataDir, 'profiles', String(account.id));
  Object.assign(process.env, { REELPILOT_DATA: dataDir, PORT: String(PORT) });
  const { withBrowser } = await import('../server/browser/manager.js');
  await withBrowser(account.id, { headless: true }, async (session) => {
    const page = await session.page();
    await page.goto(`${BASE}/sandbox/login`);
    await page.fill('input[name="handle"]', 'e2e_tester');
    await page.click('button[type="submit"]');
    await page.waitForURL(`${BASE}/sandbox/`);
  });

  assert.equal((await call('POST', `/api/accounts/${account.id}/check`)).connected, true);
  step('account sign-in is kept in its browser profile and detected');

  // --- posts that were on the account before ReelPilot -----------------------------------
  // Three posts are already on the sandbox account, made outside ReelPilot.
  const outside = (body) => fetch(`${BASE}/sandbox/posts`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'sandbox_session=e2e_tester' }, body: JSON.stringify(body),
  }).then((r) => r.json());
  await outside({ title: 'An old video', caption: 'From last year', fileName: 'old.mp4', fileSize: 1000 });
  await outside({ title: 'An old picture', caption: '', fileName: 'old.jpg', fileSize: 1000 });
  await outside({ title: '', caption: 'An old thought, text only' });
  const accountNow = async () => (await call('GET', `/api/projects/${project.id}/accounts`)).accounts.find((a) => a.id === account.id);
  const importDone = () => waitFor('the existing posts to be read in', async () => {
    const a = await accountNow();
    return !a.importing && a.imported_at && a;
  });
  assert.equal((await accountNow()).canImport, true);
  assert.equal((await call('POST', `/api/accounts/${account.id}/import`)).started, true);
  assert.equal((await importDone()).earlierPosts, 3);
  let withEarlier = await call('GET', `/api/projects/${project.id}/analytics`);
  assert.equal(withEarlier.earlier.length, 1);
  assert.deepEqual(withEarlier.earlier[0].posts.map((p) => p.kind).sort(), ['image', 'text', 'video']);
  assert.ok(withEarlier.earlier[0].posts.every((p) => p.views > 0 && p.finished_at && p.post_url), 'each earlier post has its numbers, its date and its link');
  assert.ok(withEarlier.earlier[0].posts.some((p) => p.title === 'An old video'));
  assert.equal(withEarlier.totals.posts, 0, 'earlier posts are listed apart from what ReelPilot sent');
  assert.equal((await call('GET', `/api/projects/${project.id}/campaigns`)).campaigns.length, 0, 'and they are not campaigns');
  assert.equal((await call('GET', '/api/projects')).projects[0].published, 0);
  step('existing posts on an account are read into analytics with their numbers (3 posts)');

  // --- library -----------------------------------------------------------------
  const imported = await call('POST', `/api/projects/${project.id}/videos/import`, { dir: clipsDir });
  assert.equal(imported.videos.length, 2);
  const first = imported.videos.find((v) => v.original_name === '01-first-clip.mp4');
  assert.equal(first.title, 'The first clip #shorts');
  assert.match(first.description, /Line one[\s\S]*https:\/\/example\.com/);
  assert.equal(first.hashtags, '#alpha #beta');
  assert.equal(first.width, 270);
  assert.equal(first.has_thumb, 1);
  assert.equal((await call('POST', `/api/projects/${project.id}/videos/import`, { dir: clipsDir })).skipped, 2);
  step('imported a folder with its caption sheet (and skipped duplicates)');

  // --- campaigns: one per video, each with its posts ---------------------------------
  const campaignIds = [];
  for (const v of imported.videos) {
    const started = await call('POST', `/api/projects/${project.id}/campaigns`, { videoId: v.id, accountIds: [account.id] });
    assert.equal(started.postIds.length, 1);
    campaignIds.push(started.campaignId);
  }
  const posts = await waitFor('both posts to publish', async () => {
    const { posts: list } = await call('GET', `/api/projects/${project.id}/posts`);
    const bad = list.find((p) => ['failed', 'unconfirmed', 'needs_login'].includes(p.status));
    if (bad) throw new Error(`post ${bad.id} ended as ${bad.status}: ${bad.error}`);
    return list.every((p) => p.status === 'published') && list;
  });
  const published = posts.find((p) => p.video_id === first.id);
  assert.match(published.post_url, /\/sandbox\/p\/\d+$/);
  const html = await (await fetch(published.post_url, { headers: { Cookie: 'sandbox_session=e2e_tester' } })).text();
  assert.match(html, /The first clip</, 'title without the #shorts tag');
  assert.match(html, /Line one of the description\.\s+Try it: https:\/\/example\.com\s+#alpha #beta/, 'caption with line breaks and hashtags');
  assert.match(html, /01-first-clip\.mp4/, 'the real file was attached');
  const detail = await call('GET', `/api/posts/${published.id}`);
  assert.ok(detail.logs.some((l) => /Published/.test(l.message)));
  const tree = (await call('GET', `/api/projects/${project.id}/campaigns`)).campaigns;
  assert.deepEqual(tree.map((c) => c.id).sort(), [...campaignIds].sort());
  assert.ok(tree.every((c) => c.posts.length === 1 && c.posts[0].kind === 'video'), 'each campaign lists its own post');
  assert.match(tree.find((c) => c.video_id === first.id).name, /The first clip/, 'a campaign is named after its title');
  step('started 2 video campaigns; each one lists its post');

  // --- a text-only campaign and a picture taken from the video -----------------------
  await assert.rejects(call('POST', `/api/projects/${project.id}/campaigns`, { accountIds: [account.id], kind: 'video', description: 'x' }), /Pick a video/);
  await assert.rejects(call('POST', `/api/projects/${project.id}/campaigns`, { accountIds: [account.id], kind: 'text' }), /Write the text/);
  const words = await call('POST', `/api/projects/${project.id}/campaigns`, {
    name: 'Launch note', title: 'We are live', description: 'Text only, no video.', hashtags: 'launch', targets: [{ accountId: account.id, kind: 'text' }],
  });
  const picture = await call('POST', `/api/projects/${project.id}/campaigns`, {
    videoId: first.id, pictureAt: 0.5, description: 'A still from the clip.', targets: [{ accountId: account.id, kind: 'image' }],
  });
  const finished = async (id) => waitFor(`post ${id} to finish`, async () => {
    const { post } = await call('GET', `/api/posts/${id}`);
    return !['queued', 'uploading'].includes(post.status) && post;
  });
  const textPost = await finished(words.postIds[0]);
  assert.equal(textPost.status, 'published', textPost.error);
  assert.equal(textPost.video_id, null);
  const textHtml = await (await fetch(textPost.post_url, { headers: { Cookie: 'sandbox_session=e2e_tester' } })).text();
  assert.match(textHtml, /We are live</);
  assert.match(textHtml, /Text only, no video\.\s+#launch/);
  const picturePost = await finished(picture.postIds[0]);
  assert.equal(picturePost.status, 'published', picturePost.error);
  const pictureHtml = await (await fetch(picturePost.post_url, { headers: { Cookie: 'sandbox_session=e2e_tester' } })).text();
  assert.match(pictureHtml, new RegExp(`campaign-${picture.campaignId}\\.jpg`), 'the picture file was attached');
  const jpeg = await fetch(`${BASE}/api/campaigns/${picture.campaignId}/picture`, { headers: { Cookie: cookie } });
  assert.equal(jpeg.status, 200);
  assert.ok((await jpeg.arrayBuffer()).byteLength > 1000, 'a real picture was taken from the video');
  step('sent a text-only campaign and a picture taken from a video');

  // --- analytics -----------------------------------------------------------------
  await call('POST', `/api/posts/${published.id}/metrics`);
  const analytics = await call('GET', `/api/projects/${project.id}/analytics`);
  assert.ok(analytics.totals.views > 0);
  assert.equal(analytics.byPlatform[0].platform, 'sandbox');
  assert.ok(analytics.timeline.length >= 1);
  step(`read analytics from the post page (${analytics.totals.views} views)`);

  // --- the tree in analytics, and the schedule -------------------------------------------
  assert.ok(analytics.campaigns.length >= 4, 'analytics lists campaigns');
  assert.ok(analytics.campaigns.every((c) => c.posts.length >= 1 && c.posts.every((p) => p.campaign_id === c.id)));
  assert.equal(analytics.schedule.everyHours, 12, 'collected every 12 hours unless changed');
  await assert.rejects(call('PUT', '/api/settings/analytics', { everyHours: 5 }), /Choose/);
  assert.equal((await call('PUT', '/api/settings/analytics', { everyHours: 0 })).schedule.nextAt, null, 'off means no next run');
  assert.equal((await call('PUT', '/api/settings/analytics', { everyHours: 1 })).schedule.everyHours, 1);
  const collecting = await call('POST', `/api/projects/${project.id}/metrics`);
  assert.equal(collecting.started, 4, 'a manual run covers every published post');
  await waitFor('every post to have numbers', async () => {
    const { campaigns: list } = await call('GET', `/api/projects/${project.id}/analytics`);
    return list.every((c) => c.posts.every((p) => p.metrics_at));
  });
  step('analytics list campaigns with their posts; the schedule can be changed, turned off or run by hand');

  // --- suggestions come with the numbers ---------------------------------------------------
  const ideas = await waitFor('suggestions that name the best campaign', async () => {
    const { suggestions } = await call('GET', `/api/projects/${project.id}/analytics`);
    return suggestions.items.some((i) => /Make another like/.test(i.title)) && suggestions;
  }, 20000);
  assert.ok(ideas.items.length >= 1, 'the analytics run leaves suggestions');
  assert.ok(ideas.items.every((i) => i.title && i.detail));
  assert.deepEqual(ideas.aiItems, [], 'no model is asked while AI assist is off');
  step(`suggestions are worked out after the analytics run (${ideas.items.length}, first: "${ideas.items[0].title}")`);

  // --- reading existing posts again adds only what is new ------------------------------------
  await outside({ title: 'Posted by hand today', caption: '', fileName: 'new.mp4', fileSize: 1000 });
  await call('POST', `/api/accounts/${account.id}/import`);
  await waitFor('the second read to start and finish', async () => (await accountNow()).earlierPosts === 4 && !(await accountNow()).importing);
  withEarlier = await call('GET', `/api/projects/${project.id}/analytics`);
  assert.equal(withEarlier.earlier[0].posts.length, 4, 'the new post was added; the posts ReelPilot made itself were not');
  assert.equal(withEarlier.totals.posts, 4);
  step('reading an account again adds only its new posts, never the ones ReelPilot posted');

  // --- warm-up before a post -------------------------------------------------------------------
  const warm = await call('POST', `/api/projects/${project.id}/campaigns`, {
    name: 'Warm first', videoId: first.id, warmupMinutes: 0.05, warmupLikes: 2, targets: [{ accountId: account.id, kind: 'video', warmup: true }],
  });
  const warmPost = await finished(warm.postIds[0]);
  assert.equal(warmPost.status, 'published', warmPost.error);
  assert.ok(warmPost.warmup_watched > 0 && warmPost.warmup_done_at, 'the feed was watched first');
  assert.ok(warmPost.warmup_liked <= 2, 'likes stay under the limit');
  const warmLogs = (await call('GET', `/api/posts/${warmPost.id}`)).logs.map((l) => l.message);
  assert.ok(warmLogs.findIndex((m) => /Warm-up done/.test(m)) < warmLogs.findIndex((m) => /Published/.test(m)), 'warm-up comes before the post');
  const cold = await call('POST', `/api/projects/${project.id}/campaigns`, {
    videoId: first.id, warmupMinutes: 0.05, targets: [{ accountId: account.id, kind: 'video', warmup: false }],
  });
  assert.equal((await finished(cold.postIds[0])).warmup_minutes, 0, 'an account left unticked is not warmed up');
  step(`a campaign can warm up on the feed before posting (${warmPost.warmup_watched} clips watched, ${warmPost.warmup_liked} liked)`);

  // --- comments during the warm-up are opt-in ------------------------------------------------
  const feedComments = async () => (await (await fetch(`${BASE}/sandbox/feed/comments`, { headers: { Cookie: 'sandbox_session=e2e_tester' } })).json()).comments;
  assert.equal(warmPost.warmup_comments, 0, 'no comments unless asked for');
  assert.equal((await feedComments()).length, 0);
  const ownLines = await call('POST', `/api/projects/${project.id}/campaigns`, {
    name: 'Warm with my own comments', videoId: first.id, warmupMinutes: 0.07, warmupLikes: 0, warmupComments: 9, commentLines: 'Nice one\n\nNice one\nLove this',
    targets: [{ accountId: account.id, kind: 'video', warmup: true }],
  });
  const ownPost = await finished(ownLines.postIds[0]);
  assert.equal(ownPost.status, 'published', ownPost.error);
  assert.equal(ownPost.warmup_comments, 3, 'at most three comments per warm-up');
  assert.ok(ownPost.warmup_commented >= 1 && ownPost.warmup_commented <= 2, `own lines are used once each (${ownPost.warmup_commented})`);
  const left = await feedComments();
  assert.equal(left.length, ownPost.warmup_commented);
  assert.ok(left.every((c) => ['Nice one', 'Love this'].includes(c.text)) && new Set(left.map((c) => c.text)).size === left.length, JSON.stringify(left));
  assert.ok((await call('GET', `/api/posts/${ownPost.id}`)).logs.some((l) => /^Commented/.test(l.message)), 'each comment is written to the post log');
  const written = await call('POST', `/api/projects/${project.id}/campaigns`, {
    name: 'Warm with written comments', videoId: first.id, warmupMinutes: 0.05, warmupLikes: 0, warmupComments: 1, targets: [{ accountId: account.id, kind: 'video', warmup: true }],
  });
  const writtenPost = await finished(written.postIds[0]);
  assert.equal(writtenPost.warmup_commented, 1);
  const aiComment = (await feedComments()).at(-1);
  assert.equal(aiComment.text, `Love this one: ${aiComment.clip}`, 'with no lines given, a comment is written from the clip\'s caption');
  step(`a warm-up can leave comments: your own lines, or one written for the clip (${left.length + 1} left on the test feed)`);

  // --- dry run -----------------------------------------------------------------------
  const dry = await call('POST', `/api/projects/${project.id}/campaigns`, { videoId: first.id, accountIds: [account.id], dryRun: true });
  const dryPost = await waitFor('the dry run', async () => {
    const { post } = await call('GET', `/api/posts/${dry.postIds[0]}`);
    return !['queued', 'uploading'].includes(post.status) && post;
  });
  assert.equal(dryPost.status, 'dry_run_ok');
  assert.equal(dryPost.post_url, null);
  step('dry run stopped before the publish click');

  // --- AI assist (with a stand-in for the model) --------------------------------------------
  // A selector that no longer matches is repaired by asking "the model" once;
  // the answer is remembered, so the second run needs no model at all.
  const { Flow } = await import('../server/browser/flow.js');
  await withBrowser(account.id, { headless: true }, async (session) => {
    const page = await session.page();
    let asked = 0;
    const standIn = async (goal, elements) => {
      asked += 1;
      assert.match(goal, /Publish/);
      return elements.find((e) => e.tag === 'button' && e.text === 'Publish')?.id ?? null;
    };
    const make = (ai) => new Flow({ page, platform: 'e2e-heal', log: () => {}, ai, dryRun: true });
    await page.goto(`${BASE}/sandbox/upload`);
    const healed = await make(standIn).find('publish', 'the Publish button', ['#old-publish-button'], { timeout: 600 });
    assert.equal(await healed.getAttribute('data-test'), 'publish');
    assert.equal(asked, 1);
    await page.goto(`${BASE}/sandbox/upload`);
    const again = await make(null).find('publish', 'the Publish button', ['#old-publish-button'], { timeout: 600 });
    assert.equal(await again.getAttribute('data-test'), 'publish');
    await assert.rejects(make(null).find('gone', 'a button that does not exist', ['#nope'], { timeout: 400 }), /Could not find/);
  });
  step('a broken selector is repaired once by the AI helper and remembered');

  // --- assistant -------------------------------------------------------------------------
  // Only the model is a stand-in (test/standin-model.mjs). The render, the library,
  // the approval step and the upload are the real thing.
  const { chat } = await call('POST', `/api/projects/${project.id}/chats`);
  const chatIs = (status) => waitFor(`the assistant to be ${status}`, async () => {
    const v = await call('GET', `/api/chats/${chat.id}`);
    if (v.chat.status === 'error') throw new Error(`assistant failed: ${v.chat.error}`);
    return v.chat.status === status && v;
  }, 120000);
  const lastTool = (v, name) => v.items.filter((i) => i.kind === 'tool' && i.name === name).at(-1);

  await call('POST', `/api/chats/${chat.id}/messages`, { text: 'Make a short video' });
  let talk = await chatIs('idle');
  const made = lastTool(talk, 'create_video');
  assert.equal(made.state, 'done');
  assert.equal(fs.realpathSync(path.dirname(made.result.file)), fs.realpathSync(path.join(dataDir, 'generated', `project-${project.id}`)), 'saved in the project video folder');
  assert.ok(fs.statSync(made.result.file).size > 10000);
  assert.ok(fs.existsSync(made.result.file.replace(/\.mp4$/, '.json')), 'the storyboard is kept next to the video');
  const inLibrary = (await call('GET', `/api/projects/${project.id}/videos`)).videos.find((v) => v.id === made.video.id);
  assert.equal(inLibrary.title, 'Stand-in demo video');
  assert.equal(inLibrary.hashtags, '#test #demo');
  step(`the assistant made a ${made.result.seconds}s video, saved it to the project folder and added it to the library`);

  // Posting for real waits for the person; declining posts nothing.
  const postCount = async () => (await call('GET', `/api/projects/${project.id}/posts`)).posts.length;
  const before = await postCount();
  await call('POST', `/api/chats/${chat.id}/messages`, { text: 'Post it' });
  talk = await chatIs('awaiting_approval');
  assert.match(lastTool(talk, 'start_campaign').approval.title, new RegExp(`Post a video post to 1 ${project.name} account`));
  await assert.rejects(call('POST', `/api/chats/${chat.id}/messages`, { text: 'hello?' }), /409|400/);
  await call('POST', `/api/chats/${chat.id}/approval`, { approve: false });
  talk = await chatIs('idle');
  assert.equal(lastTool(talk, 'start_campaign').state, 'error');
  assert.equal(await postCount(), before);

  await call('POST', `/api/chats/${chat.id}/messages`, { text: 'Post it' });
  await chatIs('awaiting_approval');
  await call('POST', `/api/chats/${chat.id}/approval`, { approve: true });
  talk = await chatIs('idle');
  const started = lastTool(talk, 'start_campaign');
  assert.equal(started.state, 'done');
  assert.equal(started.result.queuedPosts, 1);
  const chatPost = await waitFor('the assistant\'s post to finish', async () => {
    const { post } = await call('GET', `/api/posts/${started.result.postIds[0]}`);
    return !['queued', 'uploading'].includes(post.status) && post;
  });
  assert.equal(chatPost.status, 'published');
  assert.equal(await postCount(), before + 1);

  // A dry run needs no approval.
  await call('POST', `/api/chats/${chat.id}/messages`, { text: 'Post it as a dry run' });
  talk = await chatIs('idle');
  assert.equal(lastTool(talk, 'start_campaign').result.dryRun, true);
  await waitFor('the dry run to finish', async () => {
    const { post } = await call('GET', `/api/posts/${lastTool(talk, 'start_campaign').result.postIds[0]}`);
    return !['queued', 'uploading'].includes(post.status) && post;
  });
  step('the assistant posts only after approval; declining posts nothing; a dry run needs none');

  // --- draft campaigns written from the analytics ------------------------------------------
  // The model is the stand-in; shaping the drafts, making their videos and launching them is real.
  await assert.rejects(call('POST', `/api/projects/${project.id}/drafts/generate`, { count: 3 }), /1, 5 or 10/);
  await call('POST', `/api/projects/${project.id}/drafts/generate`, { count: 5 });
  await assert.rejects(call('POST', `/api/projects/${project.id}/drafts/generate`, { count: 1 }), /already being written/);
  const drafted = await waitFor('the drafts and their videos', async () => {
    const d = await call('GET', `/api/projects/${project.id}/drafts`);
    if (d.error) throw new Error(`drafts failed: ${d.error}`);
    return !d.writing && d.drafts.length && d.drafts.every((x) => x.ready || x.videoStatus === 'failed') && d;
  }, 180000);
  assert.equal(drafted.drafts.length, 5);
  assert.ok(drafted.drafts.every((x) => x.ready && x.why && x.accounts.length === 1 && x.accounts[0].id === account.id), JSON.stringify(drafted.drafts.map((x) => x.waitingOn)));
  const madeFor = drafted.drafts.find((x) => x.kind === 'video' && x.scenes);
  assert.ok(madeFor.videoId && madeFor.videoSeconds > 1, 'a video was made for the draft that came with scenes');
  assert.match(madeFor.why, /An old|Posted by hand|views/, 'the idea names the earlier post it builds on');
  const tidied = drafted.drafts.find((x) => /nothing to show/.test(x.name));
  assert.equal(tidied.kind, 'text', 'an idea with no video and no scenes becomes a text post');
  const textDraft = drafted.drafts.find((x) => x.name === 'A text-only check-in');
  const launched = await call('POST', `/api/drafts/${textDraft.id}/launch`, {});
  assert.equal((await finished(launched.postIds[0])).status, 'published');
  const rehearsed = await call('POST', `/api/drafts/${madeFor.id}/launch`, { dryRun: true });
  assert.equal((await finished(rehearsed.postIds[0])).status, 'dry_run_ok');
  assert.equal((await call('GET', `/api/projects/${project.id}/drafts`)).drafts.length, 3, 'a launched draft leaves the list');
  assert.equal((await call('DELETE', `/api/projects/${project.id}/drafts`)).removed, 3);
  step('AI-written draft campaigns: 5 drafts from the analytics, a video made for one, launched with one click');

  // --- a project's own video generator -----------------------------------------------------
  await assert.rejects(call('PATCH', `/api/projects/${project.id}`, { generatorDir: '/no/such/folder', generatorCommand: 'node make-video.mjs' }), /does not exist/);
  await assert.rejects(call('PATCH', `/api/projects/${project.id}`, { generatorDir: path.join(ROOT, 'examples/generator'), generatorCommand: '' }), /command/);
  await call('PATCH', `/api/projects/${project.id}`, { generatorDir: path.join(ROOT, 'examples/generator'), generatorCommand: 'node make-video.mjs' });
  const described = await call('GET', `/api/projects/${project.id}/generator`);
  assert.equal(described.generator.name, 'Colour cards');
  assert.deepEqual(described.generator.colours, ['night', 'forest', 'sunset']);
  await call('POST', `/api/projects/${project.id}/drafts/generate`, { count: 1 });
  const fromGenerator = await waitFor('the generator\'s video', async () => {
    const d = await call('GET', `/api/projects/${project.id}/drafts`);
    if (d.error) throw new Error(`drafts failed: ${d.error}`);
    return !d.writing && d.drafts.length === 1 && (d.drafts[0].ready || d.drafts[0].videoStatus === 'failed') && d.drafts[0];
  }, 120000);
  assert.ok(fromGenerator.ready, fromGenerator.waitingOn);
  assert.ok(fromGenerator.studio, 'the draft\'s video was asked of the generator');
  assert.ok(Math.abs(fromGenerator.videoSeconds - 3) < 0.5, `the generator made the 3-second card it was asked for (${fromGenerator.videoSeconds})`);
  const cardRun = await call('POST', `/api/drafts/${fromGenerator.id}/launch`, { dryRun: true });
  assert.equal((await finished(cardRun.postIds[0])).status, 'dry_run_ok');
  await call('PATCH', `/api/projects/${project.id}`, { generatorDir: path.join(ROOT, 'examples/generator'), generatorCommand: 'node no-such-file.mjs' });
  assert.match((await call('GET', `/api/projects/${project.id}/generator`)).error, /generator failed/i);
  await call('PATCH', `/api/projects/${project.id}`, { generatorDir: '', generatorCommand: '' });
  assert.equal((await call('GET', `/api/projects/${project.id}/generator`)).generator, null);
  step('a project can make its videos with its own generator: described, asked for a video, used in a draft');

  // --- campaign history ----------------------------------------------------------------------
  const history = (await call('GET', `/api/projects/${project.id}/campaigns`)).campaigns.filter((c) => c.totals.posts);
  assert.ok(history.length >= 6, 'every campaign that published is in the history');
  // A campaign whose posts have not been read yet has no totals, rather than totals of 0.
  assert.ok(history.every((c) => ['views', 'likes', 'comments', 'shares'].every((k) => (c.posts.some((p) => p[k] != null) ? Number.isFinite(c.totals[k]) : c.totals[k] === null))));
  assert.ok(history.some((c) => c.totals.views > 0));
  assert.ok(!history.some((c) => c.posts.every((p) => p.status === 'dry_run_ok')), 'dry runs are not history');
  step(`past campaigns are listed with their totals (${history.length} campaigns, ${history.reduce((n, c) => n + c.totals.views, 0)} views)`);

  // --- what people wrote ------------------------------------------------------------------------
  const talked = posts[0].id;
  // The pretend viewers comment as the views grow, about one for every 67.
  const said = await waitFor('comments on a post', async () => {
    await call('POST', `/api/posts/${talked}/metrics`);
    const d = await call('GET', `/api/posts/${talked}/comments`);
    return d.comments.length >= 2 && d;
  }, 180000);
  assert.equal(said.comments.length, said.post.comments, 'every comment the page counts was read');
  assert.ok(said.comments.some((c) => c.author === '@viewer2' && c.text === 'Is this <b>real</b>? & how?'));
  await call('POST', `/api/posts/${talked}/metrics`);
  const again = (await call('GET', `/api/posts/${talked}`)).comments;
  assert.equal(new Set(again.map((c) => c.author)).size, again.length, 'reading twice does not list a comment twice');
  const latest = (await call('GET', `/api/projects/${project.id}/analytics`)).comments;
  assert.ok(latest.some((c) => c.post_id === talked && c.campaign_name && c.post_url));
  step(`the comments people left are read and listed (${again.length} on one post)`);

  // --- signed-out account ---------------------------------------------------------------
  fs.rmSync(profile, { recursive: true, force: true });
  await call('POST', `/api/posts/${dryPost.id}/retry`, { dryRun: false });
  const signedOut = await waitFor('the signed-out result', async () => {
    const { post } = await call('GET', `/api/posts/${dryPost.id}`);
    return !['queued', 'uploading'].includes(post.status) && post;
  });
  assert.equal(signedOut.status, 'needs_login');
  step('a signed-out account is reported as "needs login", not as a failure');

  // --- a post that did not go out can be finished by hand -----------------------------------
  await assert.rejects(call('PATCH', `/api/posts/${dryPost.id}`, { status: 'published', postUrl: 'not a link' }), /full link/);
  await call('PATCH', `/api/posts/${dryPost.id}`, { status: 'published', postUrl: 'https://example.com/posted-by-hand' });
  const byHand = (await call('GET', `/api/posts/${dryPost.id}`)).post;
  assert.equal(byHand.status, 'published');
  assert.equal(byHand.post_url, 'https://example.com/posted-by-hand');
  assert.equal(byHand.error, null);
  step('a post that did not go out can be marked as posted by hand, with its link');

  // --- isolation and sign-out --------------------------------------------------------------
  const mine = cookie;
  cookie = '';
  await call('POST', '/api/auth/register', { email: 'other@example.com', password: 'another pass' });
  await assert.rejects(call('GET', `/api/projects/${project.id}/posts`), /404/);
  await assert.rejects(call('GET', `/api/chats/${chat.id}`), /404/);
  await assert.rejects(call('POST', `/api/chats/${chat.id}/approval`, { approve: true }), /404/);
  cookie = mine;
  await call('POST', '/api/auth/logout');
  await assert.rejects(call('GET', '/api/projects'), /401/);
  step('users cannot see each other\'s projects; sign-out ends the session');

  console.log('\nAll end-to-end checks passed.');
} catch (err) {
  console.error('\nE2E FAILED:', err);
  process.exitCode = 1;
} finally {
  server.kill('SIGTERM');
  await sleep(1500);
  fs.rmSync(tmp, { recursive: true, force: true });
}
