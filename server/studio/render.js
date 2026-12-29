import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { findChrome, startChrome, quitChrome } from '../browser/manager.js';

// Turns a storyboard (a list of text scenes) into an MP4.
// The scenes are one HTML page whose look at any moment is a pure function of
// time, so Chrome is asked for one still per frame and ffmpeg joins them. That
// needs nothing beyond what ReelPilot already uses: Chrome and ffmpeg.

export const FORMATS = {
  vertical: { width: 1080, height: 1920 },
  square: { width: 1080, height: 1080 },
  landscape: { width: 1920, height: 1080 },
};
export const ANIMATIONS = ['rise', 'fade', 'zoom', 'slide'];
export const FONTS = {
  sans: '-apple-system, "SF Pro Display", "Inter", "Segoe UI", "Helvetica Neue", Arial, sans-serif',
  rounded: '"SF Pro Rounded", "Arial Rounded MT Bold", "Nunito", -apple-system, system-ui, sans-serif',
  serif: '"New York", "Iowan Old Style", "Palatino Linotype", Georgia, serif',
  mono: '"SF Mono", ui-monospace, Menlo, Consolas, monospace',
};
export const DEFAULT_STYLE = { background: '#0b3d2e', background2: '#06231a', text: '#ffffff', accent: '#c6f432', font: 'sans', brand: '' };

const FPS = 30;
const LIMITS = { scenes: 24, seconds: 120, sceneMin: 1, sceneMax: 12 };
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const AUDIO_TYPES = ['.mp3', '.m4a', '.wav', '.aac', '.ogg'];

const text = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const hex = (v, fallback) => (/^#[0-9a-f]{6}$/i.test(String(v || '')) ? String(v) : fallback);

/** Cleans a style object; anything missing or malformed falls back to `base`. */
export function normalizeStyle(input = {}, base = DEFAULT_STYLE) {
  const background = hex(input.background, base.background);
  return {
    background,
    background2: hex(input.background2, input.background ? shade(background, -0.42) : base.background2),
    text: hex(input.text, base.text),
    accent: hex(input.accent, base.accent),
    font: FONTS[input.font] ? input.font : base.font,
    brand: text(input.brand ?? base.brand, 40),
  };
}

function shade(color, amount) {
  const n = parseInt(color.slice(1), 16);
  const mix = (c) => Math.round(amount < 0 ? c * (1 + amount) : c + (255 - c) * amount);
  return `#${[n >> 16, (n >> 8) & 255, n & 255].map((c) => mix(c).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * A file named in a storyboard must sit inside the project's video folder.
 * The name comes from a model, so it is resolved and checked, not trusted.
 */
function assetPath(assetsDir, name, kinds, what) {
  if (!assetsDir) throw new Error(`${what} are not available here.`);
  const root = fs.realpathSync(assetsDir);
  const target = path.resolve(root, String(name));
  if (!fs.existsSync(target)) throw new Error(`${what}: "${name}" was not found in the project's video folder (${root}).`);
  const real = fs.realpathSync(target);
  const rel = path.relative(root, real);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${what}: "${name}" is outside the project's video folder.`);
  if (!kinds.includes(path.extname(real).toLowerCase())) throw new Error(`${what}: "${name}" must be one of ${kinds.join(', ')}.`);
  if (fs.statSync(real).size > 20 * 1024 * 1024) throw new Error(`${what}: "${name}" is larger than 20 MB.`);
  return real;
}

/**
 * Validates a storyboard and fills in defaults. Throws an Error whose message
 * says what to fix, which is handed back to whoever wrote the storyboard.
 */
export function normalizeStoryboard(input, { style: baseStyle, assetsDir } = {}) {
  if (!input || typeof input !== 'object') throw new Error('The storyboard must be an object.');
  const format = FORMATS[input.format] ? input.format : 'vertical';
  if (!Array.isArray(input.scenes) || !input.scenes.length) throw new Error('The storyboard needs at least one scene.');
  if (input.scenes.length > LIMITS.scenes) throw new Error(`At most ${LIMITS.scenes} scenes.`);

  const scenes = input.scenes.map((raw, i) => {
    const scene = raw && typeof raw === 'object' ? raw : {};
    const headline = text(scene.headline, 140);
    const bullets = (Array.isArray(scene.bullets) ? scene.bullets : []).map((b) => text(b, 70)).filter(Boolean).slice(0, 4);
    const image = scene.image ? assetPath(assetsDir, scene.image, Object.keys(IMAGE_TYPES), 'Images') : null;
    if (!headline && !image) throw new Error(`Scene ${i + 1} needs a headline or an image.`);
    const body = text(scene.body, 240);
    const words = `${headline} ${body} ${bullets.join(' ')}`.split(' ').filter(Boolean).length;
    // Long enough to read at a relaxed pace, unless a length was asked for.
    const natural = 1.8 + words * 0.3 + (image ? 0.8 : 0);
    const seconds = Math.min(LIMITS.sceneMax, Math.max(LIMITS.sceneMin, Number(scene.seconds) > 0 ? Number(scene.seconds) : natural));
    return {
      kicker: text(scene.kicker, 44),
      headline,
      body,
      bullets,
      image,
      seconds: Math.round(seconds * FPS) / FPS,
      align: scene.align === 'left' ? 'left' : 'center',
      animation: ANIMATIONS.includes(scene.animation) ? scene.animation : 'rise',
    };
  });

  const duration = scenes.reduce((n, s) => n + s.seconds, 0);
  if (duration > LIMITS.seconds) throw new Error(`The video would be ${Math.round(duration)} seconds; the limit is ${LIMITS.seconds}. Use fewer or shorter scenes.`);
  const audio = input.audio ? assetPath(assetsDir, input.audio, AUDIO_TYPES, 'Audio files') : null;
  return {
    format, ...FORMATS[format], fps: FPS, duration, scenes, audio,
    style: normalizeStyle(input.style || {}, normalizeStyle(baseStyle || {})),
  };
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// *word* in a headline is drawn in the accent colour.
const rich = (s) => esc(s).replace(/\*([^*]+)\*/g, '<em>$1</em>');

function headlineSize(s) {
  const n = s.replace(/\*/g, '').length;
  return n <= 18 ? 132 : n <= 34 ? 112 : n <= 60 ? 92 : n <= 90 ? 76 : 62;
}

/** The whole video as one page. `window.__seek(t)` draws the frame at t seconds. */
export function storyboardHtml(sb) {
  const { style, width, height } = sb;
  // One unit is 1/1080 of the shorter side, so every format shares the layout.
  const unit = Math.min(width, height) / 1080;
  let at = 0;
  const scenes = sb.scenes.map((s, n) => {
    let i = 0;
    const part = (cls, html) => `<div class="${cls}" data-i="${i++}">${html}</div>`;
    const img = s.image
      ? `<div class="shot" data-i="${i++}"><img src="data:${IMAGE_TYPES[path.extname(s.image).toLowerCase()]};base64,${fs.readFileSync(s.image).toString('base64')}" alt=""></div>`
      : '';
    const html = `<section class="scene ${s.align}" data-start="${at}" data-dur="${s.seconds}" data-anim="${s.animation}" data-last="${n === sb.scenes.length - 1 ? 1 : 0}">
      ${s.kicker ? part('kicker', esc(s.kicker)) : ''}
      ${s.headline ? part('headline', rich(s.headline)).replace('class="headline"', `class="headline" style="font-size:calc(var(--u) * ${headlineSize(s.headline)}px)"`) : ''}
      ${img}
      ${s.body ? part('body', rich(s.body)) : ''}
      ${s.bullets.length ? `<ul>${s.bullets.map((b) => `<li data-i="${i++}">${rich(b)}</li>`).join('')}</ul>` : ''}
    </section>`;
    at += s.seconds;
    return html;
  }).join('\n');

  return `<!doctype html><html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: ${width}px; height: ${height}px; overflow: hidden; }
  body { --u: ${unit}; background: linear-gradient(165deg, ${style.background}, ${style.background2}); color: ${style.text}; font-family: ${FONTS[style.font]}; -webkit-font-smoothing: antialiased; }
  .glow { position: absolute; width: 130%; height: 60%; left: -15%; border-radius: 50%; opacity: .2; will-change: transform; }
  .glow.a { top: -22%; background: radial-gradient(closest-side, ${style.accent}, transparent); }
  .glow.b { bottom: -28%; opacity: .12; background: radial-gradient(closest-side, ${style.text}, transparent); }
  .scene { position: absolute; inset: 0; display: none; flex-direction: column; justify-content: center; align-items: center; text-align: center;
    gap: calc(var(--u) * 44px); padding: calc(var(--u) * 150px) calc(var(--u) * 92px) calc(var(--u) * 190px); }
  .scene.left { align-items: flex-start; text-align: left; }
  .scene > *, .scene li { will-change: transform, opacity; }
  .kicker { font-size: calc(var(--u) * 34px); font-weight: 700; letter-spacing: .26em; text-transform: uppercase; color: ${style.accent}; }
  .headline { font-weight: 800; line-height: 1.05; letter-spacing: -.022em; max-width: ${Math.round(Math.min(width - 184 * unit, 1500 * unit))}px; text-wrap: balance; }
  em { font-style: normal; color: ${style.accent}; }
  .body { font-size: calc(var(--u) * 46px); line-height: 1.32; opacity: .86; max-width: ${Math.round(Math.min(width - 220 * unit, 1300 * unit))}px; text-wrap: balance; }
  ul { list-style: none; display: grid; gap: calc(var(--u) * 26px); text-align: left; }
  li { font-size: calc(var(--u) * 48px); font-weight: 600; line-height: 1.25; padding-left: calc(var(--u) * 70px); position: relative; }
  li::before { content: ""; position: absolute; left: 0; top: .18em; width: calc(var(--u) * 40px); height: calc(var(--u) * 40px); border-radius: 50%; background: ${style.accent}; }
  li::after { content: ""; position: absolute; left: calc(var(--u) * 13px); top: calc(.18em + var(--u) * 9px); width: calc(var(--u) * 10px); height: calc(var(--u) * 18px);
    border: solid ${style.background2}; border-width: 0 calc(var(--u) * 5px) calc(var(--u) * 5px) 0; transform: rotate(45deg); }
  .shot { max-width: 100%; max-height: 46%; display: flex; }
  .shot img { max-width: 100%; max-height: 100%; object-fit: contain; border-radius: calc(var(--u) * 34px); box-shadow: 0 calc(var(--u) * 30px) calc(var(--u) * 90px) rgba(0, 0, 0, .45); }
  .brand { position: absolute; left: 0; right: 0; bottom: calc(var(--u) * 96px); text-align: center; font-size: calc(var(--u) * 30px); font-weight: 700; letter-spacing: .22em; text-transform: uppercase; opacity: .7; }
  .track { position: absolute; left: calc(var(--u) * 92px); right: calc(var(--u) * 92px); bottom: calc(var(--u) * 60px); height: calc(var(--u) * 6px); border-radius: 99px; background: rgba(255, 255, 255, .16); overflow: hidden; }
  .track i { display: block; height: 100%; background: ${style.accent}; transform-origin: left; transform: scaleX(0); }
  </style></head><body>
  <div class="glow a"></div><div class="glow b"></div>
  ${scenes}
  ${style.brand ? `<div class="brand">${esc(style.brand)}</div>` : ''}
  <div class="track"><i></i></div>
  <script>
  (() => {
    const total = ${sb.duration};
    const scenes = [...document.querySelectorAll('.scene')].map((el) => ({
      el, start: +el.dataset.start, dur: +el.dataset.dur, anim: el.dataset.anim, last: el.dataset.last === '1',
      parts: [...el.querySelectorAll('[data-i]')].map((p) => ({ el: p, i: +p.dataset.i })),
    }));
    const bar = document.querySelector('.track i');
    const glowA = document.querySelector('.glow.a');
    const glowB = document.querySelector('.glow.b');
    const ease = (x) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);
    window.__seek = (t) => {
      for (const s of scenes) {
        const lt = t - s.start;
        const on = lt >= 0 && lt < s.dur;
        s.el.style.display = on ? 'flex' : 'none';
        if (!on) continue;
        s.el.style.opacity = s.last ? 1 : 1 - ease((lt - (s.dur - 0.26)) / 0.26);
        for (const p of s.parts) {
          const k = ease((lt - 0.1 - p.i * 0.17) / 0.55);
          const d = 1 - k;
          p.el.style.opacity = k;
          p.el.style.transform = s.anim === 'zoom' ? 'scale(' + (0.84 + 0.16 * k) + ')'
            : s.anim === 'slide' ? 'translateX(' + (-110 * d) + 'px)'
            : s.anim === 'fade' ? 'none' : 'translateY(' + (70 * d) + 'px)';
        }
      }
      bar.style.transform = 'scaleX(' + Math.min(1, t / total) + ')';
      glowA.style.transform = 'translate(' + Math.sin(t * 0.33) * 70 + 'px,' + Math.cos(t * 0.27) * 90 + 'px)';
      glowB.style.transform = 'translate(' + Math.cos(t * 0.29) * 80 + 'px,' + Math.sin(t * 0.22) * 70 + 'px)';
    };
    window.__seek(0);
  })();
  </script></body></html>`;
}

// One render at a time: each one keeps a Chrome and an ffmpeg busy.
let queue = Promise.resolve();

/**
 * Renders a normalized storyboard to `outFile` (an .mp4 path).
 * @param {{ onProgress?: (fraction: number) => void, signal?: AbortSignal }} [options]
 */
export function renderVideo(sb, outFile, options = {}) {
  const job = queue.then(() => render(sb, outFile, options));
  queue = job.catch(() => {});
  return job;
}

async function render(sb, outFile, { onProgress, signal } = {}) {
  const frames = Math.max(1, Math.round(sb.duration * sb.fps));
  const temp = `${outFile}.rendering.mp4`;
  const args = ['-y', '-v', 'error', '-f', 'image2pipe', '-framerate', String(sb.fps), '-c:v', 'mjpeg', '-i', '-'];
  // Every platform expects an audio track, so a silent one is added when no music is given.
  if (sb.audio) args.push('-stream_loop', '-1', '-i', sb.audio, '-af', `afade=t=out:st=${Math.max(0, sb.duration - 1.2).toFixed(2)}:d=1.2`);
  else args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
  args.push(
    '-map', '0:v', '-map', '1:a', '-t', sb.duration.toFixed(3),
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', String(sb.fps),
    '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', temp,
  );

  const ffmpeg = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  ffmpeg.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
  ffmpeg.stdin.on('error', () => {}); // a dead ffmpeg is reported through its exit code
  const finished = new Promise((resolve, reject) => {
    ffmpeg.on('error', (err) => reject(err.code === 'ENOENT'
      ? new Error('ffmpeg is not installed. Install it (for example "brew install ffmpeg") to make videos.') : err));
    ffmpeg.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg could not write the video: ${stderr.trim() || `exit code ${code}`}`))));
  });
  finished.catch(() => {});

  let browser;
  try {
    browser = await startChrome(() => chromium.launch({ executablePath: findChrome(), headless: true, args: ['--hide-scrollbars', '--force-device-scale-factor=1'] }));
    const context = await browser.newContext({ viewport: { width: sb.width, height: sb.height }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    await page.setContent(storyboardHtml(sb), { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready.then(() => true));
    const cdp = await context.newCDPSession(page);
    for (let f = 0; f < frames; f += 1) {
      if (signal?.aborted) throw new Error('Stopped.');
      if (ffmpeg.exitCode !== null) break;
      await page.evaluate((t) => window.__seek(t), f / sb.fps);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 93, optimizeForSpeed: true });
      if (!ffmpeg.stdin.write(Buffer.from(data, 'base64'))) await Promise.race([once(ffmpeg.stdin, 'drain'), finished.catch(() => {})]);
      if (onProgress && (f % 10 === 0 || f === frames - 1)) onProgress((f + 1) / frames);
    }
    ffmpeg.stdin.end();
    await finished;
    fs.renameSync(temp, outFile);
    return { file: outFile, seconds: sb.duration, frames };
  } catch (err) {
    ffmpeg.kill('SIGKILL');
    fs.rmSync(temp, { force: true });
    throw err;
  } finally {
    if (browser) await quitChrome(() => browser.close()).catch(() => {});
  }
}
