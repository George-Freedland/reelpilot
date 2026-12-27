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

async function waitForDevtools(port, proc, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error('Chrome closed before it finished starting.');
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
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
    try {
      // Ask Chrome to quit itself so cookies are flushed to the profile.
      const cdp = await this.browser.newBrowserCDPSession();
      await cdp.send('Browser.close');
    } catch { /* already gone */ }
    await new Promise((resolve) => {
      if (this.proc.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        this.proc.kill('SIGKILL');
        resolve();
      }, 5000);
      this.proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

async function launch(accountId, { headless = false, url = 'about:blank' } = {}) {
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
  try {
    await waitForDevtools(port, proc);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const session = new Session(accountId, proc, port, browser, headless);
    open.set(accountId, session);
    return session;
  } catch (err) {
    proc.kill('SIGKILL');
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
