#!/usr/bin/env node
// Records the walkthrough video (public/walkthrough.mp4) and the README screenshots.
// It starts its own ReelPilot on another port with a throwaway data folder and
// made-up data, so nothing here touches your real projects or any real account:
// the only thing that "posts" is the built-in Sandbox test platform.
//   node docs/make-walkthrough.mjs        (needs Chrome and ffmpeg)
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 4791;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reelpilot-walkthrough-'));
const framesDir = path.join(dataDir, 'frames');
fs.mkdirSync(framesDir);
const OUT = path.join(ROOT, 'public', 'walkthrough.mp4');
const SHOTS = path.join(ROOT, 'docs', 'screenshots');
const W = 1280, H = 720;

Object.assign(process.env, { REELPILOT_DATA: dataDir, PORT: String(PORT) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (daysAgo, hour = 9, addHours = 0) => {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  d.setHours(hour, 12, 0, 0);
  return new Date(d.getTime() + addHours * 3.6e6).toISOString();
};

const server = spawn(process.execPath, ['server/index.js'], {
  cwd: ROOT, env: { ...process.env, REELPILOT_HEADLESS: '1' }, stdio: ['ignore', 'pipe', 'inherit'],
});
let browser;
const cleanUp = () => { server.kill('SIGTERM'); };
process.on('exit', cleanUp);

let cookie = '';
async function call(method, url, body) {
  const res = await fetch(BASE + url, {
    method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'reelpilot', Cookie: cookie }, body: body ? JSON.stringify(body) : undefined,
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${json.error}`);
  return json;
}

try {
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (d) => String(d).includes('running at') && resolve());
    server.once('exit', (code) => reject(new Error(`server exited with ${code}`)));
  });

  // --- made-up data ---------------------------------------------------------------
  const login = { email: 'sam@example.com', password: crypto.randomBytes(9).toString('base64url') };
  await call('POST', '/api/auth/register', { ...login, name: 'Sam' });
  const { project } = await call('POST', '/api/projects', { name: 'Corner Coffee' });
  await call('POST', '/api/projects', { name: 'Trail Running Club' });
  const ids = {};
  for (const [platform, label] of [['instagram', 'Corner Coffee Instagram'], ['tiktok', 'Corner Coffee TikTok'], ['youtube', 'Corner Coffee YouTube'],
    ['x', 'Corner Coffee X'], ['linkedin', 'Corner Coffee LinkedIn'], ['sandbox', 'Test account (posts nowhere)']]) {
    ids[platform] = (await call('POST', `/api/projects/${project.id}/accounts`, { platform, label })).account.id;
  }

  // The test account really signs in, in its own browser profile, as "Connect" would have you do.
  const { withBrowser, findChrome } = await import('../server/browser/manager.js');
  await withBrowser(ids.sandbox, { headless: true }, async (session) => {
    const page = await session.page();
    await page.goto(`${BASE}/sandbox/login`);
    await page.fill('input[name="handle"]', 'cornercoffee');
    await page.click('button[type="submit"]');
    await page.waitForURL(`${BASE}/sandbox/`);
  });
  await call('POST', `/api/accounts/${ids.sandbox}/check`);

  // Three short clips, made with ReelPilot's own video maker.
  const { normalizeStoryboard, renderVideo } = await import('../server/studio/render.js');
  const clipsDir = path.join(dataDir, 'clips');
  fs.mkdirSync(clipsDir);
  const style = { background: '#3b2416', background2: '#1c110a', text: '#fff7ea', accent: '#f5b453', brand: 'Corner Coffee' };
  const clips = [
    ['latte-art.mp4', 'Latte art in 20 seconds', 'Watch the pour. No talking, just milk and espresso.', '#latteart #coffee #barista',
      [{ kicker: 'Corner Coffee', headline: 'Latte art in *20 seconds*', seconds: 2.4 }, { headline: 'Steam. Swirl. *Pour.*', bullets: ['Whole milk', 'Double shot', 'Steady hand'], seconds: 3 }]],
    ['roast-day.mp4', 'Why we roast on Tuesdays', 'Fresh beans hit the shelf every Wednesday morning. Here is why.', '#coffee #roastery #smallbusiness',
      [{ kicker: 'Behind the bar', headline: 'Why we roast on *Tuesdays*', seconds: 2.4 }, { headline: 'Fresh on the shelf by *Wednesday*', seconds: 2.6, animation: 'zoom' }]],
    ['meet-the-barista.mp4', 'Meet the barista: Ana', 'Ana has pulled 40,000 shots here. Ask her for the off-menu one.', '#coffee #barista #meettheteam',
      [{ kicker: 'Meet the team', headline: 'This is *Ana*', seconds: 2.2 }, { headline: '*40,000* shots and counting', seconds: 2.6, animation: 'slide' }]],
    ['cold-brew.mp4', 'Cold brew takes 18 hours', 'We start tomorrow\'s cold brew tonight. Here is the whole wait, in 5 seconds.', '#coldbrew #coffee #barista',
      [{ kicker: 'Corner Coffee', headline: 'Cold brew takes *18 hours*', seconds: 2.4 }, { headline: 'Tonight\'s work. *Tomorrow\'s* cup.', seconds: 2.6, animation: 'zoom' }]],
  ];
  for (const [file, title, description, hashtags, scenes] of clips) {
    await renderVideo(normalizeStoryboard({ format: 'vertical', scenes, style }), path.join(clipsDir, file));
    fs.writeFileSync(path.join(clipsDir, file.replace(/\.mp4$/, '.json')), JSON.stringify({ title, description, hashtags }));
  }
  const { videos } = await call('POST', `/api/projects/${project.id}/videos/import`, { dir: clipsDir });
  const video = Object.fromEntries(videos.map((v) => [v.original_name, v]));

  // Accounts shown as connected, and five earlier campaigns with numbers.
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(path.join(dataDir, 'reelpilot.db'));
  db.pragma('busy_timeout = 5000');
  const handles = { instagram: '@cornercoffee', tiktok: '@cornercoffee', youtube: '@CornerCoffeeTV', x: '@cornercoffee', linkedin: 'Corner Coffee' };
  for (const [platform, handle] of Object.entries(handles)) db.prepare(`UPDATE accounts SET status = 'connected', handle = ? WHERE id = ?`).run(handle, ids[platform]);
  db.prepare(`UPDATE users SET metrics_ran_at = ? WHERE email = ?`).run(new Date(Date.now() - 3 * 3.6e6).toISOString(), login.email);

  const link = { instagram: 'https://www.instagram.com/reel/', tiktok: 'https://www.tiktok.com/@cornercoffee/video/', youtube: 'https://www.youtube.com/watch?v=', x: 'https://x.com/cornercoffee/status/', linkedin: 'https://www.linkedin.com/feed/update/' };
  const addCampaign = db.prepare(`INSERT INTO campaigns (project_id, name, video_id, title, description, hashtags, picture_at, has_picture, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const addPost = db.prepare(`INSERT INTO posts (campaign_id, project_id, video_id, account_id, platform, kind, title, caption, status, post_url, error, attempts, created_at, started_at, finished_at, metrics_checked_at,
      warmup_minutes, warmup_likes, warmup_watched, warmup_liked, warmup_done_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const addMetric = db.prepare(`INSERT INTO metrics (post_id, captured_at, views, likes, comments, shares, saves) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const addLog = db.prepare(`INSERT INTO post_logs (post_id, at, level, message) VALUES (?, ?, ?, ?)`);
  let failedPost = null;
  const history = [
    // name, clip, daysAgo, hour, [platform, kind, views, likeRate, warmed]
    ['Latte art in 20 seconds', 'latte-art.mp4', 12, 9, [['instagram', 'video', 8420, 0.071, 1], ['tiktok', 'video', 15300, 0.094, 1], ['youtube', 'video', 2140, 0.038, 0], ['x', 'video', 610, 0.021, 0]]],
    ['Why we roast on Tuesdays', 'roast-day.mp4', 8, 18, [['instagram', 'video', 2950, 0.052, 0], ['tiktok', 'video', 4100, 0.066, 0], ['youtube', 'video', 890, 0.03, 0], ['x', 'video', 240, 0.02, 0], ['linkedin', 'video', 1320, 0.044, 0]]],
    ['New winter menu', 'roast-day.mp4', 5, 12, [['instagram', 'image', 1870, 0.083, 0], ['x', 'image', 420, 0.03, 0], ['linkedin', 'image', 760, 0.05, 0]]],
    ['Open late on Fridays', null, 3, 16, [['x', 'text', 380, 0.034, 0], ['linkedin', 'text', 540, 0.041, 0]]],
    ['Meet the barista: Ana', 'meet-the-barista.mp4', 1, 9, [['instagram', 'video', 1240, 0.09, 1], ['tiktok', 'video', 0, 0, 1], ['youtube', 'video', 310, 0.04, 0], ['x', 'video', 95, 0.03, 0]]],
  ];
  const texts = { 'New winter menu': ['New winter menu', 'Cardamom latte, burnt honey flat white, and the return of the gingerbread cortado.', '#coffee #wintermenu'],
    'Open late on Fridays': ['Open late on Fridays', 'Starting this week we stay open until 10 pm on Fridays. Decaf is on the house after 8.', '#coffee'] };
  for (const [name, clip, daysAgo, hour, posts] of history) {
    const v = clip ? video[clip] : null;
    const [title, description, hashtags] = texts[name] || [v.title, v.description, v.hashtags];
    const isPicture = posts.some((p) => p[1] === 'image');
    const campaignId = Number(addCampaign.run(project.id, name, v?.id ?? null, title, description, hashtags, isPicture ? 3 : null, isPicture ? 1 : 0, iso(daysAgo, hour)).lastInsertRowid);
    if (isPicture) {
      fs.mkdirSync(path.join(dataDir, 'pictures'), { recursive: true });
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '3', '-i', v.file_path, '-frames:v', '1', path.join(dataDir, 'pictures', `campaign-${campaignId}.jpg`)]);
    }
    for (const [platform, kind, views, likeRate, warmed] of posts) {
      const failed = views === 0;
      const done = iso(daysAgo, hour, 0.1);
      const postId = Number(addPost.run(campaignId, project.id, kind === 'text' ? null : v.id, ids[platform], platform, kind, title, `${description}\n\n${hashtags}`,
        failed ? 'failed' : 'published', failed ? null : `${link[platform]}${crypto.randomBytes(6).toString('hex')}`,
        failed ? 'The upload did not finish: a step on the page did not respond in time. Nothing was published.' : null,
        iso(daysAgo, hour), iso(daysAgo, hour), done, failed ? null : new Date().toISOString(),
        warmed ? 3 : 0, warmed ? 3 : 0, warmed && !failed ? 14 : 0, warmed && !failed ? 2 : 0, warmed && !failed ? done : null).lastInsertRowid);
      if (failed) {
        failedPost = postId;
        for (const [m, level] of [['Starting to post a video post on TikTok (Corner Coffee TikTok).', 'info'], ['Attached file: the video file chooser', 'info'], ['Filled: the caption box', 'info'],
          ['The upload did not finish: a step on the page did not respond in time. Nothing was published.', 'error']]) addLog.run(postId, done, level, m);
        continue;
      }
      // Readings from the day it went out until now: fast at first, then levelling off.
      const readings = Math.min(8, Math.max(2, daysAgo * 2));
      for (let i = 1; i <= readings; i += 1) {
        const f = 1 - Math.exp(-3.2 * (i / readings));
        const at = new Date(new Date(done).getTime() + (Date.now() - 3 * 3.6e6 - new Date(done).getTime()) * (i / readings)).toISOString();
        const seen = Math.round(views * f / (1 - Math.exp(-3.2)));
        addMetric.run(postId, at, seen, Math.round(seen * likeRate), Math.round(seen * likeRate * 0.12), platform === 'instagram' ? null : Math.round(seen * likeRate * 0.2), ['tiktok', 'x'].includes(platform) ? Math.round(seen * likeRate * 0.3) : null);
      }
    }
  }

  // Posts that were on the accounts before ReelPilot, as "Include existing posts" reads them in.
  const addEarlier = db.prepare(`INSERT INTO campaigns (project_id, name, imported, account_id) VALUES (?, ?, 1, ?)`);
  const addOld = db.prepare(`INSERT INTO posts (campaign_id, project_id, account_id, platform, kind, title, status, post_url, finished_at, metrics_checked_at) VALUES (?, ?, ?, ?, 'video', ?, 'published', ?, ?, ?)`);
  const earlier = {
    instagram: [['Our first week open', 96, 5210, 0.08], ['How we steam oat milk', 61, 3340, 0.07], ['Sunday queue, 9 am', 44, 1980, 0.06], ['Tasting the new Ethiopian', 30, 1420, 0.05]],
    tiktok: [['POV: the 7 am rush', 88, 22400, 0.11], ['Rating your coffee orders', 52, 9800, 0.09], ['Closing shift, in 15 seconds', 35, 4300, 0.07]],
    youtube: [['A day at Corner Coffee', 120, 1890, 0.04], ['How to dial in espresso', 70, 2760, 0.05]],
  };
  for (const [platform, rows] of Object.entries(earlier)) {
    const campaignId = Number(addEarlier.run(project.id, `Earlier posts on ${platform}`, ids[platform]).lastInsertRowid);
    db.prepare(`UPDATE accounts SET import_existing = 1, imported_at = ? WHERE id = ?`).run(iso(13), ids[platform]);
    for (const [title, daysAgo, views, likeRate] of rows) {
      const postId = Number(addOld.run(campaignId, project.id, ids[platform], platform, title, `${link[platform]}${crypto.randomBytes(6).toString('hex')}`, iso(daysAgo), iso(1)).lastInsertRowid);
      addMetric.run(postId, iso(1), views, Math.round(views * likeRate), Math.round(views * likeRate * 0.1), platform === 'instagram' ? null : Math.round(views * likeRate * 0.2), null);
    }
  }
  // Two campaigns written by AI, waiting as drafts.
  const addDraft = db.prepare(`INSERT INTO drafts (project_id, name, why, kind, video_id, title, description, hashtags, account_ids, storyboard, video_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const brew = video['cold-brew.mp4'];
  addDraft.run(project.id, 'The 18-hour wait', 'Short process clips are your best format: "Latte art in 20 seconds" has 3 times your average views, and TikTok brings most of them.', 'video', brew.id,
    brew.title, brew.description, brew.hashtags, JSON.stringify([ids.tiktok, ids.instagram, ids.youtube]), JSON.stringify({ scenes: clips.at(-1)[4] }), 'ready');
  addDraft.run(project.id, 'Ask for the off-menu order', 'Text posts do better on LinkedIn than on X for you, and "Meet the barista" got the most comments.', 'text', null,
    'What is your off-menu order?', 'Ana keeps a list of the drinks regulars invented. Tell us yours and the best one goes on the board for a week.', '#coffee', JSON.stringify([ids.linkedin, ids.x]), null, '');
  db.close();

  // --- the recording --------------------------------------------------------------
  const { chromium } = await import('playwright-core');
  browser = await chromium.launch({ executablePath: findChrome(), headless: true, args: ['--hide-scrollbars', '--force-device-scale-factor=1'] });
  const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1, colorScheme: 'dark' });
  await context.addInitScript(({ projectId, dataDir: dir }) => {
    localStorage.setItem('rp.project', String(projectId));
    addEventListener('DOMContentLoaded', () => {
      // The throwaway data folder of this recording is shown as the folder a normal install uses.
      const tidy = () => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.nodeValue.includes(dir)) n.nodeValue = n.nodeValue.replace(/\S*reelpilot-walkthrough-[A-Za-z0-9_-]+/g, 'reelpilot/data');
        for (const el of document.querySelectorAll('[placeholder]')) if (el.placeholder.includes(dir)) el.placeholder = el.placeholder.replace(/\S*reelpilot-walkthrough-[A-Za-z0-9_-]+/g, 'reelpilot/data');
      };
      new MutationObserver(tidy).observe(document.body, { childList: true, subtree: true, characterData: true });
      const style = document.createElement('style');
      style.textContent = `
        #wt-caption, #wt-cursor { position: fixed; margin: 0; border: 0; inset: auto; overflow: visible; pointer-events: none; }
        #wt-caption { left: 50%; bottom: 26px; transform: translateX(-50%); width: max-content; max-width: 1040px; padding: 14px 24px; border-radius: 14px;
          background: rgba(10, 11, 16, .94); color: #fff; font: 600 23px/1.35 system-ui, sans-serif; text-align: center; box-shadow: 0 8px 30px rgba(0,0,0,.5); outline: 1px solid rgba(255,255,255,.14); }
        #wt-caption:empty { display: none; }
        #wt-cursor { left: 0; top: 0; width: 22px; height: 22px; padding: 0; border-radius: 50%; background: rgba(255, 214, 80, .85); outline: 2px solid rgba(0,0,0,.55); translate: -50% -50%; }
        #wt-cursor.down { scale: .7; background: rgba(255, 150, 60, .95); }`;
      document.head.append(style);
      for (const id of ['wt-caption', 'wt-cursor']) {
        const el = document.createElement('div');
        el.id = id;
        el.popover = 'manual';
        document.documentElement.append(el);
        el.showPopover();
      }
      const cursor = document.getElementById('wt-cursor');
      addEventListener('mousemove', (e) => { cursor.style.left = `${e.clientX}px`; cursor.style.top = `${e.clientY}px`; }, true);
      addEventListener('mousedown', () => cursor.classList.add('down'), true);
      addEventListener('mouseup', () => cursor.classList.remove('down'), true);
      // Keep both above anything the app opens later (a dialog, for example).
      window.__raise = () => { for (const id of ['wt-caption', 'wt-cursor']) { const el = document.getElementById(id); el.hidePopover(); el.showPopover(); } };
    });
  }, { projectId: project.id, dataDir: path.basename(dataDir) });
  const page = await context.newPage();
  page.on('pageerror', (err) => console.error('[page error]', err.message));
  page.on('console', (m) => m.type() === 'error' && console.error('[page console]', m.text().slice(0, 300)));

  // Frames are taken in a loop while the steps below run; `paused` makes a jump cut.
  const frames = [];
  let recording = true;
  let paused = false;
  let skipped = 0;
  let pausedAt = 0;
  const loop = (async () => {
    while (recording) {
      const started = Date.now();
      if (!paused) {
        const data = await page.screenshot({ type: 'jpeg', quality: 86, timeout: 5000, animations: 'allow', caret: 'initial' })
          .catch((err) => { if (!frames.length) console.error('[frame]', err.message.split('\n')[0]); return null; });
        if (data && !paused) {
          const file = path.join(framesDir, `f${String(frames.length).padStart(6, '0')}.jpg`);
          fs.writeFileSync(file, data);
          frames.push({ file, t: started - skipped });
        }
      }
      await sleep(Math.max(5, 80 - (Date.now() - started)));
    }
  })();
  const cut = (on) => { if (on) { paused = true; pausedAt = Date.now(); } else { skipped += Date.now() - pausedAt; paused = false; } };

  const say = async (text, extra = 0) => {
    await page.evaluate((t) => { document.getElementById('wt-caption').textContent = t; window.__raise(); }, text);
    await sleep(1300 + text.split(/\s+/).length * 290 + extra);
  };
  const at = { x: W / 2, y: H / 2 };
  const moveTo = async (target, { dx = 0, dy = 0 } = {}) => {
    const loc = typeof target === 'string' ? page.locator(target).first() : target;
    await loc.waitFor({ state: 'visible', timeout: 15000 });
    await loc.evaluate((el) => { const r = el.getBoundingClientRect(); if (r.top < 90 || r.bottom > innerHeight - 150) scrollTo({ top: scrollY + r.top - 220, behavior: 'smooth' }); });
    await sleep(650);
    const box = await loc.boundingBox();
    at.x = box.x + box.width / 2 + dx;
    at.y = box.y + box.height / 2 + dy;
    await page.mouse.move(at.x, at.y, { steps: 22 });
    await sleep(250);
    return loc;
  };
  const click = async (target, options) => {
    await moveTo(target, options);
    await page.mouse.down();
    await sleep(110);
    await page.mouse.up();
    await sleep(500);
  };
  const type = async (target, text) => {
    await click(target);
    await page.keyboard.type(text, { delay: 38 });
    await sleep(300);
  };
  const pick = async (target, value) => {
    const loc = await moveTo(target);
    await sleep(200);
    await loc.selectOption(value);
    await sleep(700);
  };
  const scroll = async (top) => { await page.evaluate((y) => scrollTo({ top: y, behavior: 'smooth' }), top); await sleep(900); };
  const shot = (name) => page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  const hideOverlay = async (hidden) => page.evaluate((h) => { for (const id of ['wt-caption', 'wt-cursor']) document.getElementById(id).style.visibility = h ? 'hidden' : ''; }, hidden);
  const cleanShot = async (name) => { cut(true); await hideOverlay(true); await shot(name); await hideOverlay(false); cut(false); };

  await page.goto(BASE);
  await page.waitForSelector('form[data-submit=login]');
  await page.mouse.move(at.x, at.y);

  await say('ReelPilot runs on your own computer. The first time, create your user; after that, sign in.');
  await type('input[name=email]', login.email);
  await type('input[name=password]', login.password);
  await click('form[data-submit=login] button.primary');
  await page.waitForSelector('nav.nav');
  await moveTo('.setup');
  await say('Home shows the path: add your projects, add their social accounts, bring in the posts already there, then start campaigns.', 500);
  await cleanShot('home');
  await moveTo('select.project');
  await say('Everything is organised by project: one for each brand, client or influencer you post for.');
  await pick('select.project', { label: 'Trail Running Club' });
  await sleep(600);
  await pick('select.project', { label: 'Corner Coffee' });

  await click('nav.nav a[href="#/accounts"]');
  await page.waitForSelector('button[data-act=connectAccount], .card');
  await say('Add each social account to its project, then press Connect.');
  await say('A Chrome window opens on that site. You sign in there yourself, once. ReelPilot never sees your password.', 600);
  await cleanShot('accounts');
  await moveTo('label.check:has(input[name=importExisting])');
  await say('Tick "Include existing posts" and the posts already on that account are read into analytics, with their numbers.', 400);

  await click(`button[data-act=renameProject][data-id="${project.id}"]`);
  await page.waitForSelector('dialog[open] input[name=generatorDir]');
  await page.evaluate(() => window.__raise());
  await say('Does the project have its own recording studio or render script? Plug it in as the project\'s video generator.', 300);
  await type('dialog[open] input[name=generatorDir]', 'examples/generator');
  await type('dialog[open] input[name=generatorCommand]', 'node make-video.mjs');
  await click('dialog[open] button[data-act=testGenerator]');
  await page.waitForSelector('dialog[open] #generator-test.ok');
  await page.evaluate(() => window.__raise());
  await say('ReelPilot asks it what it can make, and AI-written campaigns then get their videos from it. Without one, the built-in video maker is used.', 600);
  await cleanShot('generator');
  await click('dialog[open] button[data-act=closeDialog]');
  if (await page.locator('dialog[open]').count()) await page.keyboard.press('Escape');
  await page.waitForSelector('dialog[open]', { state: 'detached', timeout: 5000 }).catch(() => {});
  await call('PATCH', `/api/projects/${project.id}`, { generatorDir: '', generatorCommand: '' });

  await click('nav.nav a[href="#/library"]');
  await page.waitForSelector('button[data-act=campaignFor]');
  await say('Videos: add files or import a folder. Each video keeps its title, text and hashtags.');
  await click(`button[data-act=campaignFor][data-id="${video['latte-art.mp4'].id}"]`);

  await page.waitForSelector('form[data-submit=startCampaign]');
  await say('A campaign is one thing to say, sent to the accounts you choose.');
  await scroll(430);
  await say('The text comes from the video. Change it here for this campaign, or pick Text only to post without a video.', 400);
  await moveTo(`select[name="kind-${ids.instagram}"]`);
  await say('Every account gets one post, in the format you choose for it.');
  await pick(`select[name="kind-${ids.instagram}"]`, 'image');
  await pick(`select[name="kind-${ids.x}"]`, 'text');
  await moveTo('#picture-preview');
  await say('A picture post uses one frame of the video. You pick the moment.');
  await click(`input[name="warm-${ids.tiktok}"]`);
  await click(`input[name="warm-${ids.instagram}"]`);
  await moveTo('input[name=warmupMinutes]');
  await page.locator('input[name=warmupMinutes]').fill('1');
  await page.locator('input[name=warmupMinutes]').dispatchEvent('change');
  await say('Warm up first: ReelPilot watches that account\'s feed for a few minutes, and likes a few clips, before it posts.', 600);
  await pick('select[name=warmupComments]', '1');
  await type('textarea[name=commentLines]', 'This is so well done');
  await say('Opt in to comments and it also leaves a few on other people\'s clips, from lines you wrote. They are public, so they are off unless you ask.', 600);
  await page.locator('.targets').evaluate((el) => scrollTo({ top: scrollY + el.getBoundingClientRect().top - 130, behavior: 'smooth' }));
  await sleep(900);
  await cleanShot('new-campaign');
  await say('This demo sends only to the built-in test account, so nothing is posted anywhere.');
  await click('button[data-act=tickTargets]');
  await click(`input[name=accountIds][value="${ids.sandbox}"]`);
  await click(`input[name="warm-${ids.sandbox}"]`);
  await moveTo('input[name=dryRun]');
  await say('Schedule it for later, or tick Dry run to rehearse every step on the real site without posting.', 300);
  await click('#compose-go');

  await page.waitForSelector('details.camp');
  const newest = async () => (await call('GET', `/api/projects/${project.id}/posts`)).posts.sort((a, b) => b.id - a.id)[0];
  const until = async (test, seconds) => { for (let i = 0; i < seconds * 4 && !test(await newest()); i += 1) await sleep(250); };
  await until((p) => /watched/.test(p.progress) || p.status !== 'uploading' && p.status !== 'queued', 30);
  await moveTo('details.camp');
  await say('Campaigns: each campaign with its posts underneath, live. This one is warming up on the feed first.', 1500);
  // Most of the minute of warm-up is skipped in the video.
  cut(true);
  await until((p) => !/Warming|Opening the browser/.test(p.progress) || !['uploading', 'queued'].includes(p.status), 120);
  cut(false);
  await until((p) => p.status !== 'uploading' && p.status !== 'queued', 60);
  if ((await newest()).status !== 'published') throw new Error(`The demo post ended as ${(await newest()).status}: ${(await newest()).error}`);
  await sleep(900);
  await say('A minute later the warm-up is done and the post is published, with a link to it.', 500);
  await cleanShot('campaigns');

  if (!(await page.locator('details.camp:has(.chip.bad)').first().evaluate((el) => el.open))) await click('details.camp:has(.chip.bad) summary', { dx: -200 });
  await moveTo('details.camp:has(.chip.bad) button[data-act=retryPost]');
  await say('If one post fails, the rest still go out. Retry just that one...');
  await click(`details.camp:has(.chip.bad) button[data-act=postDetail][data-id="${failedPost}"]`);
  await page.waitForSelector('dialog[open] input[name=postUrl]');
  await page.evaluate(() => window.__raise());
  await say('...or post it yourself and paste the link, so its numbers are tracked with the rest.');
  await type('dialog[open] form[data-submit=resolvePost] input[name=postUrl]', 'https://www.tiktok.com/@cornercoffee/video/7420013311');
  await click('dialog[open] form[data-submit=resolvePost] button');
  await sleep(900);
  await page.evaluate(() => window.__raise());
  await click('dialog[open] button[data-act=closeDialog]');
  if (await page.locator('dialog[open]').count()) await page.keyboard.press('Escape');
  await page.waitForSelector('dialog[open]', { state: 'detached', timeout: 5000 }).catch(() => {});

  await scroll(0);
  await click('button[data-act=queueFilter][data-key=history]');
  await page.waitForSelector('.history');
  await say('History: every campaign you have sent, with its views, likes and comments, and how it did against your average.', 900);
  await cleanShot('history');
  await click('button[data-act=queueFilter][data-key=all]');
  await moveTo('.drafts .draft');
  await say('AI can write your next campaigns from those numbers: the text, the format, the accounts and a video. On your own API key.', 500);
  await moveTo('.drafts button[data-act=launchDraft]');
  await say('They wait as drafts. Launch one, rehearse it with a dry run, or edit it first.', 400);
  await cleanShot('drafts');

  await click('nav.nav a[href="#/analytics"]');
  await page.waitForSelector('select[data-change=analyticsEvery]');
  await moveTo('select[data-change=analyticsEvery]');
  await say('Analytics are collected on the schedule you choose: every hour, every 12 or 24 hours, or only when you press Collect now.', 500);
  await moveTo('.ideas li');
  await say('After each collection, ReelPilot suggests what to post next, from your own numbers.', 1800);
  await cleanShot('analytics');
  await scroll(620);
  await say('Totals, views over time, and each platform side by side.', 600);
  await page.evaluate(() => scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' }));
  await sleep(1000);
  await say('Every campaign with each of its posts underneath, and the earlier posts that were read in from your accounts.', 1200);
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'smooth' }));
  await sleep(700);
  await say('That is ReelPilot: add projects and accounts, start campaigns, read the numbers. Setup steps are in the README.', 1500);

  recording = false;
  await Promise.race([loop, sleep(8000)]);
  if (!frames.length) throw new Error('No frames were captured.');
  await browser.close();

  // --- frames to video ------------------------------------------------------------
  const list = frames.map((f, i) => `file '${f.file}'\nduration ${(Math.max(0.03, ((frames[i + 1]?.t ?? f.t + 80) - f.t) / 1000)).toFixed(3)}`).join('\n');
  fs.writeFileSync(path.join(dataDir, 'frames.txt'), `${list}\nfile '${frames.at(-1).file}'\n`);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', path.join(dataDir, 'frames.txt'),
    '-vf', 'fps=20,format=yuv420p', '-c:v', 'libx264', '-preset', 'slow', '-crf', '27', '-movflags', '+faststart', OUT]);
  const seconds = (frames.at(-1).t - frames[0].t) / 1000;
  console.log(`Wrote ${OUT}: ${Math.round(seconds)} s, ${(fs.statSync(OUT).size / 1e6).toFixed(1)} MB, ${frames.length} frames. Screenshots are in ${SHOTS}.`);
} catch (err) {
  console.error(err);
  process.exitCode = 1;
  if (process.env.WT_DEBUG_SHOT) await browser?.contexts()[0]?.pages()[0]?.screenshot({ path: process.env.WT_DEBUG_SHOT }).catch(() => {});
} finally {
  await browser?.close().catch(() => {});
  cleanUp();
  await sleep(500);
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit();
}
