import { get, run } from '../db.js';

// A Flow walks a platform's upload screens. Every step has a plain-English goal
// and a list of selectors to try. Scripted selectors cost no tokens; only when
// all of them miss does the optional AI assist look at the page, and whatever it
// finds is remembered so the same miss is free next time.

export class StepError extends Error {
  constructor(step, goal) {
    super(`Could not find: ${goal}`);
    this.step = step;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_AI_CALLS_PER_POST = 6;

// Runs in the page: lists what a person could click or type into.
function snapshotInteractive(limit) {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
  };
  const nodes = document.querySelectorAll(
    'button, a[href], input, textarea, select, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="radio"], [role="checkbox"], [role="textbox"], [role="combobox"], [contenteditable="true"], [tabindex]:not([tabindex="-1"])',
  );
  const out = [];
  let n = 0;
  for (const el of nodes) {
    const isFile = el.tagName === 'INPUT' && el.type === 'file';
    if (!isFile && !visible(el)) continue;
    const id = ++n;
    el.setAttribute('data-rp-id', String(id));
    const text = (el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    out.push({
      id,
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute('type') || undefined,
      role: el.getAttribute('role') || undefined,
      label: el.getAttribute('aria-label') || el.getAttribute('title') || undefined,
      placeholder: el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || undefined,
      testid: el.getAttribute('data-testid') || el.getAttribute('data-e2e') || el.getAttribute('data-test') || undefined,
      text: text || undefined,
      disabled: el.disabled || el.getAttribute('aria-disabled') === 'true' || undefined,
    });
    if (out.length >= limit) break;
  }
  return out;
}

// Runs in the page: a selector for a tagged element that should survive a reload.
function stableSelector(id) {
  const el = document.querySelector(`[data-rp-id="${id}"]`);
  if (!el) return null;
  const q = (v) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const tag = el.tagName.toLowerCase();
  for (const attr of ['data-testid', 'data-e2e', 'data-test', 'aria-label', 'name', 'placeholder']) {
    const v = el.getAttribute(attr);
    if (v && v.length < 80) {
      const sel = `${tag}[${attr}="${q(v)}"]`;
      if (document.querySelectorAll(sel).length === 1) return sel;
    }
  }
  if (el.id && !/\d{3,}|[:.]/.test(el.id)) return `#${el.id}`;
  if (tag === 'input' && el.type === 'file') return 'input[type="file"]';
  return null;
}

export class Flow {
  /**
   * @param {object} o
   * @param {import('playwright-core').Page} o.page
   * @param {string} o.platform
   * @param {(message: string, level?: string) => void} o.log
   * @param {(message: string) => void} [o.progress]
   * @param {null | ((goal: string, elements: object[]) => Promise<number|null>)} [o.ai]
   * @param {boolean} [o.dryRun]
   */
  constructor({ page, platform, log, progress, ai = null, dryRun = false }) {
    this.page = page;
    this.platform = platform;
    this.log = log;
    this.progress = progress || (() => {});
    this.ai = ai;
    this.dryRun = dryRun;
    this.aiCalls = 0;
    // Set just before the final "post" click. A failure after this point may
    // still have published, so the post is marked unconfirmed instead of failed.
    this.publishClicked = false;
  }

  learned(step) {
    return get('SELECT selector FROM learned_selectors WHERE platform = ? AND step = ?', this.platform, step)?.selector;
  }

  remember(step, selector) {
    run(
      `INSERT INTO learned_selectors (platform, step, selector) VALUES (?, ?, ?)
       ON CONFLICT (platform, step) DO UPDATE SET selector = excluded.selector, updated_at = datetime('now')`,
      this.platform, step, selector,
    );
  }

  /**
   * Finds the first selector that matches. Returns a locator, or null when the
   * step is optional and nothing showed up.
   */
  async find(step, goal, selectors, { timeout = 20000, state = 'visible', optional = false, enabled = false } = {}) {
    const learned = this.learned(step);
    const list = learned ? [learned, ...selectors.filter((s) => s !== learned)] : selectors;
    const deadline = Date.now() + timeout;
    do {
      for (const selector of list) {
        const loc = this.page.locator(selector).first();
        try {
          if (state === 'attached' ? (await loc.count()) > 0 : await loc.isVisible()) {
            if (enabled && !(await isEnabled(loc))) continue;
            return loc;
          }
        } catch { /* invalid for this page state, try the next one */ }
      }
      await sleep(400);
    } while (Date.now() < deadline);

    if (optional) return null;
    const healed = await this.heal(step, goal);
    if (healed) return healed;
    throw new StepError(step, goal);
  }

  async heal(step, goal) {
    if (!this.ai || this.aiCalls >= MAX_AI_CALLS_PER_POST) return null;
    this.aiCalls += 1;
    this.log(`Scripted selectors missed "${goal}". Asking the AI to look at the page.`, 'warn');
    let choice;
    try {
      const elements = await this.page.evaluate(snapshotInteractive, 160);
      if (!elements.length) return null;
      choice = await this.ai(goal, elements);
    } catch (err) {
      this.log(`AI assist failed: ${err.message}`, 'warn');
      return null;
    }
    if (!choice) {
      this.log('The AI could not find it either.', 'warn');
      return null;
    }
    const stable = await this.page.evaluate(stableSelector, choice).catch(() => null);
    if (stable) {
      this.remember(step, stable);
      this.log(`AI found it. Remembered ${stable} for next time.`);
    } else {
      this.log('AI found it (no stable selector to remember).');
    }
    return this.page.locator(`[data-rp-id="${choice}"]`).first();
  }

  async click(step, goal, selectors, options = {}) {
    const loc = await this.find(step, goal, selectors, options);
    if (!loc) return false;
    await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    try {
      await loc.click({ timeout: 8000 });
    } catch {
      // Overlays sometimes intercept the pointer; a DOM click still lands.
      await loc.evaluate((el) => el.click());
    }
    this.log(`Clicked: ${goal}`);
    return true;
  }

  /** Attaches a file to an <input type="file"> (these are usually hidden). */
  async attach(step, goal, selectors, filePath, options = {}) {
    const loc = await this.find(step, goal, selectors, { state: 'attached', ...options });
    await loc.setInputFiles(filePath);
    this.log(`Attached file: ${goal}`);
  }

  /**
   * Replaces the content of an input, textarea or rich-text box, then reads it
   * back. Rich editors sometimes drop what is typed in their first moments, and a
   * caption with a line missing must never be posted, so a mismatch is typed
   * again more slowly and, if it is still wrong, stops the upload.
   */
  async write(step, goal, selectors, text, options = {}) {
    const loc = await this.find(step, goal, selectors, options);
    if (!loc) return false;
    const plain = await loc.evaluate((el) => el.tagName === 'INPUT' || el.tagName === 'TEXTAREA');
    const value = String(text);
    // A trailing space closes any hashtag/mention suggestion list left open at the end.
    const endsInTag = /[#@][\w]+$/.test(value);
    const squash = (t) => String(t || '').replace(/[\s\u200b\u200c\u200d\ufeff]+/g, '');

    for (let attempt = 1; attempt <= 2; attempt++) {
      if (plain) {
        await loc.fill(endsInTag ? `${value} ` : value);
      } else {
        await this.typeRich(loc, value, attempt > 1);
      }
      await sleep(350);
      const got = await (plain ? loc.inputValue() : loc.evaluate((el) => el.innerText)).catch(() => null);
      if (got === null || squash(got) === squash(value)) {
        this.log(`Filled: ${goal}`);
        return true;
      }
      if (attempt === 1) this.log(`${goal} did not take the text as typed. Typing it again more slowly.`, 'warn');
      else throw new Error(`The text typed into ${goal} did not come out as written, so the upload stopped before posting.`);
    }
    return true;
  }

  async typeRich(loc, text, slowly) {
    try {
      await loc.click({ timeout: 4000 });
    } catch {
      // A tour or banner is lying over the box. Typing only needs focus, not a pointer.
      await loc.evaluate((el) => el.focus());
    }
    // Editors take a moment after the first click before they accept typing.
    await sleep(slowly ? 900 : 350);
    await this.page.keyboard.press('ControlOrMeta+A');
    await this.page.keyboard.press('Backspace');
    await sleep(slowly ? 500 : 200);
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      // A trailing space closes any hashtag/mention suggestion list, so the
      // Enter that follows makes a new line instead of picking a suggestion.
      const line = /[#@][\w]+$/.test(lines[i]) ? `${lines[i]} ` : lines[i];
      if (line) {
        if (slowly) await this.page.keyboard.type(line, { delay: 12 });
        else await this.page.keyboard.insertText(line);
      }
      if (i < lines.length - 1) {
        await sleep(120);
        await this.page.keyboard.press('Enter');
      }
    }
  }

  /** Waits for any of the selectors to appear; used for "upload finished" and "posted" signals. */
  async waitFor(step, goal, selectors, options = {}) {
    return this.find(step, goal, selectors, { timeout: 120000, ...options });
  }

  /**
   * The final click. In a dry run it stops here, so the whole flow up to this
   * point can be checked against a real account without publishing anything.
   */
  async publish(step, goal, selectors, options = {}) {
    const loc = await this.find(step, goal, selectors, { enabled: true, ...options });
    if (this.dryRun) {
      this.log(`Dry run: found "${goal}" and stopped before clicking it.`);
      return false;
    }
    this.publishClicked = true;
    try {
      await loc.click({ timeout: 8000 });
    } catch {
      await loc.evaluate((el) => el.click());
    }
    this.log(`Clicked: ${goal}`);
    return true;
  }

  /** Polls a condition that selectors alone cannot express (a URL change, for example). */
  async until(goal, predicate, timeout = 60000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await Promise.resolve().then(predicate).catch(() => false)) return;
      await sleep(500);
    }
    throw new StepError('until', goal);
  }

  /** Keeps a picture of the page at a named moment (set by the queue; a no-op elsewhere). */
  async snap() {}

  async goto(url) {
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  }

  sleep(ms) {
    return sleep(ms);
  }
}

async function isEnabled(loc) {
  return loc.evaluate((el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true').catch(() => false);
}

/** How long to allow a file to upload, scaled by its size. */
export function uploadTimeout(sizeBytes) {
  const mb = (sizeBytes || 0) / 1e6;
  return Math.min(30 * 60e3, 3 * 60e3 + mb * 4000);
}
