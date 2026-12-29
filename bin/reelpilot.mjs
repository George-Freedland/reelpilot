#!/usr/bin/env node
// Command line client for a running ReelPilot server. It lets a script or a
// coding agent start campaigns with one command instead of driving a browser.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CONFIG = path.join(os.homedir(), '.reelpilot.json');
const HELP = `reelpilot <command>

  login <token> [--url http://127.0.0.1:4747]   save an API token (create one in Settings)
  projects                                      list projects
  accounts  --project <name>                    list a project's accounts
  upload    --project <name> --dir <folder>     import a folder and start a campaign for every video in it
            --project <name> <file.mp4> ...     or for specific files
            [--as video|picture]                send the video, or a picture taken from it (default: video)
  post      --project <name> --text "..."       start a text-only campaign (X, LinkedIn)
            [--title "..."] [--hashtags "#a #b"]
  options for upload and post:
            [--platforms instagram,tiktok,youtube,x,linkedin]   default: every connected account that takes the format
            [--warmup <minutes>]                watch the feed first on accounts that have one
            [--dry-run] [--at <ISO time>] [--wait]
  status    --project <name>                    recent posts and their state
  analytics --project <name>                    totals and per-campaign numbers
`;

function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--') || ['dry-run', 'wait'].includes(key)) flags[key] = true;
      else flags[key] = argv[++i];
    } else rest.push(a);
  }
  return { flags, rest };
}

const config = fs.existsSync(CONFIG) ? JSON.parse(fs.readFileSync(CONFIG, 'utf8')) : {};
const baseUrl = () => process.env.REELPILOT_URL || config.url || 'http://127.0.0.1:4747';
const token = () => process.env.REELPILOT_TOKEN || config.token;

async function api(method, url, body) {
  if (!token()) throw new Error('Not logged in. Create a token in Settings, then run: reelpilot login <token>');
  const headers = { Authorization: `Bearer ${token()}` };
  let payload = body;
  if (body && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(`${baseUrl()}/api${url}`, { method, headers, body: payload });
  } catch {
    throw new Error(`Could not reach ReelPilot at ${baseUrl()}. Start it with: npm start`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

async function findProject(name) {
  if (!name) throw new Error('Pass --project <name>.');
  const { projects } = await api('GET', '/projects');
  const match = projects.find((p) => p.name.toLowerCase() === String(name).toLowerCase())
    || projects.find((p) => p.name.toLowerCase().replace(/\s+/g, '') === String(name).toLowerCase().replace(/[\s-]+/g, ''));
  if (!match) throw new Error(`No project named "${name}". You have: ${projects.map((p) => p.name).join(', ') || '(none)'}`);
  return match;
}

const table = (rows) => {
  if (!rows.length) return console.log('(nothing)');
  const keys = Object.keys(rows[0]);
  const width = (k) => Math.max(k.length, ...rows.map((r) => String(r[k] ?? '').length));
  console.log(keys.map((k) => k.toUpperCase().padEnd(width(k))).join('  '));
  for (const r of rows) console.log(keys.map((k) => String(r[k] ?? '').padEnd(width(k))).join('  '));
};

const commands = {
  async login({ rest, flags }) {
    if (!rest[0]) throw new Error('Usage: reelpilot login <token>');
    const next = { token: rest[0], url: flags.url || config.url || 'http://127.0.0.1:4747' };
    fs.writeFileSync(CONFIG, JSON.stringify(next, null, 2), { mode: 0o600 });
    Object.assign(config, next);
    const { user } = await api('GET', '/auth/me');
    console.log(`Logged in as ${user.email}. Token saved to ${CONFIG}`);
  },

  async projects() {
    const { projects } = await api('GET', '/projects');
    table(projects.map((p) => ({ name: p.name, accounts: p.accounts, videos: p.videos, published: p.published })));
  },

  async accounts({ flags }) {
    const project = await findProject(flags.project);
    const kind = { video: 'video', picture: 'image', image: 'image' }[flags.as || 'video'];
    if (!kind) throw new Error('--as takes video or picture.');
    const postIds = [];
    for (const v of videos) postIds.push(...await startCampaign(project, flags, kind, { videoId: v.id }));
    console.log(`Started ${videos.length} campaign(s), ${postIds.length} post(s).`);
    if (flags.wait) await waitFor(project, postIds);
  },

  async post({ flags }) {
    const project = await findProject(flags.project);
    if (!flags.text || flags.text === true) throw new Error('Pass --text "what to post".');
    const postIds = await startCampaign(project, flags, 'text', {
      title: flags.title === true ? '' : flags.title || '', description: String(flags.text), hashtags: flags.hashtags === true ? '' : flags.hashtags || '',
    });
    console.log(`Started a text campaign, ${postIds.length} post(s).`);
    if (flags.wait) await waitFor(project, postIds);
  },

  async status({ flags }) {
    const project = await findProject(flags.project);
    const { posts } = await api('GET', `/projects/${project.id}/posts`);
    table(posts.slice(0, 40).map((p) => ({ id: p.id, status: p.status, platform: p.platform, format: p.kind, campaign: p.campaign_name, views: p.views ?? '', link: p.post_url || '' })));
  },

  async analytics({ flags }) {
    const project = await findProject(flags.project);
    const a = await api('GET', `/projects/${project.id}/analytics`);
    console.log(`${a.totals.posts} posts, ${a.totals.views ?? '–'} views, ${a.totals.likes ?? '–'} likes, ${a.totals.comments ?? '–'} comments\n`);
    table(a.campaigns.map((c) => ({ campaign: c.name, views: c.totals.views ?? '–', likes: c.totals.likes ?? '–', comments: c.totals.comments ?? '–', platforms: c.posts.map((p) => p.platform).join(',') })));
  },
};

/** Starts one campaign on every connected account that takes this format (or on --platforms). */
async function startCampaign(project, flags, kind, content) {
  const [{ accounts }, { platforms }] = await Promise.all([api('GET', `/projects/${project.id}/accounts`), api('GET', '/platforms')]);
  const takes = (a) => (platforms.find((p) => p.id === a.platform)?.kinds || ['video']).includes(kind);
  const wanted = flags.platforms ? String(flags.platforms).split(',').map((s) => s.trim().toLowerCase()) : null;
  const targets = accounts.filter((a) => a.status === 'connected' && takes(a) && (!wanted || wanted.includes(a.platform)));
  if (!targets.length) throw new Error('No connected account matches. Connect accounts in the ReelPilot dashboard first.');
  const { postIds } = await api('POST', `/projects/${project.id}/campaigns`, {
    ...content, kind, accountIds: targets.map((a) => a.id), dryRun: !!flags['dry-run'], scheduledAt: flags.at || null,
    warmupMinutes: Number(flags.warmup) || 0,
  });
  return postIds;
}

/** Prints each post as it finishes; the exit code says whether all of them went through. */
async function waitFor(project, postIds) {
  const done = new Set();
  for (;;) {
    const { posts } = await api('GET', `/projects/${project.id}/posts`);
    for (const p of posts.filter((x) => postIds.includes(x.id))) {
      if (!['queued', 'uploading'].includes(p.status) && !done.has(p.id)) {
        done.add(p.id);
        console.log(`${p.status.padEnd(12)} ${p.platform.padEnd(10)} ${p.campaign_name}${p.post_url ? `  ${p.post_url}` : ''}${p.error ? `  (${p.error})` : ''}`);
      }
    }
    if (done.size === postIds.length) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  const { posts } = await api('GET', `/projects/${project.id}/posts`);
  if (posts.some((p) => postIds.includes(p.id) && !['published', 'dry_run_ok'].includes(p.status))) process.exitCode = 1;
}

const [command, ...argv] = process.argv.slice(2);
if (!command || !commands[command]) {
  console.log(HELP);
  process.exit(command ? 1 : 0);
}
commands[command](parseArgs(argv)).catch((err) => {
  console.error(err.message);
  process.exit(1);
});
