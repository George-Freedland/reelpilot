import express from 'express';
import path from 'node:path';
import { ROOT, HOST, PORT, BASE_URL, OPTIONS, DATA_DIR } from './config.js';
import { guard, authRouter, HttpError } from './auth.js';
import { api } from './api.js';
import { sandboxSite } from './sandbox-site.js';
import { startWorker } from './worker.js';
import { closeAll } from './browser/manager.js';

const app = express();
app.disable('x-powered-by');

app.use('/api', guard, express.json({ limit: '2mb' }));
app.use('/api/auth', authRouter);
app.use('/api', api);
app.use('/api', (req, res) => res.status(404).json({ error: 'No such endpoint.' }));

// The tab that names the account in each sign-in window (see worker.connectAccount).
app.get('/account-window', (req, res) => {
  const esc = (v) => String(v || '').slice(0, 120).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const name = esc(req.query.name) || 'this account';
  res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${name} \u2190 this window</title>
<style>body{font:17px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#0f1117;color:#e8eaf0;text-align:center}
h1{font-size:40px;margin:0 0 8px}p{color:#98a1b3;max-width:520px;margin:6px auto}</style></head>
<body><div><p>This Chrome window is only for</p><h1>${name}</h1>
<p>Sign in to ${esc(req.query.platform) || 'the platform'} on the other tab with the account that belongs here. The window closes by itself once you are in.</p></div></body></html>`);
});

if (OPTIONS.sandbox) app.use('/sandbox', sandboxSite);

app.use(express.static(path.join(ROOT, 'public')));
app.get(/^\/(?!api|sandbox).*/, (req, res) => res.sendFile(path.join(ROOT, 'public', 'index.html')));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err instanceof HttpError ? err.status : err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong on the server. See the terminal for details.' : err.message });
});

const server = app.listen(PORT, HOST, () => {
  console.log(`ReelPilot is running at ${BASE_URL}`);
  console.log(`Data folder: ${DATA_DIR}`);
  startWorker();
});

async function shutdown() {
  server.close();
  await closeAll();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
