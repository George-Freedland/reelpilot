import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.resolve(process.env.REELPILOT_DATA || path.join(ROOT, 'data'));
export const PORT = Number(process.env.PORT || 4747);
// Local only: the server never listens on a public interface.
export const HOST = '127.0.0.1';
export const BASE_URL = `http://${HOST}:${PORT}`;

export const DIRS = {
  media: path.join(DATA_DIR, 'media'),
  thumbs: path.join(DATA_DIR, 'thumbs'),
  profiles: path.join(DATA_DIR, 'profiles'),
  shots: path.join(DATA_DIR, 'shots'),
  // Pictures taken from a video for picture posts (one per campaign).
  pictures: path.join(DATA_DIR, 'pictures'),
  // Default home of videos made by the assistant (one folder per project).
  generated: path.join(DATA_DIR, 'generated'),
};

for (const dir of [DATA_DIR, ...Object.values(DIRS)]) fs.mkdirSync(dir, { recursive: true });

const flag = (name, fallback) => {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(v.toLowerCase());
};

export const OPTIONS = {
  // How many accounts may have a browser working at the same time.
  concurrency: Math.max(1, Number(process.env.REELPILOT_CONCURRENCY || 2)),
  // Pause between two posts on the same account, in seconds.
  spacingSeconds: Math.max(0, Number(process.env.REELPILOT_SPACING ?? 20)),
  // Posting shows the browser by default so you can watch and step in.
  headlessUploads: flag('REELPILOT_HEADLESS', false),
  // Analytics reads run without a window by default.
  headlessMetrics: flag('REELPILOT_HEADLESS_METRICS', true),
  chromePath: process.env.CHROME_PATH || '',
  // The built-in fake platform used by the tests and for trying the app safely.
  sandbox: flag('REELPILOT_SANDBOX', true),
  // Tests only: path of a module whose default export answers in place of the
  // model, so the assistant can be exercised without an API key.
  aiStandIn: process.env.REELPILOT_AI_STANDIN || '',
};
