// ReelPilot dashboard. No build step: plain modules, template strings and one
// delegated click/submit handler. Every interpolated value is HTML-escaped by
// the `h` tag unless it is itself the result of `h`.

class Raw {
  constructor(s) { this.s = s; }
  toString() { return this.s; }
}
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const toHtml = (v) => (v == null || v === false ? '' : v instanceof Raw ? v.s : Array.isArray(v) ? v.map(toHtml).join('') : escapeHtml(v));
const h = (strings, ...values) => new Raw(strings.reduce((out, s, i) => out + s + (i < values.length ? toHtml(values[i]) : ''), ''));

const $ = (sel, root = document) => root.querySelector(sel);
const app = $('#app');
const dialog = $('#dialog');

async function api(method, url, body) {
  const options = { method, headers: { 'X-Requested-With': 'reelpilot' } };
  if (body instanceof FormData) options.body = body;
  else if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const res = await fetch(`/api${url}`, options);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.user) {
    state.user = null;
    render();
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function toast(message, bad = false) {
  const el = document.createElement('div');
  el.className = `toast${bad ? ' bad' : ''}`;
  el.textContent = message;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), bad ? 7000 : 3500);
}

const state = {
  user: null,
  platforms: [],
  projects: [],
  projectId: Number(localStorage.getItem('rp.project')) || null,
  route: 'overview',
  data: null,
  authTab: 'login',
  queueFilter: 'all',
  activeCount: 0,
};

const platform = (id) => state.platforms.find((p) => p.id === id) || { id, name: id, color: '#888', limits: {} };
const currentProject = () => state.projects.find((p) => p.id === state.projectId) || null;

// --- formatting -----------------------------------------------------------------

const num = (n) => (n == null ? '–' : Number(n).toLocaleString('en-US'));
const compact = (n) => (n == null ? '–' : Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n));
const duration = (s) => (s == null ? '' : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`);
const fileSize = (b) => (b == null ? '' : b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${(b / 1e6).toFixed(1)} MB`);
const parseTime = (t) => new Date(/[zZ]|[+-]\d\d:\d\d$/.test(t) ? t : `${t.replace(' ', 'T')}Z`);

function ago(t) {
  if (!t) return '';
  const s = (Date.now() - parseTime(t).getTime()) / 1000;
  if (s < 0) return parseTime(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return parseTime(t).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

const STATUS = {
  queued: ['Queued', ''],
  warming_up: ['Warming up', 'live'],
  uploading: ['Uploading', 'live'],
  published: ['Published', 'ok'],
  dry_run_ok: ['Dry run OK', 'ok'],
  unconfirmed: ['Check needed', 'warn'],
  needs_login: ['Signed out', 'warn'],
  failed: ['Failed', 'bad'],
  canceled: ['Canceled', ''],
};
const ACTIVE = ['queued', 'warming_up', 'uploading'];
const ATTENTION = ['failed', 'unconfirmed', 'needs_login'];

function statusChip(post) {
  let [label, tone] = STATUS[post.status] || [post.status, ''];
  if (post.status === 'queued' && post.scheduled_at && parseTime(post.scheduled_at) > new Date()) {
    label = `Scheduled ${parseTime(post.scheduled_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  }
  return h`<span class="chip ${tone}">${label}</span>`;
}

const plat = (id) => h`<span class="plat"><span class="dot" style="background:${platform(id).color}"></span>${platform(id).name}</span>`;
const thumb = (videoId, has, cls = 'thumb') => (has
  ? h`<img class="${cls}" src="/api/videos/${videoId}/thumb" alt="" loading="lazy">`
  : h`<div class="${cls}"></div>`);

// --- views ------------------------------------------------------------------------

const pid = () => state.projectId;

const views = {
  overview: {
    title: 'Overview',
    live: true,
    load: async () => {
      const [posts, accounts, analytics] = await Promise.all([
        api('GET', `/projects/${pid()}/posts`), api('GET', `/projects/${pid()}/accounts`), api('GET', `/projects/${pid()}/analytics`),
      ]);
      return { posts: posts.posts, accounts: accounts.accounts, analytics };
    },
    render: ({ posts, accounts, analytics }) => {
      const active = posts.filter((p) => ACTIVE.includes(p.status)).length;
      const attention = posts.filter((p) => ATTENTION.includes(p.status)).length;
      return h`
        ${head('Overview', currentProject().name, h`<a class="btn" href="#/upload"><b>New upload</b></a>`)}
        <div class="stack">
          <div class="tiles">
            <div class="card tile"><b>${num(analytics.totals.posts)}</b><span class="muted">Published posts</span></div>
            <div class="card tile"><b>${num(active)}</b><span class="muted">In the queue</span></div>
            <div class="card tile"><b>${num(attention)}</b><span class="muted">Need attention</span></div>
            <div class="card tile"><b>${compact(analytics.totals.views)}</b><span class="muted">Views tracked</span></div>
            <div class="card tile"><b>${compact(analytics.totals.likes)}</b><span class="muted">Likes tracked</span></div>
          </div>
          <div class="card">
            <div class="row"><h2 class="grow">Accounts</h2><a href="#/accounts">Manage</a></div>
            ${accounts.length ? h`<div class="row">${accounts.map((a) => h`<span class="chip ${a.status === 'connected' ? 'ok' : 'warn'}">${platform(a.platform).name} · ${a.label}</span>`)}</div>`
              : h`<p class="muted">No accounts yet. <a href="#/accounts">Add your first account</a> to start posting.</p>`}
          </div>
          <div class="card">
            <div class="row"><h2 class="grow">Recent posts</h2><a href="#/queue">Open queue</a></div>
            ${posts.length ? postTable(posts.slice(0, 8), false) : h`<p class="muted">Nothing uploaded yet.</p>`}
          </div>
        </div>`;
    },
  },

  accounts: {
    title: 'Accounts',
    live: true,
    load: async () => (await api('GET', `/projects/${pid()}/accounts`)).accounts,
    render: (accounts) => h`
      ${head('Accounts', 'Each account gets its own Chrome profile. You sign in once in that window; ReelPilot never sees or stores your passwords.')}
      <div class="stack">
        ${accounts.length ? h`<div class="card table-wrap"><table class="table">
          <tr><th>Platform</th><th>Account</th><th>Status</th><th></th></tr>
          ${accounts.map((a) => h`<tr>
            <td>${plat(a.platform)}</td>
            <td><b>${a.label}</b>${a.handle ? h` <span class="muted">${a.handle}</span>` : ''}
              ${a.start_url ? h`<div class="muted small truncate" style="max-width:320px">Starts at ${a.start_url}</div>` : ''}</td>
            <td>${a.connecting ? h`<span class="chip live">Waiting for you to sign in</span>`
              : a.status === 'connected' ? h`<span class="chip ok">Connected</span>`
              : a.status === 'needs_login' ? h`<span class="chip warn">Signed out</span>` : h`<span class="chip">Not connected</span>`}
              ${a.last_checked_at && !a.connecting ? h`<div class="muted small">checked ${ago(a.last_checked_at)}</div>` : ''}</td>
            <td><div class="row" style="justify-content:flex-end;flex-wrap:nowrap">
              ${a.connecting ? h`<button data-act="cancelConnect" data-id="${a.id}">Close window</button>`
                : h`<button class="${a.status === 'connected' ? '' : 'primary'}" data-act="connect" data-id="${a.id}">${a.status === 'connected' ? 'Open browser' : 'Connect'}</button>
                    <button data-act="checkAccount" data-id="${a.id}">Check</button>`}
              <button data-act="editAccount" data-id="${a.id}">Edit</button>
              <button class="danger" data-act="removeAccount" data-id="${a.id}" data-label="${a.label}">Remove</button>
            </div></td></tr>`)}
        </table></div>` : h`<div class="card empty">No accounts in this project yet. Add one below, then press Connect to sign in.</div>`}
        <form class="card fields" data-submit="addAccount">
          <h2>Add an account</h2>
          <div class="fields two">
            <label>Platform<select name="platform" required>${state.platforms.map((p) => h`<option value="${p.id}">${p.name}</option>`)}</select></label>
            <label>Name <span class="hint">how it shows in ReelPilot</span><input name="label" placeholder="SeedHub main" maxlength="80"></label>
          </div>
          <div class="fields two">
            <label>Handle <span class="hint">optional, filled in after sign-in when possible</span><input name="handle" placeholder="@yourhandle" maxlength="80"></label>
            <label>Start page <span class="hint">optional, e.g. a LinkedIn company page's post address</span><input name="startUrl" placeholder="https://" maxlength="500"></label>
          </div>
          <div><button class="primary">Add account</button></div>
        </form>
      </div>`,
  },

  library: {
    title: 'Library',
    live: false,
    load: async () => (await api('GET', `/projects/${pid()}/videos`)).videos,
    render: (videos) => h`
      ${head('Library', 'The videos in this project and the text that goes out with them.')}
      <div class="stack">
        <div class="card fields">
          <div class="row">
            <label class="btn" style="font-weight:600">Add videos<input type="file" accept="video/*,.mp4,.mov,.m4v,.webm" multiple hidden data-change="uploadVideos"></label>
            <span class="muted">or import a folder on this machine without copying it:</span>
          </div>
          <form class="row" data-submit="importFolder">
            <input class="grow" style="width:auto" name="dir" placeholder="~/Code/seedhub/marketing/shorts" required>
            <button>Import folder</button>
          </form>
          <p class="muted small" style="margin:0">Importing also reads captions from a Markdown sheet in that folder (<code>**Title:**</code>, <code>**Description:**</code>, <code>**Hashtags:**</code> under a heading naming each file), or from <code>clip.json</code> / <code>clip.txt</code> next to <code>clip.mp4</code>.</p>
        </div>
        ${videos.length ? h`<div class="grid">${videos.map((v) => h`<div class="card vcard">
            ${thumb(v.id, v.has_thumb, 'pic')}
            <div class="body">
              <b class="truncate" title="${v.title}">${v.title || v.original_name}</b>
              <span class="muted small">${[duration(v.duration), v.width ? `${v.width}×${v.height}` : '', fileSize(v.size)].filter(Boolean).join(' · ')}</span>
              <span class="muted small">${v.published ? `Published ${v.published}×` : 'Not posted yet'}${Object.keys(v.overrides).length ? ' · custom text' : ''}</span>
              <div class="row"><button data-act="editVideo" data-id="${v.id}">Edit text</button><button class="danger" data-act="removeVideo" data-id="${v.id}">Remove</button></div>
            </div></div>`)}</div>`
          : h`<div class="card empty">No videos yet.</div>`}
      </div>`,
  },

  upload: {
    title: 'Upload',
    live: false,
    load: async () => {
      const [videos, accounts] = await Promise.all([api('GET', `/projects/${pid()}/videos`), api('GET', `/projects/${pid()}/accounts`)]);
      return { videos: videos.videos, accounts: accounts.accounts };
    },
    render: ({ videos, accounts }) => {
      if (!videos.length || !accounts.length) {
        return h`${head('Upload')}<div class="card empty">
          ${!accounts.length ? h`<p>First <a href="#/accounts">add and connect an account</a>.</p>` : ''}
          ${!videos.length ? h`<p>Then <a href="#/library">add videos to the library</a>.</p>` : ''}</div>`;
      }
      const withFeed = accounts.some((a) => platform(a.platform).feed);
      return h`
        ${head('Upload', 'Pick videos and accounts. Every video goes to every account you tick.')}
        <form class="stack" data-submit="startBatch" data-change="composeSummary">
          <div class="card">
            <div class="row"><h2 class="grow">1. Videos</h2><button type="button" class="link" data-act="tickAll" data-name="videoIds">Select all</button></div>
            <div class="grid">${videos.map((v) => h`<label class="card vcard" style="font-weight:400">
              <input type="checkbox" name="videoIds" value="${v.id}">
              ${thumb(v.id, v.has_thumb, 'pic')}
              <div class="body"><b class="truncate">${v.title || v.original_name}</b>
              <span class="muted small">${duration(v.duration)}${v.published ? ` · posted ${v.published}×` : ''}</span></div></label>`)}</div>
          </div>
          <div class="card">
            <div class="row"><h2 class="grow">2. Accounts</h2><button type="button" class="link" data-act="tickAll" data-name="accountIds">Select all connected</button></div>
            <div class="grid" style="grid-template-columns:repeat(auto-fill,minmax(240px,1fr))">${accounts.map((a) => h`<label class="pick">
              <input type="checkbox" name="accountIds" value="${a.id}" ${a.status === 'connected' ? '' : new Raw('disabled')}>
              <span class="grow">${plat(a.platform)}<br><span class="muted small">${a.label}${a.status === 'connected' ? '' : ' · connect it first'}</span></span></label>`)}</div>
          </div>
          <div class="card fields">
            <h2>3. Options</h2>
            <div class="fields two">
              <label>Warm up first <span class="hint">minutes of watching the feed on each account before its first post; 0 turns it off</span>
                <input type="number" name="warmupMinutes" min="0" max="20" step="0.5" value="0" ${withFeed ? '' : new Raw('disabled')}></label>
              <label>Schedule <span class="hint">leave empty to start now; ReelPilot must be running at that time</span>
                <input type="datetime-local" name="scheduledAt"></label>
            </div>
            <label class="check"><input type="checkbox" name="dryRun"> Dry run: go through every step but stop before the final post button</label>
          </div>
          <div class="card row">
            <span class="grow" id="compose-summary">Nothing selected yet.</span>
            <button class="primary big" id="compose-go" disabled>Start upload</button>
          </div>
        </form>`;
    },
  },

  queue: {
    title: 'Queue',
    live: true,
    load: async () => (await api('GET', `/projects/${pid()}/posts`)).posts,
    render: (posts) => {
      const filters = {
        all: ['All', () => true],
        active: ['In progress', (p) => ACTIVE.includes(p.status)],
        attention: ['Need attention', (p) => ATTENTION.includes(p.status)],
        published: ['Published', (p) => p.status === 'published'],
      };
      const shown = posts.filter(filters[state.queueFilter][1]);
      return h`
        ${head('Queue', 'Every upload, live. Open a row to see its steps, a screenshot of any failure, and the text that was used.')}
        <div class="stack">
          <div class="row">${Object.entries(filters).map(([key, [label, fn]]) => h`<button class="${state.queueFilter === key ? 'primary' : ''}" data-act="queueFilter" data-key="${key}">${label} (${posts.filter(fn).length})</button>`)}</div>
          ${shown.length ? h`<div class="card table-wrap">${postTable(shown, true)}</div>` : h`<div class="card empty">Nothing here.</div>`}
        </div>`;
    },
  },

  analytics: {
    title: 'Analytics',
    live: true,
    load: async () => api('GET', `/projects/${pid()}/analytics`),
    render: (a) => {
      const max = Math.max(1, ...a.byPlatform.map((p) => p.views));
      return h`
        ${head('Analytics', 'Numbers are read from each post\'s page with the account that posted it: hourly for two days, then every six hours, then daily.',
          h`<button data-act="refreshMetrics">Refresh now</button>`)}
        ${a.totals.posts ? h`<div class="stack">
          <div class="tiles">${['views', 'likes', 'comments', 'shares', 'saves'].map((k) => h`<div class="card tile"><b>${compact(a.totals[k])}</b><span class="muted">${k[0].toUpperCase() + k.slice(1)}</span></div>`)}</div>
          <div class="card"><h2>Views over time</h2>${lineChart(a.timeline)}</div>
          <div class="card table-wrap"><h2>By platform</h2><table class="table">
            <tr><th>Platform</th><th class="num">Posts</th><th class="num">Views</th><th style="width:30%"></th><th class="num">Likes</th><th class="num">Comments</th><th class="num">Shares</th></tr>
            ${a.byPlatform.map((p) => h`<tr><td>${plat(p.platform)}</td><td class="num">${num(p.posts)}</td><td class="num">${num(p.views)}</td>
              <td><div class="bar" style="width:${Math.round((p.views / max) * 100)}%;background:${platform(p.platform).color}"></div></td>
              <td class="num">${num(p.likes)}</td><td class="num">${num(p.comments)}</td><td class="num">${num(p.shares)}</td></tr>`)}
          </table></div>
          <div class="card table-wrap"><h2>By video</h2><table class="table">
            <tr><th>Video</th><th class="num">Views</th><th class="num">Likes</th><th class="num">Comments</th><th>Where it went</th></tr>
            ${a.byVideo.map((v) => h`<tr>
              <td><div class="row" style="flex-wrap:nowrap">${thumb(v.videoId, v.hasThumb)}<b>${v.title}</b></div></td>
              <td class="num">${num(v.views)}</td><td class="num">${num(v.likes)}</td><td class="num">${num(v.comments)}</td>
              <td><div class="row">${v.posts.map((p) => h`<button class="chip" data-act="postDetail" data-id="${p.id}" title="${p.account_label}">
                <span class="dot" style="background:${platform(p.platform).color}"></span>${platform(p.platform).name} ${p.views == null ? (p.likes == null ? '–' : `${compact(p.likes)} likes`) : compact(p.views)}</button>`)}</div></td></tr>`)}
          </table></div>
        </div>` : h`<div class="card empty">Analytics appear here once a post is published.</div>`}`;
    },
  },

  warmup: {
    title: 'Warm-up',
    live: true,
    load: async () => {
      const [accounts, warmups] = await Promise.all([api('GET', `/projects/${pid()}/accounts`), api('GET', `/projects/${pid()}/warmups`)]);
      return { accounts: accounts.accounts.filter((a) => platform(a.platform).feed), warmups: warmups.warmups };
    },
    render: ({ accounts, warmups }) => h`
      ${head('Warm-up', 'Spend a few minutes in the Reels, For You or Shorts feed as the account before it posts: watch clips for a natural length of time and like a few.')}
      <div class="stack">
        <div class="note warn">This is automated activity on your own account. It only watches and (if you allow it) likes; it never comments, follows or messages. Platforms' terms restrict automation, so keep sessions short and occasional.</div>
        ${accounts.length ? h`<form class="card fields" data-submit="startWarmup">
          <h2>Start a session</h2>
          <div class="fields two">
            <label>Account<select name="accountId">${accounts.map((a) => h`<option value="${a.id}" ${a.status === 'connected' ? '' : new Raw('disabled')}>${platform(a.platform).name} · ${a.label}${a.status === 'connected' ? '' : ' (not connected)'}</option>`)}</select></label>
            <label>Minutes<input type="number" name="minutes" min="0.5" max="20" step="0.5" value="3"></label>
          </div>
          <div class="fields two">
            <label>Chance to like a clip <span class="hint">percent, 0 for watch only</span><input type="number" name="likePercent" min="0" max="50" step="5" value="10"></label>
            <label>Most likes in one session<input type="number" name="maxLikes" min="0" max="10" value="3"></label>
          </div>
          <div><button class="primary">Start warm-up</button></div>
        </form>` : h`<div class="card empty">Add an Instagram, TikTok or YouTube account to use warm-ups.</div>`}
        ${warmups.length ? h`<div class="card table-wrap"><h2>Sessions</h2><table class="table">
          <tr><th>Account</th><th>Status</th><th class="num">Watched</th><th class="num">Liked</th><th>When</th><th></th></tr>
          ${warmups.map((w) => h`<tr><td>${plat(w.platform)} <span class="muted">${w.account_label}</span></td>
            <td><span class="chip ${{ running: 'live', done: 'ok', failed: 'bad' }[w.status] || ''}">${w.status === 'running' ? 'Watching' : w.status[0].toUpperCase() + w.status.slice(1)}</span>
              ${w.post_id ? h`<span class="muted small"> before a post</span>` : ''}${w.error ? h`<div class="muted small">${w.error}</div>` : ''}</td>
            <td class="num">${w.watched}</td><td class="num">${w.liked}</td><td class="muted">${ago(w.started_at || w.created_at)}</td>
            <td>${['running', 'queued'].includes(w.status) && !w.post_id ? h`<button data-act="cancelWarmup" data-id="${w.id}">Stop</button>` : ''}</td></tr>`)}
        </table></div>` : ''}
      </div>`,
  },

  settings: {
    title: 'Settings',
    live: false,
    needsProject: false,
    load: async () => {
      const [settings, models] = await Promise.all([api('GET', '/settings'), api('GET', '/settings/models')]);
      return { ...settings, models };
    },
    render: ({ user, usage, tokens, models, learnedSelectors }) => {
      const list = models.models.some((m) => m.id === user.ai.model) ? models.models : [{ id: user.ai.model, name: user.ai.model }, ...models.models];
      return h`
        ${head('Settings')}
        <div class="stack">
          <form class="card fields" data-submit="saveAi">
            <h2>AI assist</h2>
            <p class="muted">Uploads run on scripted steps and use no tokens. With AI assist on, a model is asked only when a platform changed its page and a step cannot be found (the fix is then remembered), when you press "Adapt with AI" on a video, or when a post's numbers cannot be read. It runs on your own Anthropic API key and the model you pick.</p>
            <label class="check"><input type="checkbox" name="enabled" ${user.ai.enabled ? new Raw('checked') : ''}> Turn on AI assist</label>
            <div class="fields two">
              <label>Anthropic API key ${user.ai.hasKey ? h`<span class="hint">saved: ${user.ai.keyHint}</span>` : h`<span class="hint">stored encrypted on this machine</span>`}
                <input type="password" name="apiKey" autocomplete="off" placeholder="${user.ai.hasKey ? 'Leave empty to keep the saved key' : 'sk-ant-...'}"></label>
              <label>Model ${models.live ? '' : h`<span class="hint">showing the built-in list</span>`}
                <select name="model">${list.map((m) => h`<option value="${m.id}" ${m.id === user.ai.model ? new Raw('selected') : ''}>${m.name}${m.input != null ? ` · $${m.input} in / $${m.output} out per 1M tokens` : ''}</option>`)}</select></label>
            </div>
            <div class="row"><button class="primary">Save</button>
              ${user.ai.hasKey ? h`<button type="button" class="danger" data-act="removeKey">Remove saved key</button>` : ''}
              <span class="muted small">${learnedSelectors} remembered page fix${learnedSelectors === 1 ? '' : 'es'}</span></div>
          </form>
          <div class="card table-wrap">
            <h2>Token usage</h2>
            ${usage.calls ? h`<table class="table">
              <tr><th>Used for</th><th>Model</th><th class="num">Calls</th><th class="num">Tokens in</th><th class="num">Tokens out</th><th class="num">Est. cost</th></tr>
              ${usage.rows.map((r) => h`<tr><td>${{ selector: 'Finding a page element', captions: 'Adapting captions', metrics: 'Reading analytics' }[r.purpose] || r.purpose}</td>
                <td>${r.model}</td><td class="num">${num(r.calls)}</td><td class="num">${num(r.input_tokens)}</td><td class="num">${num(r.output_tokens)}</td>
                <td class="num">${r.cost == null ? '–' : `$${r.cost.toFixed(4)}`}</td></tr>`)}
            </table>` : h`<p class="muted">No AI calls yet.</p>`}
          </div>
          <div class="card fields">
            <h2>API tokens</h2>
            <p class="muted">For the <code>reelpilot</code> command line tool, so a coding agent can queue uploads with one command instead of driving a browser itself.</p>
            ${tokens.length ? h`<table class="table">${tokens.map((t) => h`<tr><td><b>${t.name}</b> <code>${t.hint}</code></td>
              <td class="muted">${t.last_used_at ? `used ${ago(t.last_used_at)}` : 'never used'}</td>
              <td style="text-align:right"><button class="danger" data-act="removeToken" data-id="${t.id}">Revoke</button></td></tr>`)}</table>` : ''}
            <form class="row" data-submit="createToken"><input name="name" placeholder="Token name, e.g. Claude Code" style="width:260px" maxlength="60"><button>Create token</button></form>
          </div>
          <form class="card fields" data-submit="saveProfile">
            <h2>Your account</h2>
            <div class="fields two">
              <label>Name<input name="name" value="${user.name}" maxlength="80"></label>
              <label>Email<input value="${user.email}" disabled></label>
            </div>
            <div class="fields two">
              <label>Current password<input type="password" name="currentPassword" autocomplete="current-password"></label>
              <label>New password <span class="hint">leave empty to keep it</span><input type="password" name="newPassword" autocomplete="new-password"></label>
            </div>
            <div class="row"><button class="primary">Save</button><button type="button" data-act="logout">Sign out</button></div>
          </form>
        </div>`;
    },
  },
};

function head(title, sub, action) {
  return h`<div class="head"><div class="grow"><h1>${title}</h1>${sub ? h`<p class="muted">${sub}</p>` : ''}</div>${action || ''}</div>`;
}

function postTable(posts, actions) {
  return h`<table class="table">
    <tr><th>Video</th><th>Where</th><th>Status</th><th class="num">Views</th><th>When</th>${actions ? h`<th></th>` : ''}</tr>
    ${posts.map((p) => h`<tr>
      <td><div class="row" style="flex-wrap:nowrap">${thumb(p.video_id, p.has_thumb)}
        <button class="link truncate" style="max-width:220px;display:block;text-align:left" data-act="postDetail" data-id="${p.id}"><b>${p.video_title || p.original_name}</b></button></div></td>
      <td>${plat(p.platform)}<div class="muted small">${p.account_label}</div></td>
      <td>${statusChip(p)}${p.dry_run && ACTIVE.includes(p.status) ? h` <span class="chip">dry run</span>` : ''}
        ${p.progress ? h`<div class="muted small">${p.progress}</div>` : ''}
        ${p.error && !ACTIVE.includes(p.status) ? h`<div class="muted small truncate" style="max-width:280px" title="${p.error}">${p.error}</div>` : ''}</td>
      <td class="num">${p.status === 'published' ? compact(p.views) : ''}</td>
      <td class="muted nowrap">${p.post_url ? h`<a href="${p.post_url}" target="_blank" rel="noopener">View post</a><br>` : ''}${ago(p.finished_at || p.started_at || p.created_at)}</td>
      ${actions ? h`<td><div class="row" style="justify-content:flex-end;flex-wrap:nowrap">${postActions(p)}</div></td>` : ''}
    </tr>`)}
  </table>`;
}

function postActions(p) {
  if (ACTIVE.includes(p.status)) return h`<button data-act="cancelPost" data-id="${p.id}">Cancel</button>`;
  if (p.status === 'dry_run_ok') return h`<button class="primary" data-act="retryPost" data-id="${p.id}" data-real="1">Post for real</button>`;
  if (p.status === 'unconfirmed') return h`<button data-act="postDetail" data-id="${p.id}">Resolve</button>`;
  if (['failed', 'canceled', 'needs_login'].includes(p.status)) return h`<button data-act="retryPost" data-id="${p.id}">Retry</button>`;
  return h`<button data-act="postDetail" data-id="${p.id}">Details</button>`;
}

function lineChart(points) {
  if (points.length < 2) return h`<p class="muted">The chart fills in after analytics have been read at two different times (hourly at first, then daily).</p>`;
  const W = 800, H = 180, L = 46, B = 24, T = 10;
  const max = Math.max(1, ...points.map((p) => p.views));
  const x = (i) => L + (i / (points.length - 1)) * (W - L - 8);
  const y = (v) => T + (1 - v / max) * (H - T - B);
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.views).toFixed(1)}`).join(' ');
  const label = (at) => (at.length > 10
    ? new Date(`${at}:00:00Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric' })
    : new Date(`${at}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' }));
  return h`<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Total views over time">
    ${[0, 0.5, 1].map((f) => h`<line x1="${L}" x2="${W - 8}" y1="${y(max * f)}" y2="${y(max * f)}" stroke="var(--line)"/><text x="${L - 8}" y="${y(max * f) + 4}" text-anchor="end">${compact(Math.round(max * f))}</text>`)}
    <path d="${path}" fill="none" stroke="var(--accent)" stroke-width="2"/>
    ${points.map((p, i) => h`<circle cx="${x(i)}" cy="${y(p.views)}" r="3" fill="var(--accent)"><title>${label(p.at)}: ${num(p.views)} views</title></circle>`)}
    <text x="${L}" y="${H - 6}">${label(points[0].at)}</text><text x="${W - 8}" y="${H - 6}" text-anchor="end">${label(points.at(-1).at)}</text>
  </svg>`;
}

// --- shell ------------------------------------------------------------------------

function renderAuth() {
  const login = state.authTab === 'login';
  app.innerHTML = h`<div class="auth"><div class="card stack">
    <div class="brand"><i>▶</i>ReelPilot</div>
    <p class="muted" style="margin:0">Upload a video once. Post it everywhere. Runs on this machine.</p>
    <div class="tabs"><button class="${login ? 'on' : ''}" data-act="authTab" data-tab="login">Sign in</button><button class="${login ? '' : 'on'}" data-act="authTab" data-tab="register">Create account</button></div>
    <form class="fields" data-submit="${login ? 'login' : 'register'}">
      ${login ? '' : h`<label>Name<input name="name" autocomplete="name" maxlength="80"></label>`}
      <label>Email<input type="email" name="email" autocomplete="email" required></label>
      <label>Password${login ? '' : h` <span class="hint">at least 8 characters</span>`}<input type="password" name="password" autocomplete="${login ? 'current-password' : 'new-password'}" required minlength="${login ? 1 : 8}"></label>
      <button class="primary big" style="justify-content:center">${login ? 'Sign in' : 'Create account'}</button>
    </form>
    <p class="muted small" style="margin:0">Accounts live only in this machine's ReelPilot database.</p>
  </div></div>`.s;
}

function renderShell(body) {
  const nav = [['overview', 'Overview'], ['upload', 'Upload'], ['queue', 'Queue'], ['library', 'Library'], ['accounts', 'Accounts'], ['analytics', 'Analytics'], ['warmup', 'Warm-up']];
  app.innerHTML = h`<div class="shell">
    <aside class="side">
      <div class="brand"><i>▶</i>ReelPilot</div>
      <div class="fields">
        <select data-change="switchProject" aria-label="Project">
          ${state.projects.map((p) => h`<option value="${p.id}" ${p.id === state.projectId ? new Raw('selected') : ''}>${p.name}</option>`)}
          <option value="new">+ New project…</option>
        </select>
      </div>
      <nav class="nav">${nav.map(([key, label]) => h`<a href="#/${key}" class="${state.route === key ? 'on' : ''}">${label}${key === 'queue' && state.activeCount ? h`<span class="count">${state.activeCount}</span>` : ''}</a>`)}</nav>
      <div class="side-foot">
        <span class="muted small truncate">${state.user.name}</span>
        <div class="nav"><a href="#/settings" class="${state.route === 'settings' ? 'on' : ''}">Settings</a></div>
        <button data-act="logout">Sign out</button>
      </div>
    </aside>
    <main class="main" id="main">${body}</main>
  </div>`.s;
}

const newProjectCard = () => h`<div class="card stack" style="max-width:460px">
  <h2>Create a project</h2>
  <p class="muted">A project groups one brand's accounts and videos, for example "SeedHub" or "Moonshine Valley".</p>
  <form class="fields" data-submit="createProject"><label>Project name<input name="name" required maxlength="60" autofocus></label><div><button class="primary">Create project</button></div></form>
</div>`;

let renderSeq = 0;
async function render() {
  if (!state.user) return renderAuth();
  const seq = ++renderSeq;
  const view = views[state.route] || views.overview;
  if (view.needsProject !== false && !currentProject()) {
    renderShell(h`${head('Welcome to ReelPilot')}${newProjectCard()}`);
    return;
  }
  if (!$('#main')) renderShell(h`<p class="muted">Loading…</p>`);
  try {
    const data = await view.load();
    if (seq !== renderSeq) return;
    state.data = data;
    const scroll = window.scrollY;
    renderShell(view.render(data));
    window.scrollTo(0, scroll);
    document.title = `${view.title} · ReelPilot`;
  } catch (err) {
    if (seq === renderSeq && state.user) renderShell(h`${head(view.title)}<div class="card empty">${err.message}</div>`);
  }
}

async function loadProjects() {
  state.projects = (await api('GET', '/projects')).projects;
  if (!currentProject()) state.projectId = state.projects[0]?.id || null;
  if (state.projectId) localStorage.setItem('rp.project', state.projectId);
}

async function refreshActiveCount() {
  if (!currentProject()) return;
  const { posts } = await api('GET', `/projects/${pid()}/posts`).catch(() => ({ posts: [] }));
  state.activeCount = posts.filter((p) => ACTIVE.includes(p.status)).length;
}

function readRoute() {
  const key = location.hash.replace(/^#\//, '');
  state.route = views[key] ? key : 'overview';
}

let events = null;
let liveTimer = null;
function connectEvents() {
  events?.close();
  events = new EventSource('/api/events');
  events.addEventListener('changed', () => {
    clearTimeout(liveTimer);
    liveTimer = setTimeout(async () => {
      await refreshActiveCount();
      if ((views[state.route] || {}).live && !dialog.open) render();
      else if (dialog.open && dialog.dataset.postId) actions.postDetail({ id: dialog.dataset.postId });
    }, 350);
  });
}

async function start() {
  readRoute();
  const { user } = await api('GET', '/auth/me');
  state.user = user;
  if (user) await enter();
  else render();
}

async function enter() {
  state.platforms = (await api('GET', '/platforms')).platforms;
  await loadProjects();
  await refreshActiveCount();
  connectEvents();
  render();
}

// --- dialogs ------------------------------------------------------------------------

function openDialog(content, postId = '') {
  dialog.innerHTML = h`<div class="inner">${content}</div>`.s;
  dialog.dataset.postId = postId;
  if (!dialog.open) dialog.showModal();
}
dialog.addEventListener('close', () => {
  dialog.dataset.postId = '';
  if ((views[state.route] || {}).live) render();
});
dialog.addEventListener('click', (e) => e.target === dialog && dialog.close());

function videoDialog(video, texts) {
  const overrides = video.overrides || {};
  openDialog(h`
    <div class="row"><h2 class="grow" style="margin:0">Edit text</h2><button data-act="closeDialog">Close</button></div>
    <form class="fields" data-submit="saveVideo" data-id="${video.id}">
      <label>Title <span class="hint">the hook; YouTube uses it as the video title</span><input name="title" value="${video.title}" maxlength="300"></label>
      <label>Description<textarea name="description" rows="4">${video.description}</textarea></label>
      <label>Hashtags<input name="hashtags" value="${video.hashtags}" placeholder="#startup #founders"></label>
      <div class="row"><h3 class="grow" style="margin:0">What each platform gets</h3>
        ${state.user.ai.enabled ? h`<button type="button" data-act="aiCaptions" data-id="${video.id}">Adapt with AI</button>` : h`<span class="muted small">Turn on AI assist in Settings to adapt these automatically</span>`}</div>
      <p class="muted small" style="margin:0">Leave a box empty to use the automatic text shown in grey. Save to refresh the automatic text after editing above.</p>
      ${state.platforms.filter((p) => p.id !== 'sandbox' || overrides.sandbox).map((p) => {
        const o = overrides[p.id] || {};
        const auto = texts[p.id] || {};
        return h`<div class="fields">
          <div class="row">${plat(p.id)}<span class="muted small right">${p.usesTitle ? `title ≤ ${p.limits.title}, ` : ''}text ≤ ${num(p.limits.caption)} characters</span></div>
          ${p.usesTitle ? h`<input name="o.${p.id}.title" value="${o.title || ''}" placeholder="${o.title ? '' : auto.title}" maxlength="${p.limits.title}" aria-label="${p.name} title">` : ''}
          <textarea name="o.${p.id}.caption" rows="3" placeholder="${o.caption ? '' : auto.caption}" aria-label="${p.name} text">${o.caption || ''}</textarea>
        </div>`;
      })}
      <div class="row"><button class="primary">Save</button></div>
    </form>`);
}

function postDialog({ post, logs, metrics }) {
  const latest = metrics.at(-1);
  openDialog(h`
    <div class="row"><div class="grow"><h2 style="margin:0">${post.video_title || post.original_name}</h2>
      <span class="muted">${plat(post.platform)} · ${post.account_label} · ${post.batch_name}</span></div>
      ${statusChip(post)}<button data-act="closeDialog">Close</button></div>
    ${post.error ? h`<div class="note warn">${post.error}</div>` : ''}
    ${post.status === 'unconfirmed' ? h`<div class="card fields">
      <b>Did this post go out?</b>
      <span class="muted">Open the account and look. Retrying without checking could post the video twice.</span>
      <form class="row" data-submit="resolvePost" data-id="${post.id}"><input class="grow" style="width:auto" name="postUrl" placeholder="Link to the post (optional)">
        <button class="primary">Yes, mark as published</button></form>
      <div><button data-act="markFailed" data-id="${post.id}">No, it did not post</button></div></div>` : ''}
    ${post.status === 'published' ? h`<div class="card fields">
      ${post.post_url ? h`<div class="row"><a class="grow truncate" href="${post.post_url}" target="_blank" rel="noopener">${post.post_url}</a>
          <button data-act="refreshPost" data-id="${post.id}">Refresh numbers</button></div>`
        : h`<form class="row" data-submit="resolvePost" data-id="${post.id}"><input class="grow" style="width:auto" name="postUrl" placeholder="Paste the post's link to track its analytics" required><button>Save link</button></form>`}
      ${latest ? h`<div class="row">${['views', 'likes', 'comments', 'shares', 'saves'].filter((k) => latest[k] != null).map((k) => h`<span><b>${num(latest[k])}</b> <span class="muted">${k}</span></span>`)}
        <span class="muted small right">read ${ago(latest.captured_at)}${latest.source === 'ai' ? ' by AI' : ''} · ${metrics.length} reading${metrics.length === 1 ? '' : 's'}</span></div>` : h`<span class="muted">No numbers read yet.</span>`}
    </div>` : ''}
    <div><h3>Text used</h3>${post.title ? h`<div class="pre" style="margin-bottom:6px"><b>${post.title}</b></div>` : ''}<div class="pre">${post.caption || '(none)'}</div></div>
    <div><h3>Steps${post.ai_calls ? ` · ${post.ai_calls} AI assist call${post.ai_calls === 1 ? '' : 's'}` : ''}</h3>
      <div class="log">${logs.length ? logs.map((l) => h`<div class="${l.level}">${parseTime(l.at).toLocaleTimeString()}  ${l.message}</div>`) : 'Not started yet.'}</div></div>
    ${post.has_shot ? h`<div><h3>Where it stopped</h3><img class="shot" src="/api/posts/${post.id}/shot?t=${Date.now()}" alt="Screenshot of the browser when the upload stopped"></div>` : ''}
    <div class="row">${postActions(post).s.includes('postDetail') ? '' : postActions(post)}
      ${ACTIVE.includes(post.status) ? '' : h`<button class="danger right" data-act="removePost" data-id="${post.id}">Remove from list</button>`}</div>`, String(post.id));
}

// --- actions ------------------------------------------------------------------------

const formData = (form) => Object.fromEntries(new FormData(form));

const actions = {
  authTab: ({ tab }) => { state.authTab = tab; renderAuth(); },
  closeDialog: () => dialog.close(),
  async logout() {
    await api('POST', '/auth/logout');
    events?.close();
    state.user = null;
    render();
  },
  queueFilter: ({ key }) => { state.queueFilter = key; render(); },
  tickAll({ name }, el) {
    const boxes = [...el.closest('form').querySelectorAll(`input[name="${name}"]:not(:disabled)`)];
    const on = boxes.some((b) => !b.checked);
    boxes.forEach((b) => { b.checked = on; });
    changes.composeSummary(null, el.closest('form'));
  },

  // accounts
  async connect({ id }) {
    await api('POST', `/accounts/${id}/connect`);
    toast('A Chrome window is opening. Sign in there; it closes by itself when you are in.');
    render();
  },
  async cancelConnect({ id }) { await api('POST', `/accounts/${id}/connect/cancel`); render(); },
  async checkAccount({ id }, el) {
    el.disabled = true;
    const { connected } = await api('POST', `/accounts/${id}/check`);
    toast(connected ? 'Still signed in.' : 'This account is signed out. Press Connect.', !connected);
    render();
  },
  editAccount({ id }) {
    const a = state.data.find((x) => x.id === Number(id));
    openDialog(h`<h2 style="margin:0">Edit ${platform(a.platform).name} account</h2>
      <form class="fields" data-submit="saveAccount" data-id="${a.id}">
        <label>Name<input name="label" value="${a.label}" maxlength="80" required></label>
        <label>Handle <span class="hint">used to find your newest post after uploading</span><input name="handle" value="${a.handle || ''}" maxlength="80"></label>
        <label>Start page <span class="hint">optional https:// address to compose from</span><input name="startUrl" value="${a.start_url || ''}" maxlength="500"></label>
        <div class="row"><button class="primary">Save</button><button type="button" data-act="closeDialog">Cancel</button></div>
      </form>`);
  },
  async removeAccount({ id, label }) {
    if (!confirm(`Remove "${label}"? Its saved sign-in and its posts' history in ReelPilot are deleted. Nothing is deleted on the platform.`)) return;
    await api('DELETE', `/accounts/${id}`);
    render();
  },

  // library
  async editVideo({ id }) {
    const video = state.data.find((v) => v.id === Number(id)) || (await api('GET', `/projects/${pid()}/videos`)).videos.find((v) => v.id === Number(id));
    const { texts } = await api('GET', `/videos/${id}/texts`);
    videoDialog(video, texts);
  },
  async removeVideo({ id }) {
    if (!confirm('Remove this video from the library? Files you imported from a folder stay where they are.')) return;
    await api('DELETE', `/videos/${id}`);
    render();
  },
  async aiCaptions({ id }, el) {
    el.disabled = true;
    el.textContent = 'Writing…';
    try {
      await submits.saveVideo(formData(el.closest('form')), el.closest('form'), true);
      const { video } = await api('POST', `/videos/${id}/ai-captions`, {});
      const { texts } = await api('GET', `/videos/${id}/texts`);
      videoDialog(video, texts);
      toast('Adapted for each platform. Review, edit, then save.');
    } finally {
      el.disabled = false;
      el.textContent = 'Adapt with AI';
    }
  },

  // posts
  async postDetail({ id }) { postDialog(await api('GET', `/posts/${id}`)); },
  async cancelPost({ id }) { await api('POST', `/posts/${id}/cancel`); render(); },
  async retryPost({ id, real }) {
    if (real && !confirm('Run this upload again and publish it for real?')) return;
    await api('POST', `/posts/${id}/retry`, real ? { dryRun: false } : {});
    if (dialog.open) dialog.close();
    render();
  },
  async markFailed({ id }) {
    await api('PATCH', `/posts/${id}`, { status: 'failed' });
    actions.postDetail({ id });
  },
  async removePost({ id }) {
    if (!confirm('Remove this post from ReelPilot? Its analytics history goes too. Nothing is deleted on the platform.')) return;
    await api('DELETE', `/posts/${id}`);
    dialog.close();
  },
  async refreshPost({ id }, el) {
    el.disabled = true;
    el.textContent = 'Reading…';
    await api('POST', `/posts/${id}/metrics`).finally(() => actions.postDetail({ id }));
  },
  async refreshMetrics(_, el) {
    el.disabled = true;
    const { started } = await api('POST', `/projects/${pid()}/metrics`);
    toast(started ? `Reading ${started} post${started === 1 ? '' : 's'}. Numbers update as they come in.` : 'No published posts with a link yet.');
  },

  // warm-up and settings
  async cancelWarmup({ id }) { await api('POST', `/warmups/${id}/cancel`); },
  async removeKey() {
    if (!confirm('Remove the saved API key?')) return;
    state.user = (await api('PUT', '/settings/ai', { apiKey: null, enabled: false })).user;
    render();
  },
  async removeToken({ id }) { await api('DELETE', `/settings/tokens/${id}`); render(); },
};

const submits = {
  async login(data) { state.user = (await api('POST', '/auth/login', data)).user; await enter(); },
  async register(data) { state.user = (await api('POST', '/auth/register', data)).user; await enter(); },
  async createProject(data) {
    const { project } = await api('POST', '/projects', data);
    state.projectId = project.id;
    await loadProjects();
    location.hash = '#/accounts';
    render();
  },
  async addAccount(data) { await api('POST', `/projects/${pid()}/accounts`, data); render(); },
  async saveAccount(data, form) { await api('PATCH', `/accounts/${form.dataset.id}`, data); dialog.close(); render(); },
  async importFolder(data, form) {
    const button = $('button', form);
    button.disabled = true;
    button.textContent = 'Importing…';
    try {
      const { videos, skipped } = await api('POST', `/projects/${pid()}/videos/import`, data);
      toast(`Imported ${videos.length} video${videos.length === 1 ? '' : 's'}${skipped ? `, ${skipped} already in the library` : ''}.`);
    } finally {
      render();
    }
  },
  async saveVideo(data, form, quiet = false) {
    const overrides = {};
    for (const [key, value] of Object.entries(data)) {
      const m = /^o\.(\w+)\.(title|caption)$/.exec(key);
      if (m && value.trim()) (overrides[m[1]] ||= {})[m[2]] = value.trim();
    }
    await api('PATCH', `/videos/${form.dataset.id}`, { title: data.title, description: data.description, hashtags: data.hashtags, overrides });
    if (quiet) return;
    dialog.close();
    toast('Saved.');
    render();
  },
  async startBatch(data, form) {
    const ids = (name) => [...form.querySelectorAll(`input[name="${name}"]:checked`)].map((b) => Number(b.value));
    const body = {
      videoIds: ids('videoIds'),
      accountIds: ids('accountIds'),
      dryRun: !!data.dryRun,
      warmupMinutes: Number(data.warmupMinutes) || 0,
      scheduledAt: data.scheduledAt ? new Date(data.scheduledAt).toISOString() : null,
    };
    const { postIds } = await api('POST', `/projects/${pid()}/batches`, body);
    toast(`${postIds.length} post${postIds.length === 1 ? '' : 's'} added to the queue.`);
    await refreshActiveCount();
    location.hash = '#/queue';
  },
  async resolvePost(data, form) {
    await api('PATCH', `/posts/${form.dataset.id}`, { status: 'published', postUrl: data.postUrl });
    actions.postDetail({ id: form.dataset.id });
  },
  async startWarmup(data) {
    await api('POST', `/accounts/${data.accountId}/warmups`, { minutes: Number(data.minutes), likeChance: Number(data.likePercent) / 100, maxLikes: Number(data.maxLikes) });
    toast('Warm-up started. A Chrome window opens for it.');
    render();
  },
  async saveAi(data) {
    const body = { enabled: !!data.enabled, model: data.model };
    if (data.apiKey) body.apiKey = data.apiKey;
    state.user = (await api('PUT', '/settings/ai', body)).user;
    toast('AI settings saved.');
    render();
  },
  async saveProfile(data) {
    state.user = (await api('PUT', '/settings/profile', data)).user;
    toast('Saved.');
    render();
  },
  async createToken(data) {
    const { token } = await api('POST', '/settings/tokens', data);
    await render();
    openDialog(h`<h2 style="margin:0">Your new API token</h2>
      <p class="muted">Copy it now. It is shown only this once.</p>
      <div class="pre"><code>${token}</code></div>
      <p class="muted">Then run: <code>npx reelpilot login ${token}</code></p>
      <div><button class="primary" data-act="closeDialog">Done</button></div>`);
  },
};

const changes = {
  async switchProject(el) {
    if (el.value === 'new') {
      state.projectId = null;
      renderShell(h`${head('New project')}${newProjectCard()}`);
      return;
    }
    state.projectId = Number(el.value);
    localStorage.setItem('rp.project', state.projectId);
    await refreshActiveCount();
    render();
  },
  async uploadVideos(el) {
    if (!el.files.length) return;
    const body = new FormData();
    for (const f of el.files) body.append('files', f);
    toast(`Adding ${el.files.length} video${el.files.length === 1 ? '' : 's'}…`);
    const { videos } = await api('POST', `/projects/${pid()}/videos`, body);
    toast(`Added ${videos.length} video${videos.length === 1 ? '' : 's'}. Open "Edit text" to write captions.`);
    render();
  },
  composeSummary(_, form) {
    const count = (name) => form.querySelectorAll(`input[name="${name}"]:checked`).length;
    const v = count('videoIds');
    const a = count('accountIds');
    const dry = form.querySelector('[name=dryRun]').checked;
    const when = form.querySelector('[name=scheduledAt]').value;
    $('#compose-summary').textContent = v && a
      ? `${v} video${v === 1 ? '' : 's'} × ${a} account${a === 1 ? '' : 's'} = ${v * a} post${v * a === 1 ? '' : 's'}`
      : 'Pick at least one video and one account.';
    const go = $('#compose-go');
    go.disabled = !(v && a);
    go.textContent = dry ? 'Start dry run' : when ? 'Schedule upload' : 'Start upload';
  },
};

const guarded = (fn) => (...args) => Promise.resolve().then(() => fn(...args)).catch((err) => toast(err.message, true));

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  e.preventDefault();
  guarded(actions[el.dataset.act])(el.dataset, el);
});

document.addEventListener('submit', (e) => {
  const form = e.target.closest('[data-submit]');
  if (!form) return;
  e.preventDefault();
  guarded(submits[form.dataset.submit])(formData(form), form);
});

document.addEventListener('change', (e) => {
  const el = e.target.closest('[data-change]');
  if (!el) return;
  guarded(changes[el.dataset.change])(e.target, el);
});

window.addEventListener('hashchange', () => { readRoute(); render(); });

start().catch((err) => { app.textContent = `ReelPilot could not start: ${err.message}`; });
