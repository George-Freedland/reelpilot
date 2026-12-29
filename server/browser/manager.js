import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { DIRS, OPTIONS } from '../config.js';

// Each social account gets its own Chrome profile folder. ReelPilot starts a
// normal Chrome on that folder and talks to it over the DevTools protocol, so
// the sign-in you do once in that window is what every later upload reuses.
// Passwords are typed by you into Chrome; ReelPilot never sees or stores them.

const CANDIDATES = {
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    `${process.env.HOME}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  ],
  linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'],
  win32: [
    `${process.env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env['PROGRAMFILES(X86)']}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env['PROGRAMFILES(X86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
  ],
};

export function findChrome() {
  if (OPTIONS.chromePath) return OPTIONS.chromePath;
  const found = (CANDIDATES[process.platform] || []).find((p) => p && fs.existsSync(p));
  if (!found) {
    throw new Error('Could not find Google Chrome. Install it, or set CHROME_PATH to a Chromium-based browser.');
  }
  return found;
}

export const profileDir = (accountId) => path.join(DIRS.profiles, String(accountId));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A process that crashed or was killed has a signal and no exit code.
export const hasExited = (proc) => proc.exitCode !== null || proc.signalCode !== null;

/** Resolves true once the process is gone, or false after `timeoutMs`. */
export function waitForExit(proc, timeoutMs) {
  if (hasExited(proc)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onExit = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => { proc.off('exit', onExit); resolve(false); }, timeoutMs);
    proc.once('exit', onExit);
  });
}

// On macOS every running Chrome keeps a temporary clone of the app and removes
// it just after it quits. A Chrome started in that moment can load its libraries
// from the clone being removed, and macOS kills it ("Google Chrome quit
// unexpectedly"). All accounts share the one app, so across all of them a start
// waits until no Chrome is quitting and the last one has had time to tidy up.
const SETTLE_MS = 2000;

export function createStartGate(settleMs = SETTLE_MS) {
  let queue = Promise.resolve(); // starts, one at a time
  let starting = Promise.resolve(); // the start in progress, if any
  let quitting = 0;
  let lastExit = 0;
  return {
    exited() { lastExit = Date.now(); },
    /** Runs `fn`, which starts a Chrome, when it is safe to. */
    start(fn) {
      const job = queue.then(async () => {
        while (quitting > 0 || Date.now() - lastExit < settleMs) await sleep(50);
        const started = Promise.resolve().then(fn);
        starting = started.catch(() => {});
        return started;
      });
      queue = job.catch(() => {});
      return job;
    },
    /** Runs `fn`, which quits a Chrome, once no other one is halfway through starting. */
    async quit(fn) {
      quitting += 1;
      try {
        await starting;
        return await fn();
      } finally {
        lastExit = Date.now();
        quitting -= 1;
      }
    },
  };
}

const gate = createStartGate();
export const startChrome = gate.start;
export const quitChrome = gate.quit;

class ChromeDied extends Error {}

async function waitForDevtools(port, proc, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hasExited(proc)) throw new ChromeDied('Chrome closed before it finished starting.');
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error('Chrome did not start in time.');
}

const open = new Map(); // accountId -> session
const locks = new Map(); // accountId -> tail of the promise chain

class Session {
  constructor(accountId, proc, port, browser, headless) {
    this.accountId = accountId;
    this.proc = proc;
    this.port = port;
    this.browser = browser;
    this.headless = headless;
    this.context = browser.contexts()[0];
    this.closed = false;
    proc.once('exit', () => {
      this.closed = true;
      if (open.get(accountId) === this) open.delete(accountId);
    });
  }

  async page() {
    const pages = this.context.pages().filter((p) => !p.isClosed());
    const page = pages[0] || (await this.context.newPage());
    // Keep one working tab so a stray popup never steals the flow.
    for (const extra of pages.slice(1)) await extra.close().catch(() => {});
    return page;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (open.get(this.accountId) === this) open.delete(this.accountId);
    await gate.quit(async () => {
      if (hasExited(this.proc)) return;
      // Ask Chrome to quit itself so cookies are flushed to the profile. A hung
      // Chrome never answers, so the wait is on the process, not on the reply.
      this.browser.newBrowserCDPSession().then((cdp) => cdp.send('Browser.close')).catch(() => { /* already gone */ });
      if (await waitForExit(this.proc, 8000)) return;
      this.proc.kill('SIGKILL');
      // Its profile must be free before the next Chrome opens it.
      await waitForExit(this.proc, 5000);
    });
  }
}

/** Starts the account's Chrome. One that dies while starting is tried once more. */
async function launch(accountId, options) {
  try {
    return await gate.start(() => launchOnce(accountId, options));
  } catch (err) {
    if (!(err instanceof ChromeDied)) throw err;
    console.warn(`[browser ${accountId}] Chrome closed while starting. Trying once more.`);
    return gate.start(() => launchOnce(accountId, options));
  }
}

async function launchOnce(accountId, { headless = false, url = 'about:blank' } = {}) {
  const dir = profileDir(accountId);
  fs.mkdirSync(dir, { recursive: true });
  // A crashed Chrome leaves a lock behind that blocks the next start.
  for (const stale of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    fs.rmSync(path.join(dir, stale), { force: true });
  }
  const port = await freePort();
  const args = [
    `--user-data-dir=${dir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble',
    '--window-size=1320,940',
  ];
  if (headless) args.push('--headless=new');
  args.push(url);
  const proc = spawn(findChrome(), args, { stdio: 'ignore' });
  proc.once('error', () => {});
  proc.once('exit', gate.exited);
  try {
    await waitForDevtools(port, proc);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const session = new Session(accountId, proc, port, browser, headless);
    open.set(accountId, session);
    return session;
  } catch (err) {
    proc.kill('SIGKILL');
    if (proc.pid) await waitForExit(proc, 5000);
    throw err;
  }
}

/**
 * Runs `fn(session)` with the account's browser, one caller at a time per
 * account. The browser is closed afterwards unless `keepOpen` is set.
 */
export function withBrowser(accountId, options, fn) {
  const tail = locks.get(accountId) || Promise.resolve();
  const job = tail.catch(() => {}).then(async () => {
    let session = open.get(accountId);
    if (session && (session.closed || session.headless !== !!options.headless)) {
      await session.close();
      session = null;
    }
    if (!session) session = await launch(accountId, options);
    try {
      return await fn(session);
    } finally {
      if (!options.keepOpen) await session.close();
    }
  });
  locks.set(accountId, job.catch(() => {}));
  return job;
}

export const isOpen = (accountId) => !!open.get(accountId) && !open.get(accountId).closed;

export async function closeBrowser(accountId) {
  await open.get(accountId)?.close();
}

export async function closeAll() {
  await Promise.all([...open.values()].map((s) => s.close().catch(() => {})));
}

export function removeProfile(accountId) {
  fs.rmSync(profileDir(accountId), { recursive: true, force: true });
}
