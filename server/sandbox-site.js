import express from 'express';
import { all, get, run } from './db.js';

// The pretend social network behind the "Sandbox" platform. It is deliberately
// a little awkward in the same ways real sites are: the file input is hidden,
// the caption is a rich-text box, and Publish stays disabled until the upload
// "finishes".

export const sandboxSite = express.Router();
sandboxSite.use(express.urlencoded({ extended: false }));
sandboxSite.use(express.json());

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function me(req) {
  const m = /(?:^|;\s*)sandbox_session=([^;]+)/.exec(req.headers.cookie || '');
  return m ? decodeURIComponent(m[1]) : null;
}

const page = (title, body, user) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(title)} · Sandbox</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body { font: 15px/1.5 system-ui, sans-serif; margin: 0; background: #f8fafc; color: #0f172a; }
  header { display: flex; gap: 16px; align-items: center; padding: 12px 24px; background: #0f172a; color: #fff; }
  header a { color: #cbd5e1; text-decoration: none; } header b { margin-right: auto; }
  main { max-width: 560px; margin: 32px auto; padding: 0 16px; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; margin-bottom: 16px; }
  input[type=text], .box { width: 100%; box-sizing: border-box; padding: 10px; border: 1px solid #cbd5e1; border-radius: 8px; font: inherit; margin: 6px 0 14px; }
  .box { min-height: 90px; white-space: pre-wrap; }
  button { font: inherit; padding: 9px 16px; border-radius: 8px; border: 0; background: #4f46e5; color: #fff; cursor: pointer; }
  button:disabled { background: #cbd5e1; cursor: default; }
  button.on { background: #e11d48; }
  .reel { height: 86vh; display: flex; flex-direction: column; justify-content: flex-end; scroll-snap-align: start; }
  .muted { color: #64748b; }
</style></head><body>
<header><b>Sandbox</b>${user ? `<a href="/sandbox/">Home</a><a href="/sandbox/feed">Feed</a><a href="/sandbox/upload">Upload</a><span data-test="me">@${esc(user)}</span>` : ''}</header>
<main>${body}</main></body></html>`;

function stats(post) {
  // Numbers grow with the post's age so analytics has something to chart.
  const age = Math.max(0, (Date.now() - new Date(post.created_at).getTime()) / 1000);
  const views = Math.floor(12 + age * (0.6 + (post.id % 5) * 0.25));
  return {
    views,
    likes: post.likes + Math.floor(views * 0.08),
    comments: Math.floor(views * 0.015),
    shares: Math.floor(views * 0.006),
  };
}

const statLine = (s) => `${s.views.toLocaleString('en-US')} views · ${s.likes.toLocaleString('en-US')} likes · ${s.comments} comments · ${s.shares} shares`;

sandboxSite.get('/login', (req, res) => {
  res.send(page('Sign in', `<div class="card"><h2>Sign in to Sandbox</h2>
    <form method="post" action="/sandbox/login">
      <label>Pick any handle<input type="text" name="handle" placeholder="yourname" required pattern="[A-Za-z0-9_.]{2,30}"></label>
      <button type="submit">Sign in</button>
    </form></div>`));
});

sandboxSite.post('/login', (req, res) => {
  const handle = String(req.body.handle || '').replace(/[^\w.]/g, '').slice(0, 30);
  if (!handle) return res.redirect('/sandbox/login');
  res.setHeader('Set-Cookie', `sandbox_session=${encodeURIComponent(handle)}; Path=/; Max-Age=31536000; SameSite=Lax`);
  res.redirect('/sandbox/');
});

sandboxSite.get('/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'sandbox_session=; Path=/; Max-Age=0');
  res.redirect('/sandbox/login');
});

sandboxSite.use((req, res, next) => (me(req) ? next() : res.redirect('/sandbox/login')));

sandboxSite.get('/', (req, res) => {
  const posts = all('SELECT * FROM sandbox_posts WHERE handle = ? ORDER BY id DESC LIMIT 50', me(req));
  res.send(page('Home', `<h2>Your posts</h2>${posts.map((p) => `<div class="card">
      <article><a href="/sandbox/p/${p.id}" title="${p.file_name ? (/\.(jpe?g|png|webp)$/i.test(p.file_name) ? 'image' : 'video') : 'text'}"><b>${esc(p.title || p.file_name || p.caption.slice(0, 60))}</b></a>
      <time datetime="${esc(p.created_at)}"></time></article>
      <div class="muted">${statLine(stats(p))}</div></div>`).join('') || '<p class="muted">Nothing posted yet.</p>'}
    <p><a href="/sandbox/logout">Sign out</a></p>`, me(req)));
});

sandboxSite.get('/upload', (req, res) => {
  res.send(page('Upload', `<div class="card"><h2>Upload a video</h2>
    <button type="button" id="pick">Select video</button>
    <input type="file" accept="video/*,image/*" id="file" hidden>
    <p class="muted" data-test="status" id="status">No file selected</p>
    <label>Title<input type="text" name="title" maxlength="100"></label>
    <label>Caption</label>
    <div class="box" data-test="caption" contenteditable="true" role="textbox"></div>
    <button type="button" data-test="publish" id="publish">Publish</button>
    <p id="done"></p></div>
    <script>
      const file = document.getElementById('file'), status = document.getElementById('status'), publish = document.getElementById('publish');
      document.getElementById('pick').onclick = () => file.click();
      file.onchange = () => {
        if (!file.files[0]) return;
        status.textContent = 'Uploading 0%';
        publish.disabled = true;
        let pct = 0;
        const t = setInterval(() => {
          pct += 20;
          status.textContent = pct >= 100 ? 'Uploaded · ' + file.files[0].name : 'Uploading ' + pct + '%';
          if (pct >= 100) { clearInterval(t); publish.disabled = false; }
        }, 300);
      };
      publish.onclick = async () => {
        publish.disabled = true;
        const res = await fetch('/sandbox/posts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          title: document.querySelector('input[name=title]').value,
          caption: document.querySelector('[data-test=caption]').innerText,
          fileName: file.files[0] ? file.files[0].name : '', fileSize: file.files[0] ? file.files[0].size : 0,
        }) });
        const { id } = await res.json();
        setTimeout(() => {
          document.getElementById('done').innerHTML = 'Published. <a data-test="post-link" href="/sandbox/p/' + id + '">View post</a>';
        }, 800);
      };
    </script>`, me(req)));
});

sandboxSite.post('/posts', (req, res) => {
  const { title = '', caption = '', fileName = '', fileSize = 0 } = req.body || {};
  if (!fileName && !String(caption).trim() && !String(title).trim()) return res.status(400).json({ error: 'Nothing to post' });
  const { lastInsertRowid } = run(
    'INSERT INTO sandbox_posts (handle, title, caption, file_name, file_size) VALUES (?, ?, ?, ?, ?)',
    me(req), String(title).slice(0, 100), String(caption).slice(0, 2200), String(fileName).slice(0, 200), Number(fileSize) || 0,
  );
  res.json({ id: Number(lastInsertRowid) });
});

// What the pretend viewers say, in turn; the second one checks that markup is shown as text.
const REMARKS = ['This made my day', 'Is this <b>real</b>? & how?', 'Saving this for later', 'More of these please', 'The ending got me'];

sandboxSite.get('/p/:id', (req, res) => {
  const post = get('SELECT * FROM sandbox_posts WHERE id = ?', req.params.id);
  if (!post) return res.status(404).send(page('Not found', '<p>No such post.</p>', me(req)));
  res.send(page(post.title || 'Post', `<div class="card">
    <h2>${esc(post.title || post.file_name)}</h2>
    <p class="muted">@${esc(post.handle)} · ${esc(post.file_name)} (${(post.file_size / 1e6).toFixed(1)} MB)</p>
    <p data-test="caption" style="white-space:pre-wrap">${esc(post.caption)}</p>
    <p data-test="stats"><b>${statLine(stats(post))}</b></p></div>
    <div class="card"><h3>Comments</h3>${Array.from({ length: Math.min(stats(post).comments, 60) }, (_, i) => `<div data-comment="${post.id}-${i}" data-likes="${i % 4}">
      <b>@viewer${i + 1}</b> <time datetime="${esc(post.created_at)}"></time><p>${esc(REMARKS[i % REMARKS.length])}</p></div>`).join('')}</div>`, me(req)));
});

// Comments left on the pretend feed, kept only while the app runs.
const feedComments = [];
sandboxSite.post('/feed/comments', (req, res) => {
  const text = String(req.body?.text || '').slice(0, 300);
  if (!me(req) || !text) return res.status(400).json({ error: 'Sign in and write something.' });
  feedComments.push({ handle: me(req), reel: String(req.body.reel ?? ''), clip: String(req.body.clip || '').slice(0, 200), text });
  if (feedComments.length > 500) feedComments.shift();
  res.json({ ok: true });
});
sandboxSite.get('/feed/comments', (req, res) => res.json({ comments: feedComments.filter((c) => c.handle === me(req)) }));

sandboxSite.get('/feed', (req, res) => {
  const names = ['latte art in 20 seconds', 'my desk setup', 'three chords, one song', 'sunrise run', 'how I plan a week', 'tiny apartment tour', 'the fastest pasta', 'studio day', 'street food crawl', 'one-minute stretch'];
  const reels = Array.from({ length: 40 }, (_, i) => `<div class="card reel" data-reel="${i}">
      <h3>${names[i % names.length]}</h3><p class="muted">@creator${i + 1}</p>
      <div><button type="button" data-test="like">Like</button>
        <input data-test="comment-box" placeholder="Add a comment" maxlength="300"><button type="button" data-test="comment-send">Post</button></div>
      <div class="muted" data-test="comments"></div></div>`).join('');
  res.send(page('Feed', `<div id="feed">${reels}</div>
    <script>
      let at = 0;
      const reels = [...document.querySelectorAll('.reel')];
      addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        at = Math.max(0, Math.min(reels.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)));
        reels[at].scrollIntoView({ block: 'center' });
      });
      document.getElementById('feed').onclick = (e) => {
        if (e.target.dataset.test === 'like') { e.target.classList.toggle('on'); e.target.textContent = e.target.classList.contains('on') ? 'Liked' : 'Like'; }
        if (e.target.dataset.test === 'comment-send') send(e.target.closest('.reel'));
      };
      document.getElementById('feed').onkeydown = (e) => {
        if (e.key === 'Enter' && e.target.dataset.test === 'comment-box') send(e.target.closest('.reel'));
      };
      function send(reel) {
        const box = reel.querySelector('[data-test="comment-box"]');
        const text = box.value.trim();
        if (!text) return;
        box.value = '';
        reel.querySelector('[data-test="comments"]').append(text, document.createElement('br'));
        fetch('/sandbox/feed/comments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reel: reel.dataset.reel, clip: reel.querySelector('h3').textContent, text }) });
      }
    </script>`, me(req)));
});
