import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// Point the app at a throwaway data folder before anything imports config.js.
process.env.REELPILOT_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'reelpilot-unit-'));

const { compose, normalizeHashtags, truncate, xLength } = await import('../server/captions.js');
const { parseCount, countsFromText } = await import('../server/platforms/util.js');
const { parseCaptionSheet } = await import('../server/media.js');
const { encrypt, decrypt, hashPassword, verifyPassword } = await import('../server/crypto.js');

const video = {
  original_name: '01-founders.mp4',
  title: 'Find investors who actually fit your startup #shorts',
  description: 'Stop cold-emailing the wrong investors. On SeedHub you pick your startup and see investors ranked by stage, sector and geography. Send a personal note, and chat as soon as they accept.\n\nCreate your free profile: https://seedhub.ai',
  hashtags: '#startup #fundraising founders, #venturecapital #Startup',
  overrides: '{}',
};

test('hashtags are normalised and de-duplicated', () => {
  assert.deepEqual(normalizeHashtags(video.hashtags), ['#startup', '#fundraising', '#founders', '#venturecapital']);
});

test('YouTube keeps the title and puts hashtags in the description', () => {
  const t = compose('youtube', video);
  assert.equal(t.title, video.title);
  assert.ok(t.caption.endsWith('#startup #fundraising #founders #venturecapital'));
});

test('Instagram and TikTok lead with the hook, without the #shorts tag', () => {
  for (const id of ['instagram', 'tiktok', 'linkedin']) {
    const t = compose(id, video);
    assert.equal(t.title, '');
    assert.ok(t.caption.startsWith('Find investors who actually fit your startup\n\nStop cold-emailing'), id);
    assert.ok(!/#shorts/i.test(t.caption));
  }
});

test('X stays within 280 characters and keeps the link', () => {
  const t = compose('x', video);
  assert.ok(xLength(t.caption) <= 280, `${xLength(t.caption)} characters`);
  assert.match(t.caption, /https:\/\/seedhub\.ai/);
  assert.match(t.caption, /#startup/);
});

test('a per-platform override wins', () => {
  const t = compose('x', { ...video, overrides: JSON.stringify({ x: { caption: 'Custom text' } }) });
  assert.equal(t.caption, 'Custom text');
});

test('truncate cuts on a word and adds an ellipsis', () => {
  const out = truncate('one two three four five', 14);
  assert.ok(out.length <= 14);
  assert.ok(out.endsWith('…'));
});

test('counts are parsed from the formats platforms use', () => {
  assert.equal(parseCount('1,234'), 1234);
  assert.equal(parseCount('1.2K'), 1200);
  assert.equal(parseCount('3,4M'), 3400000);
  assert.equal(parseCount('12'), 12);
  assert.equal(parseCount('1.234.567'), 1234567);
  assert.equal(parseCount('no number'), null);
  assert.deepEqual(
    countsFromText('3 replies, 2 reposts, 14 likes, 1 bookmark, 1.5K views', { views: 'views?', likes: 'likes?', comments: 'repl(?:y|ies)', shares: 'reposts?', saves: 'bookmarks?' }),
    { views: 1500, likes: 14, comments: 3, shares: 2, saves: 1 },
  );
});

test('a caption sheet is read per file', () => {
  const sheet = parseCaptionSheet([
    '# Shorts', '', 'Intro text.', '', '---', '',
    '## 1. `01-a.mp4`', '', '**Title:** First #shorts', '', '**Description:**', 'Body line.', '', 'Link: https://example.com', '', '**Hashtags:** #a #b', '', '---', '',
    '## 2. `02-b.mp4`', '', '**Title:** Second', '', '**Description:** One line.', '', '**Hashtags:** #c',
  ].join('\n'));
  assert.deepEqual(Object.keys(sheet), ['01-a.mp4', '02-b.mp4']);
  assert.equal(sheet['01-a.mp4'].title, 'First #shorts');
  assert.equal(sheet['01-a.mp4'].description, 'Body line.\n\nLink: https://example.com');
  assert.equal(sheet['01-a.mp4'].hashtags, '#a #b');
  assert.equal(sheet['02-b.mp4'].description, 'One line.');
});

test('secrets round-trip and passwords verify', () => {
  const blob = encrypt('sk-ant-test-value');
  assert.notEqual(blob, 'sk-ant-test-value');
  assert.equal(decrypt(blob), 'sk-ant-test-value');
  const hash = hashPassword('correct horse');
  assert.ok(verifyPassword('correct horse', hash));
  assert.ok(!verifyPassword('wrong horse', hash));
});
