import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from './config.js';
import { bad } from './auth.js';
import { findChrome } from './browser/manager.js';

// A project's own video generator.
//
// Some projects already have something that makes their videos: a game with a
// recording studio, a template renderer, a script around a camera tool. A
// project can name that program here and ReelPilot uses it, in place of its own
// text-scene videos, whenever a new video is needed for that project.
//
// The program is a command run inside a folder on this computer. It is called
// in two ways:
//
//   <command> describe
//       Prints one JSON object on standard output:
//         { "name": "…", "about": "what it makes, in a sentence or two",
//           "input": "how to write the `studio` object it takes", … }
//       Anything else in the object (a list of scenes to choose from, limits)
//       is passed along to the model that writes campaigns, so it can ask for
//       something the generator can really make.
//
//   <command> make <brief.json> <out.mp4>
//       Reads the brief and writes the video to <out.mp4>. The brief is
//         { "project", "title", "description", "hashtags", "studio": { … } }
//       where `studio` is the object written for this generator. Lines printed
//       on standard output are shown as progress. Exit code 0 with the file in
//       place means success; otherwise the last line on standard error is
//       shown as the reason.
//
// Both run with REELPILOT_HOME (this app's folder, so the program may reuse its
// playwright-core) and CHROME_PATH (the Chrome that ReelPilot uses) set.

const DESCRIBE_TIMEOUT = 60e3;
const MAKE_TIMEOUT = 20 * 60e3;
const DESCRIBE_LIMIT = 24000; // characters of the description handed to the model

const expandHome = (p) => (p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p);

/** Splits a command line into words, keeping quoted parts together. Nothing is run through a shell. */
export function commandWords(command) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(String(command || '')); m; m = re.exec(command)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2] ?? m[3]);
  return out;
}

/** The project's generator as { dir, words }, or null when it has none. */
export function generatorOf(project) {
  const words = commandWords(project?.generator_cmd);
  if (!words.length || !project.generator_dir) return null;
  return { dir: project.generator_dir, words };
}

/** Checks what was typed in the settings form. Returns the values to save. */
export function checkGenerator({ dir, command }) {
  const cmd = String(command || '').trim().slice(0, 500);
  const folder = String(dir || '').trim().slice(0, 1000);
  if (!cmd && !folder) return { dir: null, command: null };
  if (!cmd) throw bad('Give the command that runs the generator, for example: node scripts/make-reel.mjs');
  if (!folder) throw bad('Give the folder the generator lives in, for example the repo of your game.');
  const resolved = path.resolve(expandHome(folder));
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) throw bad(`That folder does not exist: ${resolved}`);
  if (!commandWords(cmd).length) throw bad('The command is empty.');
  return { dir: resolved, command: cmd };
}

function runCommand(gen, args, { timeoutMs, signal, onLine } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(gen.words[0], [...gen.words.slice(1), ...args], {
        cwd: gen.dir,
        env: { ...process.env, REELPILOT_HOME: ROOT, CHROME_PATH: process.env.CHROME_PATH || safe(findChrome) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(new Error(`The generator could not be started: ${err.message}`));
      return;
    }
    let stdout = '';
    let stderr = '';
    let pending = '';
    let ended = false;
    const finish = (fn, value) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      child.kill('SIGTERM');
      finish(reject, new Error('Stopped.'));
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(reject, new Error(`The generator did not finish within ${Math.round(timeoutMs / 60e3) || 1} min.`));
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      if (stdout.length < 2e6) stdout += text;
      if (!onLine) return;
      pending += text;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) if (line.trim()) onLine(line.trim().slice(0, 200));
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-8000);
    });
    child.on('error', (err) => finish(reject, new Error(err.code === 'ENOENT' ? `The generator's program was not found: ${gen.words[0]}` : `The generator could not be started: ${err.message}`)));
    child.on('close', (code) => {
      if (code === 0) finish(resolve, { stdout, stderr });
      else {
        const why = stderr.trim().split('\n').filter(Boolean).pop() || stdout.trim().split('\n').filter(Boolean).pop() || `exit code ${code}`;
        finish(reject, new Error(`The generator failed: ${why.slice(0, 300)}`));
      }
    });
  });
}

function safe(fn) {
  try {
    return fn() || '';
  } catch {
    return '';
  }
}

const described = new Map(); // "dir\ncommand" -> { at, value }

/**
 * What the project's generator says it can make. Kept for a few minutes, since
 * it is asked every time campaigns are written.
 */
export async function describeGenerator(project, { fresh = false } = {}) {
  const gen = generatorOf(project);
  if (!gen) return null;
  const key = `${gen.dir}\n${gen.words.join(' ')}`;
  const kept = described.get(key);
  if (!fresh && kept && Date.now() - kept.at < 5 * 60e3) return kept.value;
  const { stdout } = await runCommand(gen, ['describe'], { timeoutMs: DESCRIBE_TIMEOUT });
  let value;
  try {
    value = JSON.parse(stdout.slice(stdout.indexOf('{')));
  } catch {
    throw new Error('The generator\'s "describe" did not print a JSON object.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('The generator\'s "describe" did not print a JSON object.');
  if (JSON.stringify(value).length > DESCRIBE_LIMIT) throw new Error(`The generator's description is too long (over ${DESCRIBE_LIMIT} characters). Shorten what "describe" prints.`);
  value.name = String(value.name || path.basename(gen.dir)).slice(0, 80);
  value.about = String(value.about || '').slice(0, 600);
  described.set(key, { at: Date.now(), value });
  return value;
}

/** Has the generator make one video at `outFile` from the brief. */
export async function runGenerator(project, brief, outFile, { signal, onProgress } = {}) {
  const gen = generatorOf(project);
  if (!gen) throw new Error('This project has no video generator.');
  const briefFile = path.join(os.tmpdir(), `reelpilot-brief-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(briefFile, JSON.stringify(brief, null, 2));
  try {
    fs.rmSync(outFile, { force: true });
    await runCommand(gen, ['make', briefFile, outFile], { timeoutMs: MAKE_TIMEOUT, signal, onLine: onProgress });
    if (!fs.existsSync(outFile) || fs.statSync(outFile).size < 1000) throw new Error('The generator finished without writing the video file.');
  } finally {
    fs.rmSync(briefFile, { force: true });
  }
}
