import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { DIRS } from './config.js';

const exec = promisify(execFile);

export const VIDEO_EXTENSIONS = ['.mp4', '.mov', '.m4v', '.webm'];
export const isVideoFile = (name) => VIDEO_EXTENSIONS.includes(path.extname(name).toLowerCase());

/** Reads duration and frame size with ffprobe. Returns nulls when ffprobe is not installed. */
export async function probe(file) {
  const info = { duration: null, width: null, height: null, size: fs.statSync(file).size };
  try {
    const { stdout } = await exec('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height:stream_side_data=rotation:format=duration',
      '-of', 'json', file,
    ]);
    const data = JSON.parse(stdout);
    const stream = data.streams?.[0] || {};
    const rotation = Math.abs(Number(stream.side_data_list?.[0]?.rotation || 0));
    const turned = rotation === 90 || rotation === 270;
    info.width = (turned ? stream.height : stream.width) || null;
    info.height = (turned ? stream.width : stream.height) || null;
    info.duration = Number(data.format?.duration) || null;
  } catch { /* ffprobe missing or unreadable file: metadata stays empty */ }
  return info;
}

export const thumbPath = (videoId) => path.join(DIRS.thumbs, `${videoId}.jpg`);

export async function makeThumb(file, videoId, duration) {
  try {
    await exec('ffmpeg', [
      '-y', '-v', 'error', '-ss', String(Math.min(1, (duration || 2) / 2)), '-i', file,
      '-frames:v', '1', '-vf', 'scale=360:-2', thumbPath(videoId),
    ]);
    return fs.existsSync(thumbPath(videoId));
  } catch {
    return false;
  }
}

export const picturePath = (campaignId) => path.join(DIRS.pictures, `campaign-${campaignId}.jpg`);

/** Saves one full-size frame of a video as a JPEG. `width` scales it down (for previews). */
export async function makePicture(file, at, out, width = 0) {
  try {
    await exec('ffmpeg', [
      '-y', '-v', 'error', '-ss', String(Math.max(0, Number(at) || 0)), '-i', file,
      '-frames:v', '1', '-q:v', '2', ...(width ? ['-vf', `scale=${width}:-2`] : []), out,
    ]);
    return fs.existsSync(out) && fs.statSync(out).size > 0;
  } catch {
    return false;
  }
}

/**
 * Reads a Markdown caption sheet of the shape used in marketing/shorts/shorts.md:
 *
 *   ## 1. `01-clip.mp4`
 *   **Title:** ...
 *   **Description:**
 *   ...
 *   **Hashtags:** #a #b
 *
 * @returns {Record<string, {title?: string, description?: string, hashtags?: string}>} keyed by file name
 */
export function parseCaptionSheet(markdown) {
  const out = {};
  const sections = String(markdown).split(/^#{1,6}\s+/m).slice(1);
  for (const section of sections) {
    const [heading, ...rest] = section.split('\n');
    const file = /`([^`]+\.(?:mp4|mov|m4v|webm))`/i.exec(heading)?.[1]
      || /([\w .()-]+\.(?:mp4|mov|m4v|webm))/i.exec(heading)?.[1];
    if (!file) continue;
    const body = rest.join('\n').split(/^---\s*$/m)[0];
    const field = (name) => {
      const m = new RegExp(`\\*\\*${name}:?\\*\\*:?[ \\t]*([\\s\\S]*?)(?=\\n\\*\\*[A-Z][\\w ]*:?\\*\\*|$)`, 'i').exec(body);
      return m ? m[1].trim() : undefined;
    };
    out[path.basename(file.trim())] = {
      title: field('Title'),
      description: field('Description') ?? field('Caption'),
      hashtags: field('Hashtags') ?? field('Tags'),
    };
  }
  return out;
}

/** Looks for captions next to the videos: a Markdown sheet, or `<name>.json` / `<name>.txt` per file. */
export function readSidecars(dir, fileNames) {
  const meta = {};
  for (const entry of fs.readdirSync(dir)) {
    if (path.extname(entry).toLowerCase() === '.md') {
      Object.assign(meta, parseCaptionSheet(fs.readFileSync(path.join(dir, entry), 'utf8')));
    }
  }
  for (const name of fileNames) {
    const stem = path.join(dir, name.replace(/\.[^.]+$/, ''));
    if (fs.existsSync(`${stem}.json`)) {
      try {
        const j = JSON.parse(fs.readFileSync(`${stem}.json`, 'utf8'));
        meta[name] = {
          title: j.title,
          description: j.description ?? j.caption,
          hashtags: Array.isArray(j.hashtags) ? j.hashtags.join(' ') : j.hashtags,
        };
      } catch { /* ignore a broken sidecar */ }
    } else if (fs.existsSync(`${stem}.txt`)) {
      const [first, ...others] = fs.readFileSync(`${stem}.txt`, 'utf8').trim().split('\n');
      const text = others.join('\n').trim();
      const tags = (text.match(/#[\p{L}\p{N}_]+/gu) || []).join(' ');
      meta[name] = { title: first.trim(), description: text.replace(/#[\p{L}\p{N}_]+/gu, '').trim(), hashtags: tags };
    }
  }
  return meta;
}
