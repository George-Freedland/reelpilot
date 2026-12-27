// End-to-end check of the whole pipeline against the built-in Sandbox platform:
// sign up, add an account, sign it in, import videos with a caption sheet,
// upload (with a feed warm-up), read analytics, run a dry run, sign out.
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

const env = { ...process.env, PORT: String(PORT), REELPILOT_DATA: dataDir, REELPILOT_HEADLESS: '1' };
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

  // --- upload with warm-up -------------------------------------------------------
  const batch = await call('POST', `/api/projects/${project.id}/batches`, {
    videoIds: imported.videos.map((v) => v.id), accountIds: [account.id], warmupMinutes: 0.05,
  });
  assert.equal(batch.postIds.length, 2);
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
  assert.ok(detail.logs.some((l) => /Warm-up done/.test(l.message)), 'warm-up ran before the first post');
  assert.ok(detail.logs.some((l) => /Published/.test(l.message)));
  const { warmups } = await call('GET', `/api/projects/${project.id}/warmups`);
  assert.equal(warmups.length, 1, 'one warm-up per account per batch');
  assert.ok(warmups[0].watched > 0);
  step(`uploaded 2 videos after a feed warm-up (${warmups[0].watched} clips watched)`);

  // --- analytics -----------------------------------------------------------------
  await call('POST', `/api/posts/${published.id}/metrics`);
  const analytics = await call('GET', `/api/projects/${project.id}/analytics`);
  assert.ok(analytics.totals.views > 0);
  assert.equal(analytics.byPlatform[0].platform, 'sandbox');
  assert.ok(analytics.timeline.length >= 1);
  step(`read analytics from the post page (${analytics.totals.views} views)`);

  // --- standalone warm-up ----------------------------------------------------------
  const { id: warmupId } = await call('POST', `/api/accounts/${account.id}/warmups`, { minutes: 0.1, likeChance: 0.5, maxLikes: 2 });
  const warm = await waitFor('the warm-up to finish', async () => {
    const w = (await call('GET', `/api/projects/${project.id}/warmups`)).warmups.find((x) => x.id === warmupId);
    return ['done', 'failed'].includes(w.status) && w;
  });
  assert.equal(warm.status, 'done');
  assert.ok(warm.liked >= 1 && warm.liked <= 2, `liked ${warm.liked}`);
  step(`ran a standalone warm-up (${warm.watched} watched, ${warm.liked} liked)`);

  // --- dry run -----------------------------------------------------------------------
  const dry = await call('POST', `/api/projects/${project.id}/batches`, { videoIds: [first.id], accountIds: [account.id], dryRun: true });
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

  // --- signed-out account ---------------------------------------------------------------
  fs.rmSync(profile, { recursive: true, force: true });
  await call('POST', `/api/posts/${dryPost.id}/retry`, { dryRun: false });
  const signedOut = await waitFor('the signed-out result', async () => {
    const { post } = await call('GET', `/api/posts/${dryPost.id}`);
    return !['queued', 'uploading'].includes(post.status) && post;
  });
  assert.equal(signedOut.status, 'needs_login');
  step('a signed-out account is reported as "needs login", not as a failure');

  // --- isolation and sign-out --------------------------------------------------------------
  const mine = cookie;
  cookie = '';
  await call('POST', '/api/auth/register', { email: 'other@example.com', password: 'another pass' });
  await assert.rejects(call('GET', `/api/projects/${project.id}/posts`), /404/);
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
