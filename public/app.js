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
  route: 'home',
  data: null,
  chatId: null,
  chatLive: '',
  authTab: 'login',
  queueFilter: 'all',
  campOpen: new Map(),   // campaign id -> whether its card is open
  newVideoId: null,      // video picked on the Videos page for a new campaign
  fromDraft: null,       // the draft opened in the campaign form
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
  return parseTime(t).toLocaleDateString([], { month: 'short', day: 'numeric', ...(s > 300 * 86400 ? { year: 'numeric' } : {}) });
}

const STATUS = {
  queued: ['Queued', ''],
  uploading: ['Posting', 'live'],
  published: ['Published', 'ok'],
  dry_run_ok: ['Dry run OK', 'ok'],
  unconfirmed: ['Check needed', 'warn'],
  needs_login: ['Signed out', 'warn'],
  failed: ['Failed', 'bad'],
  canceled: ['Canceled', ''],
};
const ACTIVE = ['queued', 'uploading'];
const KIND = { video: 'Video', image: 'Picture', text: 'Text only' };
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

// What a post or campaign looks like in a list: the video's frame, or "Aa" for text.
const postThumb = (videoId, has, textOnly) => (textOnly || !videoId ? h`<div class="thumb txt">${textOnly ? 'Aa' : ''}</div>` : thumb(videoId, has));

// --- views ------------------------------------------------------------------------

const pid = () => state.projectId;

const views = {
  home: {
    title: 'Home',
    live: false,
    after: () => {
      const log = $('#chat-log');
      // A conversation opens at its latest message; the empty welcome stays at its top.
      if (log && !log.querySelector('.chat-empty')) log.scrollTop = log.scrollHeight;
      chatControls(state.data?.chat?.chat);
    },
    load: async () => {
      const [side, chats, settings] = await Promise.all([loadHomeSide(), api('GET', `/projects/${pid()}/chats`), api('GET', '/settings')]);
      let chatId = Number(localStorage.getItem(`rp.chat.${pid()}`)) || null;
      if (!chats.chats.some((c) => c.id === chatId)) chatId = chats.chats[0]?.id || null;
      state.chatId = chatId;
      state.chatLive = '';
      const chat = chatId ? await api('GET', `/chats/${chatId}`) : null;
      return { ...side, chats: chats.chats, chat, keys: settings.keys, models: settings.knownModels, user: settings.user };
    },
    render: (d) => {
      const project = currentProject();
      const connected = d.accounts.filter((a) => a.status === 'connected');
      const activeKey = d.keys.find((k) => k.active) || d.keys[0];
      const keyId = d.chat?.chat.keyId || Number(localStorage.getItem('rp.chat.key')) || activeKey?.id || '';
      const chosenKey = d.keys.find((k) => k.id === keyId) || activeKey;
      const model = (d.chat?.chat.keyId && d.chat.chat.model) || localStorage.getItem('rp.chat.model') || chosenKey?.model || d.user.ai.model;
      const models = d.models.some((m) => m.id === model) ? d.models : [{ id: model, name: model }, ...d.models];
      return h`<div class="home">
        <section class="card chat">
          <div class="chat-head">
            <div class="grow">
              <h1>${project.name} assistant</h1>
              <p class="muted small">Makes videos for ${project.name} and posts them to ${connected.length
                ? h`its ${connected.length} connected account${connected.length === 1 ? '' : 's'}: ${[...new Set(connected.map((a) => platform(a.platform).name))].join(', ')}`
                : h`this project's accounts. <a href="#/accounts">Connect one</a> to post.`}</p>
            </div>
            ${d.chats.length > 1 ? h`<select class="mini" data-change="openChat" aria-label="Earlier chats">
              ${d.chats.map((c) => h`<option value="${c.id}" ${c.id === state.chatId ? new Raw('selected') : ''}>${c.title || 'New chat'}</option>`)}</select>` : ''}
            ${d.chat ? h`<button data-act="newChat">New chat</button>` : ''}
          </div>
          <div class="chat-log" id="chat-log">${chatLog(d.chat)}</div>
          ${d.keys.length ? '' : h`<div class="note">The assistant runs on your own Anthropic API key. <a href="#/settings">Add a key in Settings</a> to start.</div>`}
          <form class="chat-form" data-submit="sendChat">
            <textarea name="text" rows="2" placeholder="Describe a video to make for ${project.name}, or ask to post one" aria-label="Message" required></textarea>
            <div class="row">
              ${d.keys.length ? h`<select class="mini" name="keyId" data-change="chatKey" aria-label="API key">
                ${d.keys.map((k) => h`<option value="${k.id}" data-model="${k.model}" ${k.id === chosenKey?.id ? new Raw('selected') : ''}>${k.label}</option>`)}</select>` : ''}
              <select class="mini" name="model" data-change="chatModel" aria-label="Model">
                ${models.map((m) => h`<option value="${m.id}" ${m.id === model ? new Raw('selected') : ''}>${m.name}</option>`)}</select>
              <span class="grow"></span>
              <span class="muted small" id="chat-status"></span>
              <button type="button" id="chat-stop" data-act="stopChat" hidden>Stop</button>
              <button class="primary" id="chat-send">Send</button>
            </div>
          </form>
        </section>
        <aside class="stack" id="home-side">${homeSide(d)}</aside>
      </div>`;
    },
  },

  accounts: {
    title: 'Accounts',
    live: true,
    needsProject: false,
    load: async () => {
      await loadProjects();
      const lists = await Promise.all(state.projects.map((p) => api('GET', `/projects/${p.id}/accounts`)));
      return state.projects.map((p, i) => ({ ...p, accountList: lists[i].accounts }));
    },
    render: (projects) => h`
      ${head('Projects and accounts', 'Every project has its own social accounts. They all stay signed in at the same time, each in its own browser profile, so one project never posts to another\'s accounts. You sign in once in the window that opens; ReelPilot never sees or stores your passwords.')}
      <div class="stack">
        ${projects.map((p) => h`<section class="card stack">
          <div class="row">
            <h2 class="grow" style="margin:0">${p.name}
              <span class="muted small" style="font-weight:400">${p.accountList.filter((a) => a.status === 'connected').length} of ${p.accountList.length} connected</span></h2>
            ${p.id === state.projectId ? h`<span class="chip ok">Current project</span>` : h`<button data-act="openProject" data-id="${p.id}">Switch to it</button>`}
            <button data-act="renameProject" data-id="${p.id}">Settings</button>
            <button class="danger" data-act="deleteProject" data-id="${p.id}" data-name="${p.name}">Delete</button>
          </div>
          <p class="muted small" style="margin:0">Videos made for ${p.name} are saved in <code>${p.videoFolder}</code></p>
          ${p.accountList.length ? h`<div class="table-wrap" style="padding:0"><table class="table">
          <tr><th>Account</th><th>Status</th><th></th></tr>
          ${p.accountList.map((a) => h`<tr>
            <td>${plat(a.platform)}<div class="muted small">${a.label}${a.handle ? ` · ${a.handle}` : ''}</div>
              ${a.start_url ? h`<div class="muted small truncate" style="max-width:320px">Starts at ${a.start_url}</div>` : ''}</td>
            <td>${a.connecting ? h`<span class="chip live">Waiting for you to sign in</span>`
              : a.status === 'connected' ? h`<span class="chip ok">Connected</span>`
              : a.status === 'needs_login' ? h`<span class="chip warn">Signed out</span>` : h`<span class="chip">Not connected</span>`}
              ${a.last_checked_at && !a.connecting ? h`<div class="muted small nowrap">checked ${ago(a.last_checked_at)}</div>` : ''}
              ${a.importing ? h`<div class="small"><span class="chip live">Reading existing posts</span> <span class="muted">${a.importing}</span></div>`
                : a.earlierPosts ? h`<div class="muted small">${a.earlierPosts} earlier post${a.earlierPosts === 1 ? '' : 's'} in <a href="#/analytics">analytics</a></div>`
                : a.import_existing && !a.imported_at && a.status !== 'connected' ? h`<div class="muted small">existing posts are read in after you connect</div>` : ''}
              ${a.importNote && !a.importing ? h`<div class="muted small">${a.importNote}</div>` : ''}</td>
            <td><div class="row acts">
              ${a.connecting ? h`<button data-act="cancelConnect" data-id="${a.id}">Close window</button>`
                : h`${a.status === 'connected' ? '' : h`<button class="primary" data-act="connect" data-id="${a.id}">Connect</button>`}
                    <button data-act="checkAccount" data-id="${a.id}">Check</button>`}
              ${a.canImport && a.status === 'connected' && !a.connecting && !a.importing ? h`<button data-act="importExisting" data-id="${a.id}" title="Read the posts already on this account into analytics. Nothing is changed on ${platform(a.platform).name}.">${a.imported_at ? 'Check for newer posts' : 'Import existing posts'}</button>` : ''}
              <button data-act="editAccount" data-id="${a.id}">Edit</button>
              <button class="danger" data-act="removeAccount" data-id="${a.id}" data-label="${a.label}">Remove</button>
            </div></td></tr>`)}
          </table></div>` : h`<p class="muted" style="margin:0">No accounts in this project yet. Add the first one below, then press Connect to sign in.</p>`}
          <form class="row" data-submit="addAccount" data-project="${p.id}" data-name="${p.name}">
            <select name="platform" style="width:150px" aria-label="Platform">${state.platforms.map((x) => h`<option value="${x.id}">${x.name}</option>`)}</select>
            <input class="grow" style="width:auto" name="label" placeholder="Name (optional), e.g. ${p.name} main" maxlength="80" aria-label="Account name">
            <label class="check" title="After you connect the account, its latest posts (up to 30) are read into analytics with their numbers, so suggestions and AI-written campaigns start from the full picture. Nothing is changed on the platform."><input type="checkbox" name="importExisting"> Include existing posts in analytics</label>
            <button>Add account to ${p.name}</button>
          </form>
        </section>`)}
        ${newProjectCard()}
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
            <span class="muted">or import a folder or one video file on this machine without copying it:</span>
          </div>
          <form class="row" data-submit="importFolder">
            <input class="grow" style="width:auto" name="dir" placeholder="~/Videos/shorts or ~/Videos/clip.mp4" required>
            <button>Import</button>
          </form>
          <p class="muted small" style="margin:0">Importing also reads captions from a Markdown sheet in that folder (<code>**Title:**</code>, <code>**Description:**</code>, <code>**Hashtags:**</code> under a heading naming each file), or from <code>clip.json</code> / <code>clip.txt</code> next to <code>clip.mp4</code>.</p>
        </div>
        ${videos.length ? h`<div class="grid">${videos.map((v) => h`<div class="card vcard">
            ${thumb(v.id, v.has_thumb, 'pic')}
            <div class="body">
              <b class="truncate" title="${v.title}">${v.title || v.original_name}</b>
              <span class="muted small">${[duration(v.duration), v.width ? `${v.width}×${v.height}` : '', fileSize(v.size)].filter(Boolean).join(' · ')}</span>
              <span class="muted small">${v.published ? `Published ${v.published}×` : 'Not posted yet'}${Object.keys(v.overrides).length ? ' · custom text' : ''}</span>
              <div class="row"><button class="primary" data-act="campaignFor" data-id="${v.id}">Start campaign</button><button data-act="editVideo" data-id="${v.id}">Edit text</button><button class="danger" data-act="removeVideo" data-id="${v.id}">Remove</button></div>
            </div></div>`)}</div>`
          : h`<div class="card empty">No videos yet.</div>`}
      </div>`,
  },

  new: {
    title: 'New campaign',
    live: false,
    after: () => {
      const form = $('form[data-submit=startCampaign]');
      if (!form) return;
      changes.campaignForm(null, form);
      // Opened from a draft: its text, format and accounts are filled in, ready to change.
      const d = state.fromDraft;
      if (!d || form.dataset.draft === String(d.id)) return;
      form.dataset.draft = String(d.id);
      const mode = d.kind === 'text' || !d.videoId ? 'text' : 'video';
      const radio = form.querySelector(`[name=content][value=${mode}]`);
      if (radio && !radio.disabled) radio.checked = true;
      changes.campaignForm(form.querySelector('[name=content]:checked'), form);
      for (const key of ['name', 'title', 'description', 'hashtags']) form.querySelector(`[name="${key}"]`).value = d[key] || '';
      form.dataset.edited = '1';
      const wanted = new Set(d.accounts.map((a) => a.id));
      for (const row of form.querySelectorAll('.target')) {
        const box = row.querySelector('input[type=checkbox]');
        const select = row.querySelector('select');
        if (!box.disabled) box.checked = wanted.has(Number(box.value));
        if (box.checked && [...select.options].some((o) => o.value === d.kind && !o.disabled)) select.value = d.kind;
      }
      changes.campaignForm(form.querySelector('.target input[type=checkbox]'), form);
    },
    load: async () => {
      const [videos, accounts] = await Promise.all([api('GET', `/projects/${pid()}/videos`), api('GET', `/projects/${pid()}/accounts`)]);
      return { videos: videos.videos, accounts: accounts.accounts };
    },
    render: ({ videos, accounts }) => {
      if (!accounts.length) {
        return h`${head('New campaign')}<div class="card empty"><p>First <a href="#/accounts">add and connect an account</a> in ${currentProject().name}.</p></div>`;
      }
      const chosen = videos.find((v) => v.id === state.newVideoId) || videos[0] || null;
      return h`
        ${head(state.fromDraft ? `Draft: ${state.fromDraft.name}` : 'New campaign', state.fromDraft
          ? 'Written by AI from your analytics. Change anything, then start it. The draft is removed once the campaign starts.'
          : `One thing to say, sent to the ${currentProject().name} accounts you choose. Each account gets one post.`)}
        <form class="stack" data-submit="startCampaign" data-change="campaignForm">
          <div class="card fields">
            <h2>1. What to post</h2>
            <div class="row">
              <label class="pick"><input type="radio" name="content" value="video" ${chosen ? new Raw('checked') : new Raw('disabled')}> A video from the library</label>
              <label class="pick"><input type="radio" name="content" value="text" ${chosen ? '' : new Raw('checked')}> Text only</label>
              ${videos.length ? '' : h`<span class="muted small">No videos yet. <a href="#/library">Add one</a> to post a video or a picture.</span>`}
            </div>
            <div class="grid" id="video-pick">${videos.map((v) => h`<label class="card vcard" style="font-weight:400">
              <input type="radio" name="videoId" value="${v.id}" ${v.id === chosen?.id ? new Raw('checked') : ''}>
              ${thumb(v.id, v.has_thumb, 'pic')}
              <div class="body"><b class="truncate">${v.title || v.original_name}</b>
              <span class="muted small">${duration(v.duration)}${v.published ? ` · posted ${v.published}×` : ''}</span></div></label>`)}</div>
            <div class="fields two">
              <label>Title <span class="hint">the first line of the post; the video title on YouTube</span><input name="title" maxlength="300"></label>
              <label>Campaign name <span class="hint">only you see it; left empty, the title is used</span><input name="name" maxlength="100"></label>
            </div>
            <label>Text<textarea name="description" rows="4" maxlength="5000"></textarea></label>
            <label>Hashtags<input name="hashtags" maxlength="1000" placeholder="#one #two"></label>
            <p class="muted small" style="margin:0">Each platform gets this in its own shape: X is kept to 280 characters, YouTube uses the title separately. <button type="button" class="link" data-act="videoText" id="video-text">Use the video's saved text</button></p>
          </div>
          <div class="card fields">
            <div class="row"><h2 class="grow">2. Where it goes</h2>${accounts.some((a) => platform(a.platform).feed) ? h`<button type="button" class="link" data-act="tickWarm">Warm up all / none</button>` : ''}<button type="button" class="link" data-act="tickTargets">All / none</button></div>
            <div class="targets">${accounts.map((a) => h`<div class="target" data-kinds="${platform(a.platform).kinds.join(',')}" data-connected="${a.status === 'connected' ? 1 : 0}">
              <label class="pick grow"><input type="checkbox" name="accountIds" value="${a.id}">
                <span class="grow">${plat(a.platform)} <span class="muted">${a.label}${a.handle ? ` · ${a.handle}` : ''}</span><span class="muted small why"></span></span></label>
              <select name="kind-${a.id}" aria-label="What ${a.label} gets">${platform(a.platform).kinds.map((k) => h`<option value="${k}">${KIND[k]}</option>`)}</select>
              ${platform(a.platform).feed ? h`<label class="check warm" title="Watch the ${platform(a.platform).feed} on this account before posting"><input type="checkbox" name="warm-${a.id}"> Warm up first</label>` : h`<span class="warm muted small">no feed to warm up on</span>`}
            </div>`)}</div>
            <div class="fields" id="warmup-row" hidden>
              <div class="row">
                <label style="max-width:230px">Warm-up length <span class="hint">minutes on the feed, 1 to 15</span>
                  <input type="number" name="warmupMinutes" min="1" max="15" step="1" value="3"></label>
                <label class="check"><input type="checkbox" name="warmupLikes" checked> Like a few clips along the way (3 at most)</label>
                <label style="max-width:190px">Comments <span class="hint">on other people's clips</span>
                  <select name="warmupComments"><option value="0">None</option><option value="1">1 per account</option><option value="2">2 per account</option><option value="3">3 per account</option></select></label>
              </div>
              <label id="comment-lines" hidden>Your comments <span class="hint">one per line; each is used once. Leave empty to have AI write one for each clip from its caption (needs your API key; not on Instagram)</span>
                <textarea name="commentLines" rows="3" maxlength="2000" placeholder="This is so well done&#10;Okay this made my day&#10;The ending got me"></textarea></label>
              <span class="muted small">Before a ticked account posts, ReelPilot opens its Reels, For You or Shorts feed in that account's own window and watches clips for this long, the way you would before posting. Comments are off unless you choose a number; it never follows or messages. A dry run skips all of it. This is automated activity on your account, which platforms restrict, and comments are public and carry your name: use short warm-ups and comments you would write yourself.</span>
            </div>
            <div class="row" id="picture-row" hidden>
              <img id="picture-preview" class="frame" alt="The picture that will be posted">
              <label style="max-width:240px">Picture taken at <span class="hint">seconds into the video</span>
                <input type="number" name="pictureAt" min="0" step="0.5" value="1"></label>
              <span class="muted small grow">Picture posts use one frame of the video. Instagram crops pictures taller than 4:5.</span>
            </div>
          </div>
          <div class="card fields">
            <h2>3. When</h2>
            <label style="max-width:320px">Schedule <span class="hint">leave empty to start now; ReelPilot must be running at that time</span>
              <input type="datetime-local" name="scheduledAt"></label>
            <label class="check"><input type="checkbox" name="dryRun"> Dry run: go through every step on the real site but stop before the final post button</label>
          </div>
          <div class="card row">
            <span class="grow" id="compose-summary">Nothing selected yet.</span>
            <button class="primary big" id="compose-go" disabled>Start campaign</button>
          </div>
        </form>`;
    },
  },

  campaigns: {
    title: 'Campaigns',
    live: true,
    load: async () => {
      const [list, drafts] = await Promise.all([api('GET', `/projects/${pid()}/campaigns`), api('GET', `/projects/${pid()}/drafts`)]);
      return { campaigns: list.campaigns, drafts };
    },
    render: ({ campaigns, drafts }) => {
      const filters = {
        all: ['All', () => true],
        active: ['In progress', (p) => ACTIVE.includes(p.status)],
        attention: ['Need attention', (p) => ATTENTION.includes(p.status)],
        published: ['Published', (p) => p.status === 'published'],
      };
      const past = campaigns.filter((c) => c.totals.posts);
      const has = (fn) => (c) => (fn === filters.all[1] ? true : c.posts.some(fn));
      const shown = campaigns.filter(has((filters[state.queueFilter] || filters.all)[1]));
      return h`
        ${head('Campaigns', `Everything ${currentProject().name} has sent or is sending. Each campaign lists its posts, one per account.`,
          h`<button class="primary" data-act="newCampaign">New campaign</button>`)}
        <div class="stack">
          <div class="row">${Object.entries(filters).map(([key, [label, fn]]) => h`<button class="${state.queueFilter === key ? 'primary' : ''}" data-act="queueFilter" data-key="${key}">${label} (${campaigns.filter(has(fn)).length})</button>`)}
            <button class="${state.queueFilter === 'history' ? 'primary' : ''}" data-act="queueFilter" data-key="history">History (${past.length})</button></div>
          ${state.queueFilter === 'all' ? draftsCard(drafts) : ''}
          ${state.queueFilter === 'history' ? historyCard(past)
            : shown.length ? shown.map((c, i) => campaignCard(c, i))
            : h`<div class="card empty">${campaigns.length ? 'Nothing here.' : h`No campaigns yet. <a href="#/new">Start the first one</a>, or let AI write some above.`}</div>`}
        </div>`;
    },
  },

  analytics: {
    title: 'Analytics',
    live: true,
    load: async () => api('GET', `/projects/${pid()}/analytics`),
    render: (a) => {
      const max = Math.max(1, ...a.byPlatform.map((p) => p.views));
      const s = a.schedule;
      const every = { 0: 'Off', 1: 'Every hour', 12: 'Every 12 hours', 24: 'Every 24 hours' };
      const when = s.everyHours
        ? `${s.ranAt ? `Last automatic run ${ago(s.ranAt)}` : 'No automatic run yet'} · next ${parseTime(s.nextAt) <= new Date() ? 'within a minute' : `at ${parseTime(s.nextAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`}`
        : 'Automatic collection is off. Press "Collect now" when you want fresh numbers.';
      return h`
        ${head('Analytics', 'Numbers are read from each post\'s own page, with the account that posted it.')}
        <div class="stack">
          <div class="card fields">
            <div class="row"><label class="inline grow">Collect automatically
              <select data-change="analyticsEvery" aria-label="How often analytics are collected">${Object.entries(every).map(([hours, label]) => h`<option value="${hours}" ${Number(hours) === s.everyHours ? new Raw('selected') : ''}>${label}</option>`)}</select></label>
            <button data-act="refreshMetrics" ${s.running ? new Raw('disabled') : ''}>Collect now</button></div>
            <span class="muted small">${s.running ? 'Collecting now…' : when}${s.everyHours ? ' The schedule covers all your projects and runs while ReelPilot is open.' : ''}</span>
          </div>
          ${a.totals.posts || a.earlier.some((g) => g.posts.length) ? h`${suggestionCard(a.suggestions)}${draftMaker('Turn these numbers into campaigns')}` : ''}
        ${a.totals.posts ? h`
          <div class="tiles">${['views', 'likes', 'comments', 'shares', 'saves'].map((k) => h`<div class="card tile"><b>${compact(a.totals[k])}</b><span class="muted">${k[0].toUpperCase() + k.slice(1)}</span></div>`)}</div>
          <div class="card"><h2>Views over time</h2>${lineChart(a.timeline)}</div>
          <div class="card table-wrap"><h2>By platform</h2><table class="table">
            <tr><th>Platform</th><th class="num">Posts</th><th class="num">Views</th><th style="width:30%"></th><th class="num">Likes</th><th class="num">Comments</th><th class="num">Shares</th></tr>
            ${a.byPlatform.map((p) => h`<tr><td>${plat(p.platform)}</td><td class="num">${num(p.posts)}</td><td class="num">${num(p.views)}</td>
              <td><div class="bar" style="width:${Math.round((p.views / max) * 100)}%;background:${platform(p.platform).color}"></div></td>
              <td class="num">${num(p.likes)}</td><td class="num">${num(p.comments)}</td><td class="num">${num(p.shares)}</td></tr>`)}
          </table></div>
          <div class="card table-wrap"><h2>By campaign</h2><table class="table tree">
            <tr><th>Campaign and its posts</th><th class="num">Views</th><th class="num">Likes</th><th class="num">Comments</th><th class="num">Shares</th><th>Read</th></tr>
            ${a.campaigns.map((c) => h`<tr class="group">
                <td><div class="row" style="flex-wrap:nowrap">${postThumb(c.video_id, c.has_thumb, !c.video_id)}<span><b>${c.name}</b><br><span class="muted small">${c.posts.length} post${c.posts.length === 1 ? '' : 's'} · started ${ago(c.created_at)}</span></span></div></td>
                <td class="num"><b>${num(c.totals.views)}</b></td><td class="num"><b>${num(c.totals.likes)}</b></td><td class="num"><b>${num(c.totals.comments)}</b></td><td class="num"><b>${num(c.totals.shares)}</b></td>
                <td><button data-act="refreshCampaign" data-id="${c.id}">Collect</button></td></tr>
              ${c.posts.map((p) => h`<tr class="sub">
                <td><button class="link" data-act="postDetail" data-id="${p.id}">${plat(p.platform)}</button> <span class="muted">${p.account_label} · ${KIND[p.kind]}</span>
                  ${p.post_url ? h` · <a href="${p.post_url}" target="_blank" rel="noopener">View post</a>` : h` · <span class="muted">no link saved</span>`}</td>
                <td class="num">${num(p.views)}</td><td class="num">${num(p.likes)}</td><td class="num">${commentCount(p)}</td><td class="num">${num(p.shares)}</td>
                <td class="muted small nowrap">${p.metrics_at ? ago(p.metrics_at) : 'not yet'}</td></tr>`)}`)}
          </table></div>` : h`<div class="card empty">${a.earlier.length ? 'Nothing has been published with ReelPilot yet. Your earlier posts are below.' : 'Analytics appear here once a post is published.'}</div>`}
          ${a.totals.posts || a.earlier.length ? commentsCard(a.comments || []) : ''}
          ${earlierCard(a)}
        </div>`;
    },
  },

  settings: {
    title: 'Settings',
    live: false,
    needsProject: false,
    load: async () => {
      const [settings, models] = await Promise.all([api('GET', '/settings'), api('GET', '/settings/models')]);
      return { ...settings, models };
    },
    render: ({ user, keys, usage, tokens, models, learnedSelectors }) => {
      const options = (chosen) => (models.models.some((m) => m.id === chosen) ? models.models : [{ id: chosen, name: chosen }, ...models.models])
        .map((m) => h`<option value="${m.id}" ${m.id === chosen ? new Raw('selected') : ''}>${m.name}${m.input != null ? ` · $${m.input} in / $${m.output} out per 1M tokens` : ''}</option>`);
      return h`
        ${head('Settings')}
        <div class="stack">
          <div class="card fields">
            <h2>API keys</h2>
            <p class="muted">The assistant on Home and AI assist run on your own Anthropic API key, on the model you choose. Save as many keys as you like, each with its own model, for example a careful one and a cheap one. The key marked "In use" is the default; on Home you can pick the key and model for each message. Keys are stored encrypted on this machine.</p>
            ${keys.length ? h`<div class="table-wrap" style="padding:0"><table class="table">
              <tr><th>Key</th><th>Model</th><th></th></tr>
              ${keys.map((k) => h`<tr>
                <td class="nowrap"><b>${k.label}</b><div><code>${k.hint}</code></div></td>
                <td><select data-change="keyModel" data-id="${k.id}" aria-label="Model for ${k.label}" style="min-width:150px">${options(k.model)}</select></td>
                <td><div class="row acts">
                  ${k.active ? h`<span class="chip ok">In use</span>` : h`<button data-act="useKey" data-id="${k.id}">Use this key</button>`}
                  <button class="danger" data-act="removeKey" data-id="${k.id}" data-label="${k.label}">Remove</button>
                </div></td></tr>`)}
            </table></div>` : h`<div class="note">No key saved yet. Paste one below to turn on the assistant.</div>`}
            <form class="fields" data-submit="addKey">
              <div class="fields three">
                <label>Name<input name="label" placeholder="e.g. Work, cheap drafts" maxlength="40"></label>
                <label>Anthropic API key<input type="password" name="apiKey" autocomplete="off" placeholder="sk-ant-..." required></label>
                <label>Model ${models.live ? '' : h`<span class="hint">built-in list</span>`}<select name="model">${options(user.ai.model)}</select></label>
              </div>
              <div><button class="primary">Add key</button></div>
            </form>
          </div>
          <form class="card fields" data-submit="saveAi">
            <h2>AI assist during uploads</h2>
            <p class="muted">Uploads run on scripted steps and use no tokens. With AI assist on, the key in use is asked only when a platform changed its page and a step cannot be found (the fix is then remembered), when you press "Adapt with AI" on a video, or when a post's numbers cannot be read.</p>
            <label class="check"><input type="checkbox" name="enabled" ${user.ai.enabled ? new Raw('checked') : ''}> Turn on AI assist</label>
            <div class="row"><button class="primary">Save</button>
              <span class="muted small">${learnedSelectors} remembered page fix${learnedSelectors === 1 ? '' : 'es'}</span></div>
          </form>
          <div class="card table-wrap">
            <h2>Token usage</h2>
            ${usage.calls ? h`<table class="table">
              <tr><th>Used for</th><th>Model</th><th class="num">Calls</th><th class="num">Tokens in</th><th class="num">Tokens out</th><th class="num">Est. cost</th></tr>
              ${usage.rows.map((r) => h`<tr><td>${{ selector: 'Finding a page element', captions: 'Adapting captions', metrics: 'Reading analytics', chat: 'Assistant', suggestions: 'Writing suggestions', campaigns: 'Writing draft campaigns' }[r.purpose] || r.purpose}</td>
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
          <div class="card row">
            <div class="grow"><h2 style="margin:0">Stop ReelPilot</h2>
              <span class="muted">Closes ReelPilot on this computer. Scheduled campaigns and analytics wait until it is started again, from the desktop icon or the start file.</span></div>
            <button class="danger" data-act="stopServer">Stop ReelPilot</button>
          </div>
        </div>`;
    },
  },
};

function head(title, sub, action) {
  return h`<div class="head"><div class="grow"><h1>${title}</h1>${sub ? h`<p class="muted">${sub}</p>` : ''}</div>${action || ''}</div>`;
}

function postTable(posts) {
  return h`<table class="table">
    <tr><th>Where</th><th>Sent as</th><th>Status</th><th class="num">Views</th><th class="num">Likes</th><th>When</th><th></th></tr>
    ${posts.map((p) => h`<tr>
      <td><button class="link" data-act="postDetail" data-id="${p.id}">${plat(p.platform)}</button><div class="muted small">${p.account_label}</div></td>
      <td>${KIND[p.kind] || p.kind}${p.warmup_minutes ? h`<div class="muted small">${p.warmup_done_at ? `warmed up: ${p.warmup_watched} watched${p.warmup_liked ? `, ${p.warmup_liked} liked` : ''}${p.warmup_commented ? `, ${p.warmup_commented} commented` : ''}` : `${p.warmup_minutes} min warm-up first${p.warmup_comments ? `, up to ${p.warmup_comments} comment${p.warmup_comments === 1 ? '' : 's'}` : ''}`}</div>` : ''}</td>
      <td>${statusChip(p)}${p.dry_run && ACTIVE.includes(p.status) ? h` <span class="chip">dry run</span>` : ''}
        ${p.progress ? h`<div class="muted small">${p.progress}</div>` : ''}
        ${p.error && !ACTIVE.includes(p.status) ? h`<div class="muted small truncate" style="max-width:280px" title="${p.error}">${p.error}</div>` : ''}</td>
      <td class="num">${p.status === 'published' ? compact(p.views) : ''}</td>
      <td class="num">${p.status === 'published' ? compact(p.likes) : ''}</td>
      <td class="muted nowrap">${p.post_url ? h`<a href="${p.post_url}" target="_blank" rel="noopener">View post</a><br>` : ''}${ago(p.finished_at || p.started_at || p.created_at)}</td>
      <td><div class="row" style="justify-content:flex-end;flex-wrap:nowrap">${postActions(p)}</div></td>
    </tr>`)}
  </table>`;
}

// One campaign with its posts underneath. Busy and new campaigns start open.
function campaignCard(c, index) {
  const count = (fn) => c.posts.filter(fn).length;
  const groups = [
    ['live', 'in progress', count((p) => ACTIVE.includes(p.status))],
    ['ok', 'published', count((p) => p.status === 'published')],
    ['ok', 'dry run OK', count((p) => p.status === 'dry_run_ok')],
    ['warn', 'to check', count((p) => ['unconfirmed', 'needs_login'].includes(p.status))],
    ['bad', 'failed', count((p) => p.status === 'failed')],
    ['', 'canceled', count((p) => p.status === 'canceled')],
  ].filter((g) => g[2]);
  const busy = c.posts.some((p) => ACTIVE.includes(p.status) || ATTENTION.includes(p.status));
  const open = state.campOpen.has(c.id) ? state.campOpen.get(c.id) : busy || index < 2;
  const kinds = [...new Set(c.posts.map((p) => KIND[p.kind]))].join(' + ') || 'No posts';
  const dry = count((p) => p.status === 'dry_run_ok');
  const failed = count((p) => ['failed', 'canceled', 'needs_login'].includes(p.status));
  return h`<details class="card camp" data-campaign="${c.id}" ${open ? new Raw('open') : ''}>
    <summary>
      ${postThumb(c.video_id, c.has_thumb, !c.video_id)}
      <span class="grow name"><b class="truncate">${c.name}</b>
        <span class="muted small">${kinds} · ${c.posts.length} account${c.posts.length === 1 ? '' : 's'} · ${c.scheduled_at && parseTime(c.scheduled_at) > new Date() ? `scheduled for ${parseTime(c.scheduled_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : `started ${ago(c.created_at)}`}</span></span>
      <span class="row chips">${groups.map(([tone, label, n]) => h`<span class="chip ${tone}">${n} ${label}</span>`)}</span>
      ${c.totals.posts ? h`<span class="stat"><b>${compact(c.totals.views)}</b><span class="muted small">views</span></span>` : ''}
    </summary>
    ${c.posts.length ? h`<div class="table-wrap">${postTable(c.posts)}</div>` : h`<p class="muted">Every post of this campaign was removed.</p>`}
    <div class="row foot">
      ${dry ? h`<button class="primary" data-act="campaignRetry" data-id="${c.id}" data-only="dry">Post ${dry === 1 ? 'it' : `all ${dry}`} for real</button>` : ''}
      ${failed ? h`<button data-act="campaignRetry" data-id="${c.id}" data-only="failed">Retry ${failed} that did not go out</button>` : ''}
      ${count((p) => ACTIVE.includes(p.status)) ? h`<button data-act="campaignCancel" data-id="${c.id}">Cancel what is left</button>` : ''}
      ${c.totals.posts ? h`<button data-act="refreshCampaign" data-id="${c.id}">Collect numbers</button>` : ''}
      <button class="danger right" data-act="removeCampaign" data-id="${c.id}" data-name="${c.name}">Remove campaign</button>
    </div>
  </details>`;
}

/** Past campaigns side by side: when each went out, where, and how it did against the others. */
function historyCard(past) {
  if (!past.length) return h`<div class="card empty">No campaign has published a post yet. Once one has, it is listed here with its numbers.</div>`;
  const sum = (key) => past.reduce((n, c) => n + (c.totals[key] || 0), 0);
  const average = sum('views') / past.length;
  const best = past.reduce((a, b) => (b.totals.views > a.totals.views ? b : a));
  const when = (c) => c.posts.map((p) => p.finished_at).filter(Boolean).sort().pop() || c.created_at;
  const top = (c) => c.posts.filter((p) => p.status === 'published' && p.views).sort((a, b) => b.views - a.views)[0];
  return h`<section class="card history">
    <div class="tiles">
      <div class="tile"><b>${num(past.length)}</b><span class="muted">Campaigns sent</span></div>
      <div class="tile"><b>${compact(sum('views'))}</b><span class="muted">Views</span></div>
      <div class="tile"><b>${compact(sum('likes'))}</b><span class="muted">Likes</span></div>
      <div class="tile"><b>${compact(Math.round(average))}</b><span class="muted">Views per campaign</span></div>
    </div>
    <div class="table-wrap"><table class="table">
      <tr><th>Campaign</th><th>Sent</th><th>Where</th><th class="num">Views</th><th class="num">Likes</th><th class="num">Comments</th><th class="num">Shares</th><th>Against your average</th><th>Best on</th></tr>
      ${past.map((c) => {
        const ratio = average ? c.totals.views / average : 0;
        const kinds = [...new Set(c.posts.filter((p) => p.status === 'published').map((p) => KIND[p.kind]))].join(' + ');
        return h`<tr>
          <td><button class="link" data-act="openCampaign" data-id="${c.id}"><b>${c.name}</b></button>${c.id === best.id && past.length > 1 ? h` <span class="chip ok">best so far</span>` : ''}<div class="muted small">${kinds}</div></td>
          <td class="nowrap">${parseTime(when(c)).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}</td>
          <td>${[...new Set(c.posts.filter((p) => p.status === 'published').map((p) => platform(p.platform).name))].join(', ')}</td>
          <td class="num"><b>${num(c.totals.views)}</b></td><td class="num">${num(c.totals.likes)}</td><td class="num">${num(c.totals.comments)}</td><td class="num">${num(c.totals.shares)}</td>
          <td>${past.length > 1 && average ? h`<span class="bar"><i style="width:${Math.min(100, Math.round((ratio / Math.max(1, best.totals.views / average)) * 100))}%"></i></span> <span class="small ${ratio >= 1 ? '' : 'muted'}">${ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1)}×</span>` : h`<span class="muted small">–</span>`}</td>
          <td>${top(c) ? h`${platform(top(c).platform).name} <span class="muted small">${compact(top(c).views)}</span>` : h`<span class="muted small">no numbers yet</span>`}</td></tr>`;
      })}
    </table></div>
    <p class="muted small" style="margin:0">Numbers are the latest ones collected for each published post. Dry runs and posts that did not go out are left out. Click a campaign to see its posts.</p>
  </section>`;
}

function postActions(p) {
  if (ACTIVE.includes(p.status)) return h`<button data-act="cancelPost" data-id="${p.id}">Cancel</button>`;
  if (p.status === 'dry_run_ok') return h`<button class="primary" data-act="retryPost" data-id="${p.id}" data-real="1">Post for real</button>`;
  if (p.status === 'unconfirmed') return h`<button data-act="postDetail" data-id="${p.id}">Resolve</button>`;
  if (['failed', 'canceled', 'needs_login'].includes(p.status)) return h`<button data-act="retryPost" data-id="${p.id}">Retry</button><button data-act="postDetail" data-id="${p.id}" title="You posted this one yourself: paste its link">Posted by hand</button>`;
  return h`<button data-act="postDetail" data-id="${p.id}">Details</button>`;
}

// A post's comment count, which opens what the comments say.
const commentCount = (p) => (p.comments ? h`<button class="link" data-act="postComments" data-id="${p.id}" title="Read the comments">${num(p.comments)}</button>` : num(p.comments));

const commentRow = (c, where = '') => h`<li><div><b>${c.author}</b>
    <span class="muted small">${c.posted_at ? ago(c.posted_at) : ''}${c.likes ? ` · ${num(c.likes)} like${c.likes === 1 ? '' : 's'}` : ''}${c.replies ? ` · ${num(c.replies)} repl${c.replies === 1 ? 'y' : 'ies'}` : ''}</span></div>
  <div class="said">${c.text || h`<span class="muted">(no text: a picture, sticker or video)</span>`}</div>${where}</li>`;

const COMMENTS_SHOWN = 10;
// What people wrote, newest first, across every post of the project.
function commentsCard(comments) {
  const row = (c) => commentRow(c, h`<div class="muted small">${plat(c.platform)} · ${(c.imported ? c.post_title : c.campaign_name) || c.account_label} · <a href="${c.post_url}" target="_blank" rel="noopener">View post</a></div>`);
  const rest = comments.slice(COMMENTS_SHOWN);
  return h`<div class="card"><h2>Latest comments</h2>
    ${comments.length ? h`<ul class="comments">${comments.slice(0, COMMENTS_SHOWN).map(row)}</ul>
      ${rest.length ? h`<details><summary>Show ${rest.length} more</summary><ul class="comments">${rest.map(row)}</ul></details>` : ''}`
    : h`<p class="muted" style="margin:0">What people write under your posts appears here after the next time numbers are collected.</p>`}</div>`;
}

function commentsDialog({ post, comments }) {
  openDialog(h`
    <div class="row"><div class="grow"><h2 style="margin:0">Comments</h2>
      <span class="muted">${plat(post.platform)} · ${post.account_label} · <a href="${post.post_url}" target="_blank" rel="noopener">View post</a></span></div>
      <button data-act="closeDialog">Close</button></div>
    ${commentList(post, comments)}`);
}

// Says so when the platform counts more than ReelPilot has read: replies, or ones past the first 50.
const commentList = (post, comments) => h`
  ${comments.length ? h`<ul class="comments">${comments.map((c) => commentRow(c))}</ul>` : ''}
  ${post.comments > comments.length ? h`<p class="muted small" style="margin:0">${platform(post.platform).name} counts ${num(post.comments)}; ${comments.length ? `${num(comments.length)} read so far` : 'none read yet'}. Replies to comments may be counted without being listed here.</p>` : ''}`;

// Posts that were on the accounts before ReelPilot, at the bottom of Analytics.
function earlierCard(a) {
  if (!a.earlier.length) {
    return h`<div class="card"><h2>Earlier posts</h2><p class="muted" style="margin:0">Posts that were on your accounts before ReelPilot can be counted too, so suggestions and AI-written campaigns start from the full picture. On <a href="#/accounts">Accounts</a>, press "Import existing posts" next to an account.</p></div>`;
  }
  const date = (t) => (t ? parseTime(t).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }) : '');
  return h`<div class="card table-wrap"><h2>Earlier posts</h2>
    <p class="muted small" style="margin:0 0 8px">What was already on your accounts, most viewed first. These numbers are read again once every ${a.earlierEveryDays} days, and they count towards the suggestions above.</p>
    <table class="table tree">
      <tr><th>Account and its earlier posts</th><th>Posted</th><th class="num">Views</th><th class="num">Likes</th><th class="num">Comments</th><th class="num">Shares</th><th>Read</th></tr>
      ${a.earlier.map((g) => h`<tr class="group">
          <td>${plat(g.account.platform)} <span class="muted">${g.account.label}${g.account.handle ? ` · ${g.account.handle}` : ''}</span>
            <span class="muted small"> · ${g.posts.length} post${g.posts.length === 1 ? '' : 's'}</span>
            ${g.account.importing ? h` <span class="chip live">Reading</span> <span class="muted small">${g.account.importing}</span>` : ''}</td>
          <td></td>
          <td class="num"><b>${num(g.totals.views)}</b></td><td class="num"><b>${num(g.totals.likes)}</b></td><td class="num"><b>${num(g.totals.comments)}</b></td><td class="num"><b>${num(g.totals.shares)}</b></td>
          <td>${g.account.importing ? '' : h`<button class="danger" data-act="removeEarlier" data-id="${g.account.id}" data-label="${g.account.label}">Remove</button>`}</td></tr>
        ${g.posts.map((p) => h`<tr class="sub">
          <td><span class="muted">${KIND[p.kind]}</span> · ${p.title ? h`<span class="truncate" style="display:inline-block;max-width:340px;vertical-align:bottom" title="${p.title}">${p.title}</span> · ` : ''}<a href="${p.post_url}" target="_blank" rel="noopener">View post</a></td>
          <td class="muted small nowrap">${date(p.finished_at)}</td>
          <td class="num">${num(p.views)}</td><td class="num">${num(p.likes)}</td><td class="num">${commentCount(p)}</td><td class="num">${num(p.shares)}</td>
          <td class="muted small nowrap">${p.metrics_at ? ago(p.metrics_at) : 'not yet'}</td></tr>`)}`)}
    </table></div>`;
}

// The buttons that have AI write 1, 5 or 10 campaigns from the project's analytics.
function draftMaker(label, busy = false) {
  return h`<div class="row draft-maker"><span class="grow"><b>${label}</b><br><span class="muted small">AI writes each one in full: the text, the format, the accounts and a video. They wait as drafts until you launch them. Runs on your own API key.</span></span>
    ${[1, 5, 10].map((n) => h`<button data-act="generateDrafts" data-count="${n}" ${busy ? new Raw('disabled') : ''}>Write ${n}</button>`)}</div>`;
}

// Campaigns written by AI, waiting on the Campaigns page to be launched, edited or removed.
function draftsCard(d) {
  const drafts = d.drafts;
  return h`<section class="card fields drafts">
    <div class="row"><h2 class="grow" style="margin:0">Drafts ${drafts.length ? h`<span class="muted small" style="font-weight:400">${drafts.length} waiting for you</span>` : ''}</h2>
      ${drafts.length > 1 ? h`<button class="link" data-act="removeDrafts">Remove all</button>` : ''}</div>
    ${draftMaker(drafts.length ? 'Write more from your analytics' : 'Let AI write your next campaigns from your analytics', !!d.writing)}
    ${d.writing ? h`<div class="note"><span class="chip live">Writing</span> ${d.writing}. This takes a minute or two.</div>` : ''}
    ${d.error && !d.writing ? h`<div class="note warn">That did not work: ${d.error}</div>` : ''}
    ${drafts.map((x) => h`<div class="draft">
      ${postThumb(x.videoId, x.hasThumb, x.kind === 'text')}
      <div class="grow body">
        <div class="row"><b class="grow">${x.name}</b><span class="chip">${KIND[x.kind]}</span>
          ${x.kind !== 'text' && !x.videoId ? (x.videoStatus === 'failed' ? h`<span class="chip bad">video failed</span>` : h`<span class="chip live" title="${x.videoNote || ''}">${x.studio ? (x.videoNote || 'the generator is making the video') : 'making the video'}</span>`)
            : x.kind !== 'text' && x.scenes ? h`<span class="chip ok">new video · ${duration(x.videoSeconds)}</span>` : ''}</div>
        <div class="small">${x.accounts.map((a) => h`<span class="to">${plat(a.platform)}</span>`)}</div>
        ${x.title ? h`<div><b>${x.title}</b></div>` : ''}
        <div class="text">${x.description}${x.hashtags ? h` <span class="muted">${x.hashtags}</span>` : ''}</div>
        ${x.why ? h`<div class="muted small"><b>Why:</b> ${x.why}</div>` : ''}
        ${x.waitingOn && x.videoStatus !== 'waiting' && x.videoStatus !== 'rendering' ? h`<div class="muted small">${x.waitingOn}</div>` : ''}
        <div class="row">
          <button class="primary" data-act="launchDraft" data-id="${x.id}" ${x.ready ? '' : new Raw('disabled')}>Launch</button>
          <button data-act="launchDraft" data-id="${x.id}" data-dry="1" ${x.ready ? '' : new Raw('disabled')} title="Go through every step on the real sites but stop before the final post button">Dry run</button>
          <button data-act="editDraft" data-id="${x.id}" ${x.kind !== 'text' && !x.videoId && x.videoStatus !== 'failed' && x.videoStatus ? new Raw('disabled') : ''} title="Open it in the campaign form to change the text, accounts, warm-up or schedule">Edit</button>
          ${x.videoStatus === 'failed' ? h`<button data-act="draftVideo" data-id="${x.id}">Make the video again</button>` : ''}
          <button class="danger right" data-act="removeDraft" data-id="${x.id}">Remove</button>
        </div>
      </div></div>`)}
  </section>`;
}

// What to post next, worked out after each analytics run.
function suggestionCard(sug) {
  if (!sug || (!sug.items.length && !sug.aiItems.length)) return '';
  const rows = (items) => h`<ul class="ideas">${items.map((i) => h`<li><b>${i.title}</b><span class="muted">${i.detail}</span></li>`)}</ul>`;
  return h`<div class="card fields">
    <div class="row"><h2 class="grow">What to post next</h2><span class="muted small">from your numbers · updated ${ago(sug.at)}</span></div>
    ${sug.items.length ? rows(sug.items) : ''}
    ${sug.aiItems.length ? h`<div class="row"><h3 class="grow" style="margin:0">Ideas written by AI</h3><span class="muted small">written ${ago(sug.aiAt)} from the same numbers</span></div>${rows(sug.aiItems)}`
      : state.user?.ai?.enabled ? '' : h`<span class="muted small">These are worked out from your numbers each time analytics are collected. With AI assist turned on in <a href="#/settings">Settings</a>, a model also writes ideas for the next campaign, twice a day at most, on your own API key.</span>`}
  </div>`;
}

function lineChart(points) {
  if (points.length < 2) return h`<p class="muted">The chart fills in after analytics have been collected at two different times.</p>`;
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
    <p class="muted small" style="margin:0">Accounts live only in this machine's ReelPilot database. New here? <a href="/walkthrough.mp4" target="_blank" rel="noopener">Watch the 5-minute walkthrough</a>.</p>
  </div></div>`.s;
}

const NAV = [['home', 'Home'], ['campaigns', 'Campaigns'], ['analytics', 'Analytics'], ['library', 'Videos'], ['accounts', 'Accounts']];

function renderShell(body) {
  app.innerHTML = h`<div class="shell">
    <header class="top"><div class="top-in">
      <a class="brand" href="#/home"><i>▶</i><span>ReelPilot</span></a>
      <select class="project" data-change="switchProject" aria-label="Project" title="The project you are working in">
        ${state.projects.map((p) => h`<option value="${p.id}" ${p.id === state.projectId ? new Raw('selected') : ''}>${p.name}</option>`)}
        <option value="new">+ New project…</option>
      </select>
      <nav class="nav" aria-label="Main">${NAV.map(([key, label]) => h`<a href="#/${key}" class="${state.route === key || (key === 'campaigns' && state.route === 'new') ? 'on' : ''}">${label}${key === 'campaigns' && state.activeCount ? h`<span class="count">${state.activeCount}</span>` : ''}</a>`)}</nav>
      <details class="menu">
        <summary aria-label="Your account" title="${state.user.name}">${(state.user.name || '?').trim().charAt(0).toUpperCase()}</summary>
        <div class="pop">
          <div class="who"><b class="truncate">${state.user.name}</b><span class="muted small truncate">${state.user.email}</span></div>
          <a href="#/settings">Settings and API keys</a>
          <a href="/walkthrough.mp4" target="_blank" rel="noopener">Walkthrough video</a>
          <button data-act="logout">Sign out</button>
        </div>
      </details>
    </div></header>
    <main class="main" id="main">${body}</main>
  </div>`.s;
}

// --- home: assistant and project snapshot ---------------------------------------------

async function loadHomeSide() {
  const [posts, accounts, analytics] = await Promise.all([
    api('GET', `/projects/${pid()}/posts`), api('GET', `/projects/${pid()}/accounts`), api('GET', `/projects/${pid()}/analytics`),
  ]);
  return { posts: posts.posts, accounts: accounts.accounts, analytics };
}

/** The path from nothing to a first campaign, shown on Home until it has been walked. */
function setupCard(accounts, posts) {
  const project = currentProject();
  const connected = accounts.filter((a) => a.status === 'connected').length;
  const read = accounts.filter((a) => a.imported_at).length;
  const steps = [
    [true, 'Add your projects', `One for each brand, client or influencer you post for. You have ${state.projects.length}; this one is ${project.name}.`, '#/accounts', 'Add another'],
    [connected > 0, `Add ${project.name}'s social accounts`, connected ? `${connected} connected.` : 'Add each account and sign in once in the window that opens.', '#/accounts', connected ? 'Add more' : 'Add accounts'],
    [read > 0, 'Bring in the posts already there', read ? `Read in for ${read} account${read === 1 ? '' : 's'}.` : 'Tick "Include existing posts in analytics", or press "Import existing posts" next to an account, so the numbers cover everything.', '#/accounts', 'Open accounts'],
    [posts.length > 0, 'Start a campaign', posts.length ? 'Done. Past campaigns and how they did are under Campaigns → History.' : 'Pick a video or write text, tick the accounts, choose a warm-up if you want one.', '#/new', 'New campaign'],
  ];
  const optional = project.generator_cmd ? null
    : h`<div class="step"><span class="dot opt">+</span><span class="grow"><b>Optional: plug in your own video generator</b><span class="muted small">A game's recording studio or a template renderer can make this project's videos.</span></span><button class="link" data-act="renameProject" data-id="${project.id}">Project settings</button></div>`;
  if (steps.every((s) => s[0]) && localStorage.getItem(`rp.setup.${project.id}`) === 'done') return '';
  const allDone = steps.every((s) => s[0]);
  return h`<div class="card setup">
    <div class="row"><h2 class="grow">${allDone ? 'You are set up' : 'Getting set up'}</h2>${allDone ? h`<button class="link" data-act="hideSetup" data-id="${project.id}">Hide</button>` : h`<span class="muted small">${steps.filter((s) => s[0]).length} of ${steps.length}</span>`}</div>
    ${steps.map(([done, title, detail, href, label], i) => h`<div class="step ${done ? 'done' : ''}">
      <span class="dot">${done ? '✓' : i + 1}</span>
      <span class="grow"><b>${title}</b><span class="muted small">${detail}</span></span>
      <a href="${href}">${label}</a></div>`)}
    ${optional || ''}
  </div>`;
}

function homeSide({ posts, accounts, analytics }) {
  const active = posts.filter((p) => ACTIVE.includes(p.status)).length;
  const attention = posts.filter((p) => ATTENTION.includes(p.status)).length;
  return h`
    ${setupCard(accounts, posts)}
    <div class="tiles two">
      <div class="card tile"><b>${num(analytics.totals.posts)}</b><span class="muted">Published</span></div>
      <div class="card tile"><b>${compact(analytics.totals.views)}</b><span class="muted">Views</span></div>
      <div class="card tile"><b>${num(active)}</b><span class="muted">Posting now</span></div>
      <div class="card tile"><b>${num(attention)}</b><span class="muted">Need attention</span></div>
    </div>
    <div class="card">
      <div class="row"><h2 class="grow">${currentProject().name} accounts</h2><a href="#/accounts">Manage</a></div>
      ${accounts.length ? h`<div class="row" style="gap:6px">${accounts.map((a) => h`<span class="chip ${a.status === 'connected' ? 'ok' : 'warn'}" title="${a.label}${a.handle ? ` ${a.handle}` : ''}${a.status === 'connected' ? '' : ' (not connected)'}">${platform(a.platform).name}</span>`)}</div>`
        : h`<p class="muted" style="margin:0">None yet. <a href="#/accounts">Add an account</a> to start posting.</p>`}
    </div>
    <div class="card">
      <div class="row"><h2 class="grow">Recent posts</h2><a href="#/campaigns">Campaigns</a></div>
      ${posts.length ? h`<div class="mini-list">${posts.slice(0, 6).map((p) => h`<button class="mini-row" data-act="postDetail" data-id="${p.id}">
          ${postThumb(p.video_id, p.has_thumb, p.kind === 'text')}
          <span class="grow"><b class="truncate">${p.campaign_name}</b><span class="muted small">${platform(p.platform).name} · ${KIND[p.kind]} · ${ago(p.finished_at || p.started_at || p.created_at)}</span></span>
          ${statusChip(p)}</button>`)}</div>`
        : h`<p class="muted" style="margin:0">Nothing posted yet. <a href="#/new">Start a campaign</a>.</p>`}
    </div>`;
}

const SUGGESTIONS = [
  'Make a 20-second video introducing this project',
  'Start a dry-run campaign with my newest video on every account',
  'How are my published posts doing?',
];

function chatLog(data) {
  if (!data || !data.items.length) {
    return h`<div class="chat-empty">
      <b>What should we make for ${currentProject().name}?</b>
      <span class="muted">Describe a video and it is rendered, saved to this project's folder and added to its videos. Then ask to post it: uploads go to ${currentProject().name}'s accounts and wait for your approval.</span>
      <div class="row" style="justify-content:center">${SUGGESTIONS.map((t) => h`<button class="chip-btn" data-act="suggest" data-text="${t}">${t}</button>`)}</div>
    </div>`;
  }
  const { chat, items } = data;
  return h`${items.map(chatItem)}
    ${chat.status === 'running' ? h`<div class="msg bot live" id="chat-live">${state.chatLive ? richText(state.chatLive) : new Raw('<span class="typing"><i></i><i></i><i></i></span>')}</div>` : ''}
    ${chat.status === 'error' ? h`<div class="note warn">${chat.error || 'Something went wrong.'} Send another message to carry on.</div>` : ''}`;
}

function chatItem(item) {
  if (item.kind === 'user') return h`<div class="msg user">${item.text}</div>`;
  if (item.kind === 'assistant') return h`<div class="msg bot">${richText(item.text)}</div>`;
  if (item.state === 'approval') {
    const a = item.approval;
    return h`<div class="tool approval">
      <b>${a.title}</b>
      ${a.lines.map((l) => h`<span>${l}</span>`)}
      ${a.warning ? h`<span class="warn-text">${a.warning}</span>` : ''}
      <div class="row"><button class="primary" data-act="approveChat" data-approve="1">${a.approveLabel}</button><button data-act="approveChat" data-approve="">Decline</button></div>
    </div>`;
  }
  const mark = { running: h`<span class="spin"></span>`, done: '✓', error: '!', stopped: '–', waiting: '…' }[item.state] || '';
  const r = item.result || {};
  return h`<div class="tool ${item.state}" data-tool="${item.id}">
    <div class="row" style="flex-wrap:nowrap"><span class="mark">${mark}</span><b>${item.label}</b><span class="muted small truncate grow">${item.detail}</span></div>
    ${item.state === 'running' && item.name === 'create_video' ? h`<div class="track"><div class="bar" style="width:${Math.round((item.progress || 0) * 100)}%"></div></div>` : ''}
    ${item.state === 'error' ? h`<span class="muted small">${item.error}</span>` : ''}
    ${item.video ? h`<div class="made">
        ${thumb(item.video.id, item.video.hasThumb)}
        <span class="grow"><b class="truncate">${item.video.title}</b><span class="muted small truncate" title="${r.file || ''}">${duration(item.video.duration)} · saved to ${r.file || 'the project folder'}</span></span>
        <button data-act="previewVideo" data-id="${item.video.id}" data-title="${item.video.title}">Watch</button>
        <button data-act="editVideo" data-id="${item.video.id}">Edit text</button></div>` : ''}
    ${item.name === 'start_campaign' && item.state === 'done' ? h`<span class="muted small">${r.queuedPosts} post${r.queuedPosts === 1 ? '' : 's'} ${r.dryRun ? 'started as a dry run' : 'started'}: ${(r.posts || []).join('; ')}. <a href="#/campaigns">See the campaign</a></span>` : ''}
  </div>`;
}

// Plain text from the model, with **bold** kept.
const richText = (text) => new Raw(escapeHtml(text).replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>'));

function chatControls(chat) {
  const busy = chat?.status === 'running';
  const waiting = chat?.status === 'awaiting_approval';
  const status = $('#chat-status');
  if (!status) return;
  status.textContent = busy ? 'Working…' : waiting ? 'Waiting for your approval above' : '';
  $('#chat-stop').hidden = !(busy || waiting);
  $('#chat-send').disabled = busy || waiting;
}

let chatTimer = null;
function refreshChat() {
  clearTimeout(chatTimer);
  chatTimer = setTimeout(async () => {
    if (state.route !== 'home' || !state.chatId) return;
    const id = state.chatId;
    const data = await api('GET', `/chats/${id}`).catch(() => null);
    const log = $('#chat-log');
    if (!data || !log || state.route !== 'home' || state.chatId !== id) return;
    const before = state.data?.chat?.items.filter((i) => i.kind === 'assistant').length || 0;
    if (state.data) state.data.chat = data;
    const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 120;
    // Streamed text is replaced by the saved message once it arrives.
    if (data.items.filter((i) => i.kind === 'assistant').length > before || data.chat.status !== 'running') state.chatLive = '';
    log.innerHTML = chatLog(data).s;
    if (stick) log.scrollTop = log.scrollHeight;
    chatControls(data.chat);
  }, 120);
}

async function refreshHomeSide() {
  const side = await loadHomeSide().catch(() => null);
  const el = $('#home-side');
  if (!side || !el || state.route !== 'home') return;
  Object.assign(state.data || {}, side);
  el.innerHTML = homeSide(side).s;
}

const newProjectCard = () => h`<div class="card stack" style="max-width:460px">
  <h2>Create a project</h2>
  <p class="muted">A project groups one brand's accounts and videos, for example "Corner Coffee" or a client's name.</p>
  <form class="fields" data-submit="createProject"><label>Project name<input name="name" required maxlength="60"></label><div><button class="primary">Create project</button></div></form>
</div>`;

let renderSeq = 0;
async function render() {
  if (!state.user) return renderAuth();
  const seq = ++renderSeq;
  const view = views[state.route] || views.home;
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
    view.after?.();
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
  let key = location.hash.replace(/^#\//, '');
  key = { queue: 'campaigns', upload: 'new', warmup: 'campaigns' }[key] || key;
  state.route = views[key] ? key : 'home';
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
      const typing = document.activeElement?.closest?.('#main') && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
      if (state.route === 'home') refreshHomeSide();
      if ((views[state.route] || {}).live && !dialog.open && !typing) render();
      else if (dialog.open && dialog.dataset.postId) actions.postDetail({ id: dialog.dataset.postId });
    }, 350);
  });
  // The assistant: saved steps reload the conversation, streamed words are appended as they come.
  events.addEventListener('chat', (e) => {
    const p = JSON.parse(e.data);
    if (state.route !== 'home' || p.chatId !== state.chatId) return;
    const bar = p.toolId && p.progress > 0 ? $(`[data-tool="${p.toolId}"] .track .bar`) : null;
    if (bar) bar.style.width = `${Math.round(p.progress * 100)}%`;
    else refreshChat();
  });
  events.addEventListener('chat-delta', (e) => {
    const p = JSON.parse(e.data);
    if (state.route !== 'home' || p.chatId !== state.chatId) return;
    state.chatLive += p.text;
    const live = $('#chat-live');
    const log = $('#chat-log');
    if (!live) return refreshChat();
    const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 120;
    live.innerHTML = richText(state.chatLive).s;
    if (stick) log.scrollTop = log.scrollHeight;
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

function postDialog({ post, logs, metrics, comments = [] }) {
  const latest = metrics.at(-1);
  openDialog(h`
    <div class="row"><div class="grow"><h2 style="margin:0">${post.campaign_name}</h2>
      <span class="muted">${plat(post.platform)} · ${post.account_label} · ${KIND[post.kind] || post.kind}</span></div>
      ${statusChip(post)}<button data-act="closeDialog">Close</button></div>
    ${post.error ? h`<div class="note warn">${post.error}</div>` : ''}
    ${post.status === 'unconfirmed' ? h`<div class="card fields">
      <b>Did this post go out?</b>
      <span class="muted">Open the account and look. Retrying without checking could post it twice.</span>
      <form class="row" data-submit="resolvePost" data-id="${post.id}"><input class="grow" style="width:auto" name="postUrl" placeholder="Link to the post (optional)">
        <button class="primary">Yes, mark as published</button></form>
      <div><button data-act="markFailed" data-id="${post.id}">No, it did not post</button></div></div>` : ''}
    ${['failed', 'canceled', 'needs_login'].includes(post.status) ? h`<div class="card fields">
      <b>Did not go out? Two ways to finish it</b>
      <span class="muted">Press <b>Retry</b> to send just this one again${post.status === 'needs_login' ? ', after connecting the account again under Accounts' : ''}. Or post it yourself on ${platform(post.platform).name}, then paste the link here: it is marked as published and its numbers are collected with the rest.</span>
      <form class="row" data-submit="resolvePost" data-id="${post.id}"><input class="grow" style="width:auto" name="postUrl" type="url" placeholder="https://… link to the post you made by hand">
        <button>I posted it myself</button></form></div>` : ''}
    ${post.status === 'published' ? h`<div class="card fields">
      ${post.post_url ? h`<div class="row"><a class="grow truncate" href="${post.post_url}" target="_blank" rel="noopener">${post.post_url}</a>
          <button data-act="refreshPost" data-id="${post.id}">Refresh numbers</button></div>`
        : h`<form class="row" data-submit="resolvePost" data-id="${post.id}"><input class="grow" style="width:auto" name="postUrl" placeholder="Paste the post's link to track its analytics" required><button>Save link</button></form>`}
      ${latest ? h`<div class="row">${['views', 'likes', 'comments', 'shares', 'saves'].filter((k) => latest[k] != null).map((k) => h`<span><b>${num(latest[k])}</b> <span class="muted">${k}</span></span>`)}
        <span class="muted small right">read ${ago(latest.captured_at)}${latest.source === 'ai' ? ' by AI' : ''} · ${metrics.length} reading${metrics.length === 1 ? '' : 's'}</span></div>` : h`<span class="muted">No numbers read yet.</span>`}
    </div>` : ''}
    ${post.kind === 'image' && post.has_picture ? h`<div><h3>Picture</h3><img class="frame" src="/api/campaigns/${post.campaign_id}/picture" alt="The picture taken from the video"></div>` : ''}
    ${post.comments || comments.length ? h`<div><h3>Comments</h3>${commentList(post, comments)}</div>` : ''}
    <div><h3>Text used</h3>${post.title ? h`<div class="pre" style="margin-bottom:6px"><b>${post.title}</b></div>` : ''}<div class="pre">${post.caption || '(none)'}</div></div>
    <div><h3>Steps${post.ai_calls ? ` · ${post.ai_calls} AI assist call${post.ai_calls === 1 ? '' : 's'}` : ''}</h3>
      <div class="log">${logs.length ? logs.map((l) => h`<div class="${l.level}">${parseTime(l.at).toLocaleTimeString()}  ${l.message}</div>`) : 'Not started yet.'}</div></div>
    ${post.has_shot ? h`<div><h3>${post.status === 'dry_run_ok' ? 'What would have been posted' : 'Where it stopped'}</h3><img class="shot" src="/api/posts/${post.id}/shot?t=${Date.now()}" alt="${post.status === 'dry_run_ok' ? 'Screenshot of the page just before the final post button' : 'Screenshot of the browser when the upload stopped'}"></div>` : ''}
    <div class="row">${['failed', 'canceled', 'needs_login'].includes(post.status) ? h`<button class="primary" data-act="retryPost" data-id="${post.id}">Retry</button>` : postActions(post).s.includes('postDetail') ? '' : postActions(post)}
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
  hideSetup({ id }) { localStorage.setItem(`rp.setup.${id}`, 'done'); render(); },
  openCampaign({ id }) {
    state.queueFilter = 'all';
    state.campOpen.set(Number(id), true);
    render().then(() => document.querySelector(`[data-campaign="${id}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  },
  newCampaign() { state.newVideoId = null; state.fromDraft = null; location.hash = '#/new'; },
  campaignFor({ id }) { state.newVideoId = Number(id); state.fromDraft = null; location.hash = '#/new'; },
  // Fills the campaign's text from the chosen video again, replacing what was typed.
  videoText(_, el) {
    const form = el.closest('form');
    delete form.dataset.edited;
    delete form.dataset.filledFor;
    changes.campaignForm(null, form);
  },
  tickTargets(_, el) {
    const form = el.closest('form');
    const boxes = [...form.querySelectorAll('.target input[name=accountIds]:not(:disabled)')];
    const all = boxes.every((b) => b.checked);
    boxes.forEach((b) => { b.checked = !all; });
    changes.campaignForm(boxes[0] || null, form);
  },
  tickWarm(_, el) {
    const form = el.closest('form');
    const boxes = [...form.querySelectorAll('.target .warm input:not(:disabled)')];
    const all = boxes.length > 0 && boxes.every((b) => b.checked);
    boxes.forEach((b) => { b.checked = !all; });
    changes.campaignForm(boxes[0] || null, form);
  },
  async campaignRetry({ id, only }) {
    const { started } = await api('POST', `/campaigns/${id}/retry`, { only: only === 'failed' ? 'failed' : 'dry_run_ok' });
    toast(`${started} post${started === 1 ? '' : 's'} started.`);
    await refreshActiveCount();
    render();
  },
  async campaignCancel({ id }) { await api('POST', `/campaigns/${id}/cancel`); render(); },
  async refreshCampaign({ id }, el) {
    el.disabled = true;
    const { started } = await api('POST', `/campaigns/${id}/metrics`);
    toast(started ? `Collecting numbers for ${started} post${started === 1 ? '' : 's'}…` : 'No published post with a link to read yet.');
  },
  // drafts
  async generateDrafts({ count }, el) {
    el.disabled = true;
    await api('POST', `/projects/${pid()}/drafts/generate`, { count: Number(count) });
    toast(`Writing ${count === '1' ? 'a campaign' : `${count} campaigns`}. They appear under Drafts on the Campaigns page.`);
    state.queueFilter = 'all';
    if (state.route === 'campaigns') render();
    else location.hash = '#/campaigns';
  },
  async launchDraft({ id, dry }, el) {
    el.disabled = true;
    const { postIds } = await api('POST', `/drafts/${id}/launch`, { dryRun: !!dry });
    toast(`${dry ? 'Dry run' : 'Campaign'} started: ${postIds.length} post${postIds.length === 1 ? '' : 's'}.`);
    await refreshActiveCount();
    render();
  },
  editDraft({ id }) {
    state.fromDraft = state.data.drafts.drafts.find((x) => x.id === Number(id)) || null;
    state.newVideoId = state.fromDraft?.videoId || null;
    location.hash = '#/new';
  },
  async draftVideo({ id }) { await api('POST', `/drafts/${id}/video`); render(); },
  async removeDraft({ id }) { await api('DELETE', `/drafts/${id}`); render(); },
  removeDrafts() {
    openDialog(h`<h2 style="margin:0">Remove every draft?</h2>
      <p class="muted">The drafts of ${currentProject().name} are removed. Videos that were made for them stay in the library.</p>
      <div class="row"><button class="danger" data-act="removeDraftsNow">Remove all drafts</button><button data-act="closeDialog">Keep them</button></div>`);
  },
  async removeDraftsNow() { await api('DELETE', `/projects/${pid()}/drafts`); dialog.close(); render(); },

  // posts that were on an account before ReelPilot
  async importExisting({ id }, el) {
    el.disabled = true;
    await api('POST', `/accounts/${id}/import`);
    toast('Reading the posts already on this account. They appear at the bottom of Analytics.');
    render();
  },
  removeEarlier({ id, label }) {
    openDialog(h`<h2 style="margin:0">Remove the earlier posts of "${label}"?</h2>
      <p class="muted">They and their numbers leave ReelPilot's analytics. Nothing is deleted on the platform, and you can import them again from Accounts.</p>
      <div class="row"><button class="danger" data-act="removeEarlierNow" data-id="${id}">Remove from analytics</button><button data-act="closeDialog">Keep them</button></div>`);
  },
  async removeEarlierNow({ id }) { await api('DELETE', `/accounts/${id}/import`); dialog.close(); render(); },

  removeCampaign({ id, name }) {
    openDialog(h`<h2 style="margin:0">Remove "${name}"?</h2>
      <p class="muted">This removes the campaign, its posts and their numbers from ReelPilot. Nothing is deleted on the platforms: posts that went out stay up.</p>
      <div class="row"><button class="danger" data-act="removeCampaignNow" data-id="${id}">Remove campaign</button><button data-act="closeDialog">Keep it</button></div>`);
  },
  async removeCampaignNow({ id }) {
    await api('DELETE', `/campaigns/${id}`);
    dialog.close();
    await refreshActiveCount();
    render();
  },

  // projects
  async openProject({ id }) {
    state.projectId = Number(id);
    localStorage.setItem('rp.project', id);
    await refreshActiveCount();
    render();
  },
  renameProject({ id }) {
    const p = state.projects.find((x) => x.id === Number(id));
    openDialog(h`<h2 style="margin:0">Project settings</h2>
      <form class="fields" data-submit="saveProject" data-id="${id}">
        <label>Project name<input name="name" value="${p.name}" maxlength="60" required></label>
        <label>Video folder <span class="hint">where videos made for this project are saved; leave empty for the default</span>
          <input name="videoDir" value="${p.video_dir || ''}" placeholder="${p.videoFolder}" maxlength="1000"></label>
        <p class="muted small" style="margin:0">Pictures and music you put in this folder can be used in videos the assistant makes.</p>
        <h3 style="margin:6px 0 0">Video generator <span class="hint">optional</span></h3>
        <p class="muted small" style="margin:0">If this project has its own way of making videos (a game with a recording studio, a template renderer), name it here and new videos for ${p.name} are made by it. Without one, ReelPilot makes text-scene videos itself. The README explains the two commands a generator answers.</p>
        <label>Folder <span class="hint">where the generator lives, for example the project's repo</span>
          <input name="generatorDir" value="${p.generator_dir || ''}" placeholder="~/Code/my-game" maxlength="1000"></label>
        <label>Command <span class="hint">run in that folder; ReelPilot adds "describe" or "make"</span>
          <input name="generatorCommand" value="${p.generator_cmd || ''}" placeholder="node scripts/make-reel.mjs" maxlength="500"></label>
        <div class="note" id="generator-test" hidden></div>
        <div class="row"><button class="primary">Save</button><button type="button" data-act="testGenerator" data-id="${id}">Save and test the generator</button><button type="button" data-act="closeDialog">Cancel</button></div>
      </form>`);
  },
  // Saves what is typed and asks the generator what it makes, which shows whether it runs.
  async testGenerator({ id }, el) {
    const form = el.closest('form');
    const out = form.querySelector('#generator-test');
    out.hidden = false;
    out.className = 'note';
    out.textContent = 'Asking the generator what it makes…';
    try {
      await api('PATCH', `/projects/${id}`, Object.fromEntries(new FormData(form)));
      await loadProjects();
      const { generator, error } = await api('GET', `/projects/${id}/generator`);
      if (error) throw new Error(error);
      out.className = 'note ok';
      out.textContent = generator ? `It works: ${generator.name}. ${generator.about}` : 'Saved. This project has no generator.';
    } catch (err) {
      out.className = 'note warn';
      out.textContent = err.message;
    }
  },
  async deleteProject({ id, name }) {
    if (!confirm(`Delete the project "${name}"? Its accounts' saved sign-ins, its video list and its post history in ReelPilot are deleted. Nothing is deleted on any platform, and video files imported from folders stay where they are.`)) return;
    await api('DELETE', `/projects/${id}`);
    if (state.projectId === Number(id)) state.projectId = null;
    await loadProjects();
    await refreshActiveCount();
    render();
  },

  // accounts
  async reconnect({ id, label }) {
    if (!confirm(`Forget the saved sign-in for "${label}" and sign in again? Only ReelPilot's saved browser for this one account is cleared. Nothing changes on the platform or in your other accounts.`)) return;
    await api('POST', `/accounts/${id}/reconnect`);
    if (dialog.open) dialog.close();
    toast('A fresh Chrome window is opening. Sign in with the right account; it closes by itself when you are in.');
    render();
  },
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
    const a = state.data.flatMap((p) => p.accountList).find((x) => x.id === Number(id));
    openDialog(h`<h2 style="margin:0">Edit ${platform(a.platform).name} account</h2>
      <form class="fields" data-submit="saveAccount" data-id="${a.id}">
        <label>Name<input name="label" value="${a.label}" maxlength="80" required></label>
        <label>Handle <span class="hint">used to find your newest post after uploading</span><input name="handle" value="${a.handle || ''}" maxlength="80"></label>
        <label>Start page <span class="hint">optional https:// address to compose from</span><input name="startUrl" value="${a.start_url || ''}" maxlength="500"></label>
        <div class="row"><button class="primary">Save</button><button type="button" data-act="closeDialog">Cancel</button></div>
      </form>
      ${a.status === 'connected' ? h`<p class="muted small" style="margin:0">Signed in to ${platform(a.platform).name} with the wrong login? <button class="link" data-act="reconnect" data-id="${a.id}" data-label="${a.label}">Sign in again</button> clears the saved sign-in for this one account only.</p>` : ''}`);
  },
  async removeAccount({ id, label }) {
    if (!confirm(`Remove "${label}"? Its saved sign-in and its posts' history in ReelPilot are deleted. Nothing is deleted on the platform.`)) return;
    await api('DELETE', `/accounts/${id}`);
    render();
  },

  // library
  async editVideo({ id }) {
    const video = (Array.isArray(state.data) ? state.data : []).find((v) => v.id === Number(id))
      || (await api('GET', `/projects/${pid()}/videos`)).videos.find((v) => v.id === Number(id));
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
  async postComments({ id }) { commentsDialog(await api('GET', `/posts/${id}/comments`)); },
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

  // settings
  stopServer() {
    openDialog(h`<h2 style="margin:0">Stop ReelPilot?</h2>
      <p class="muted">Posts that are going out right now are interrupted and end as "Check needed". Start ReelPilot again from the desktop icon or the start file.</p>
      <div class="row"><button class="danger" data-act="stopServerNow">Stop ReelPilot</button><button data-act="closeDialog">Keep it running</button></div>`);
  },
  async stopServerNow() {
    await api('POST', '/shutdown');
    events?.close();
    document.body.innerHTML = '<main style="display:grid;place-items:center;min-height:100vh;text-align:center"><div><h1>ReelPilot is stopped</h1><p class="muted">Start it again from the desktop icon or the start file, then reload this page.</p></div></main>';
  },
  async removeKey({ id, label }) {
    if (!confirm(`Remove the saved key "${label}"?`)) return;
    state.user = (await api('DELETE', `/settings/keys/${id}`)).user;
    render();
  },
  async useKey({ id }) {
    state.user = (await api('PATCH', `/settings/keys/${id}`, { active: true })).user;
    localStorage.removeItem('rp.chat.key');
    localStorage.removeItem('rp.chat.model');
    toast('This key is now the one in use.');
    render();
  },

  // assistant
  previewVideo({ id, title }) {
    openDialog(h`<div class="row"><h2 class="grow truncate" style="margin:0">${title}</h2><button data-act="closeDialog">Close</button></div>
      <video class="player" src="/api/videos/${id}/file" controls autoplay playsinline></video>`);
  },
  suggest({ text }) {
    const box = $('.chat-form textarea');
    box.value = text;
    box.focus();
  },
  newChat() {
    state.chatId = null;
    state.chatLive = '';
    localStorage.removeItem(`rp.chat.${pid()}`);
    if (state.data) state.data.chat = null;
    $('#chat-log').innerHTML = chatLog(null).s;
    chatControls(null);
    $('.chat-form textarea').focus();
  },
  async stopChat() {
    if (state.chatId) await api('POST', `/chats/${state.chatId}/stop`);
    refreshChat();
  },
  async approveChat({ approve }, el) {
    el.closest('.row').querySelectorAll('button').forEach((b) => { b.disabled = true; });
    await api('POST', `/chats/${state.chatId}/approval`, { approve: !!approve }).finally(refreshChat);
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
  async addAccount(data, form) {
    const label = data.label.trim() || `${form.dataset.name} ${platform(data.platform).name}`;
    await api('POST', `/projects/${form.dataset.project}/accounts`, { ...data, label, importExisting: !!data.importExisting });
    render();
  },
  async saveProject(data, form) { await api('PATCH', `/projects/${form.dataset.id}`, data); await loadProjects(); dialog.close(); render(); },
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
  async startCampaign(data, form) {
    const targets = [...form.querySelectorAll('.target')]
      .filter((row) => row.querySelector('input[type=checkbox]').checked)
      .map((row) => ({ accountId: Number(row.querySelector('input[type=checkbox]').value), kind: row.querySelector('select').value, warmup: !!row.querySelector('.warm input')?.checked }));
    const { postIds } = await api('POST', `/projects/${pid()}/campaigns`, {
      name: data.name,
      videoId: data.content === 'video' ? Number(data.videoId) : null,
      title: data.title, description: data.description, hashtags: data.hashtags,
      pictureAt: targets.some((t) => t.kind === 'image') ? Number(data.pictureAt) : null,
      targets,
      warmupMinutes: targets.some((t) => t.warmup) ? Number(data.warmupMinutes) || 3 : 0,
      warmupLikes: !!data.warmupLikes,
      warmupComments: targets.some((t) => t.warmup) ? Number(data.warmupComments) || 0 : 0,
      commentLines: data.commentLines || '',
      dryRun: !!data.dryRun,
      scheduledAt: data.scheduledAt ? new Date(data.scheduledAt).toISOString() : null,
      draftId: state.fromDraft?.id || null,
    });
    toast(`Campaign started: ${postIds.length} post${postIds.length === 1 ? '' : 's'}.`);
    state.newVideoId = null;
    state.fromDraft = null;
    await refreshActiveCount();
    location.hash = '#/campaigns';
  },
  async resolvePost(data, form) {
    await api('PATCH', `/posts/${form.dataset.id}`, { status: 'published', postUrl: data.postUrl });
    actions.postDetail({ id: form.dataset.id });
  },
  async saveAi(data) {
    state.user = (await api('PUT', '/settings/ai', { enabled: !!data.enabled })).user;
    toast('Saved.');
    render();
  },
  async addKey(data, form) {
    const button = $('button', form);
    button.disabled = true;
    button.textContent = 'Checking the key…';
    try {
      state.user = (await api('POST', '/settings/keys', data)).user;
      toast('Key saved.');
    } finally {
      render();
    }
  },
  async sendChat(data, form) {
    const text = data.text.trim();
    if (!text) return;
    if (!state.chatId) {
      const created = await api('POST', `/projects/${pid()}/chats`);
      state.chatId = created.chat.id;
      localStorage.setItem(`rp.chat.${pid()}`, state.chatId);
    }
    if (data.keyId) localStorage.setItem('rp.chat.key', data.keyId);
    localStorage.setItem('rp.chat.model', data.model);
    state.chatLive = '';
    const reply = await api('POST', `/chats/${state.chatId}/messages`, { text, keyId: data.keyId ? Number(data.keyId) : null, model: data.model });
    form.querySelector('textarea').value = '';
    if (state.data) state.data.chat = reply;
    const log = $('#chat-log');
    log.innerHTML = chatLog(reply).s;
    log.scrollTop = log.scrollHeight;
    chatControls(reply.chat);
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
  async keyModel(el) {
    await api('PATCH', `/settings/keys/${el.dataset.id}`, { model: el.value });
    toast('Model saved for this key.');
  },
  // Picking another key on Home also picks the model saved with it.
  chatKey(el) {
    const model = el.selectedOptions[0]?.dataset.model;
    const select = el.form.querySelector('[name=model]');
    if (model && [...select.options].some((o) => o.value === model)) select.value = model;
  },
  chatModel() {},
  openChat(el) {
    state.chatId = Number(el.value);
    localStorage.setItem(`rp.chat.${pid()}`, state.chatId);
    render();
  },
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
  async analyticsEvery(el) {
    await api('PUT', '/settings/analytics', { everyHours: Number(el.value) });
    toast(Number(el.value) ? 'Analytics schedule saved.' : 'Automatic analytics turned off.');
    render();
  },
  // Keeps the new-campaign form consistent: which formats each account can take,
  // the text that comes with the chosen video, the picture preview and the summary.
  campaignForm(el, form) {
    const field = (name) => form.querySelector(`[name="${name}"]`);
    const mode = form.querySelector('[name=content]:checked').value;
    const video = mode === 'video' ? state.data.videos.find((v) => v.id === Number(form.querySelector('[name=videoId]:checked')?.value)) : null;
    $('#video-pick').hidden = mode !== 'video';
    $('#video-text').hidden = !video;

    // The video's saved text comes along until something is typed.
    if (el && ['title', 'description', 'hashtags'].includes(el.name)) form.dataset.edited = '1';
    if (video && !form.dataset.edited && form.dataset.filledFor !== String(video.id)) {
      field('title').value = video.title || '';
      field('description').value = video.description || '';
      field('hashtags').value = video.hashtags || '';
      form.dataset.filledFor = String(video.id);
    }
    if (video && form.dataset.pictureFor !== String(video.id)) {
      field('pictureAt').value = Math.min(1, (video.duration || 2) / 2);
      if (video.duration) field('pictureAt').max = Math.floor(video.duration * 2) / 2;
      form.dataset.pictureFor = String(video.id);
    }

    const reset = !el || el.name === 'content';
    const sent = {};
    let warming = 0;
    for (const row of form.querySelectorAll('.target')) {
      const box = row.querySelector('input[type=checkbox]');
      const select = row.querySelector('select');
      const allowed = row.dataset.kinds.split(',').filter((k) => (video ? true : k === 'text'));
      const usable = row.dataset.connected === '1' && allowed.length > 0;
      for (const option of select.options) option.disabled = !allowed.includes(option.value);
      if (reset || !allowed.includes(select.value)) select.value = allowed[0] || select.value;
      if (reset) box.checked = usable;
      if (!usable) box.checked = false;
      box.disabled = !usable;
      select.disabled = !box.checked;
      const warm = row.querySelector('.warm input');
      if (warm) {
        warm.disabled = !box.checked;
        if (!box.checked) warm.checked = false;
        if (warm.checked) warming += 1;
      }
      row.querySelector('.why').textContent = row.dataset.connected !== '1' ? ' · connect it first' : allowed.length ? '' : ' · takes no text-only posts';
      if (box.checked) sent[select.value] = (sent[select.value] || 0) + 1;
    }

    const row = $('#picture-row');
    row.hidden = !sent.image;
    if (sent.image && video) {
      const src = `/api/videos/${video.id}/frame?t=${Number(field('pictureAt').value) || 0}`;
      if ($('#picture-preview').getAttribute('src') !== src) $('#picture-preview').src = src;
    }

    const total = Object.values(sent).reduce((n, v) => n + v, 0);
    const parts = Object.entries(sent).map(([k, n]) => `${KIND[k]} to ${n} account${n === 1 ? '' : 's'}`);
    $('#warmup-row').hidden = !warming;
    const comments = warming ? Number(field('warmupComments').value) || 0 : 0;
    $('#comment-lines').hidden = !comments;
    if (warming) parts.push(`${Number(field('warmupMinutes').value) || 3} min warm-up on ${warming}${comments ? ` with up to ${comments} comment${comments === 1 ? '' : 's'} each` : ''}`);
    $('#compose-summary').textContent = total ? parts.join(' · ') : 'Pick at least one account.';
    const go = $('#compose-go');
    go.disabled = !total;
    go.textContent = field('dryRun').checked ? 'Start dry run' : field('scheduledAt').value ? 'Schedule campaign' : 'Start campaign';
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

// Enter sends a chat message; Shift+Enter makes a new line.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.target.matches?.('.chat-form textarea')) {
    e.preventDefault();
    if (!$('#chat-send').disabled) e.target.form.requestSubmit();
  }
});

// Remember which campaigns are open, so live updates do not fold them back.
document.addEventListener('toggle', (e) => {
  const id = Number(e.target.dataset?.campaign);
  if (id) state.campOpen.set(id, e.target.open);
}, true);

// The account menu closes when you click anywhere else.
document.addEventListener('click', (e) => {
  const menu = $('.menu[open]');
  if (menu && (!e.target.closest('.menu') || e.target.closest('.pop a, .pop button'))) menu.removeAttribute('open');
});

// A new page starts at its top, not where the last one was scrolled to.
window.addEventListener('hashchange', () => { readRoute(); if (state.route !== 'new') state.fromDraft = null; window.scrollTo(0, 0); render(); });

start().catch((err) => { app.textContent = `ReelPilot could not start: ${err.message}`; });
