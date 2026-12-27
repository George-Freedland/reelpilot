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
