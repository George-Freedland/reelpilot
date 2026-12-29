import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { all, get, run, now } from './db.js';
import { OPTIONS } from './config.js';
import { emit } from './events.js';
import * as llm from './llm.js';
import { platforms } from './platforms/index.js';
import { normalizeStyle, ANIMATIONS, FONTS, FORMATS } from './studio/render.js';
import { createCampaign, planCampaign, makeVideo, savedStyle, videoFolder, KIND_NAMES } from './library.js';
import { describeGenerator, generatorOf } from './generator.js';
import { currentSuggestions } from './insights.js';

// The assistant on the Home page: a chat that works inside one project. It can
// make videos (saved in the project's video folder and added to its library)
// and start campaigns on that project's accounts.
//
// It runs on the user's own API key. The conversation is stored exactly as it
// is sent and is only ever appended to; the system prompt is fixed when a chat
// starts. Current models check both, so nothing here edits earlier turns.

const MAX_TOKENS = 16000;
const MAX_STEPS = 24; // model calls per message from the person

// --- tools ----------------------------------------------------------------------

const scene = {
  type: 'object',
  properties: {
    kicker: { type: 'string', description: 'Small label above the headline, a few words. Optional.' },
    headline: { type: 'string', description: 'The big line, ideally under 8 words. Wrap the words to emphasise in *asterisks* to colour them.' },
    body: { type: 'string', description: 'One supporting sentence. Optional.' },
    bullets: { type: 'array', items: { type: 'string' }, description: 'Up to 4 short points, shown as a checklist. Optional.' },
    image: { type: 'string', description: 'File name of a picture in the project\'s video folder (png, jpg, webp), for example a screenshot. Optional.' },
    seconds: { type: 'number', description: 'How long the scene stays up, 1 to 12. Leave out to size it to the amount of text.' },
    align: { type: 'string', enum: ['center', 'left'] },
    animation: { type: 'string', enum: ANIMATIONS },
  },
  required: ['headline'],
};

const style = {
  type: 'object',
  description: 'Colours as #rrggbb. Leave out any field to keep the project\'s saved look.',
  properties: {
    brand: { type: 'string', description: 'Name shown small at the bottom of every scene.' },
    background: { type: 'string' },
    background2: { type: 'string', description: 'Second colour of the background gradient.' },
    text: { type: 'string' },
    accent: { type: 'string', description: 'Colour of emphasised words, ticks and the progress bar.' },
    font: { type: 'string', enum: Object.keys(FONTS) },
  },
};

export const TOOLS = [
  {
    name: 'get_project',
    description: 'Read the project this chat works in: its social accounts (with their ids and whether each is connected), its saved video look, its video folder and the files available there, and today\'s date. Call it before using account ids or file names.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'list_videos',
    description: 'List the videos in this project\'s library, newest first, with their ids, text, length and where each has been posted.',
    input_schema: { type: 'object', properties: { limit: { type: 'integer', description: 'How many to return, default 20.' } } },
  },
  {
    name: 'create_video',
    description: 'Make a short video from a storyboard of text scenes and save it as an MP4 in the project\'s video folder. It is added to the library and can then be posted with start_campaign. Rendering takes roughly as long as the video itself.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'The post\'s hook line; also the YouTube title and the file name.' },
        description: { type: 'string', description: 'The post text that goes out with the video.' },
        hashtags: { type: 'string', description: 'Space-separated, for example "#startups #founders".' },
        format: { type: 'string', enum: Object.keys(FORMATS), description: 'vertical (1080x1920, the default, for Reels, TikTok and Shorts), square or landscape.' },
        scenes: { type: 'array', items: scene },
        style,
        audio: { type: 'string', description: 'File name of a music track in the project\'s video folder (mp3, m4a, wav). Optional; the video is silent without it.' },
        studio: { type: 'object', description: 'Only for a project whose get_project result has videoGenerator: what that generator should make, written as its `input` says. When given, the video is made by the generator and scenes, format, style and audio are ignored.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'update_video_text',
    description: 'Change the title, description or hashtags of a library video. Only the fields you pass are changed.',
    input_schema: {
      type: 'object',
      properties: { videoId: { type: 'integer' }, title: { type: 'string' }, description: { type: 'string' }, hashtags: { type: 'string' } },
      required: ['videoId'],
    },
  },
  {
    name: 'save_style',
    description: 'Save the default look for videos made in this project, so later videos match without repeating the colours.',
    input_schema: style,
  },
  {
    name: 'start_campaign',
    description: 'Start a campaign: send one thing to this project\'s accounts. Usually that is a library video with its text. It can also go out as a picture taken from the video, or as text only (X and LinkedIn take text-only posts; Instagram, TikTok and YouTube do not). A real campaign publishes on the person\'s accounts, so the app shows them an approve/decline card first and this call waits for their answer. A dry run goes through every step on the real site and stops before the final post button; it needs no approval.',
    input_schema: {
      type: 'object',
      properties: {
        videoId: { type: 'integer', description: 'The library video. Leave out for a text-only campaign.' },
        format: { type: 'string', enum: ['video', 'picture', 'text'], description: 'How it goes out. Default: video when there is a video, text otherwise.' },
        title: { type: 'string', description: 'Leave out to use the video\'s title.' },
        description: { type: 'string', description: 'The body of the post. Leave out to use the video\'s description.' },
        hashtags: { type: 'string', description: 'Leave out to use the video\'s hashtags.' },
        pictureAt: { type: 'number', description: 'For a picture: the second of the video the picture is taken from.' },
        accountIds: { type: 'array', items: { type: 'integer' }, description: 'Leave out to send to every connected account in the project that takes this format.' },
        name: { type: 'string', description: 'A short name for the campaign. Leave out to use the title.' },
        warmupMinutes: { type: 'number', description: 'Optional feed warm-up: watch the Reels, For You or Shorts feed on each account that has one for this many minutes (1 to 15) before its post goes out, liking a few clips. Only when the person asks for a warm-up.' },
        dryRun: { type: 'boolean' },
        scheduledAt: { type: 'string', description: 'ISO 8601 time to start at. Leave out to start now.' },
      },
      required: ['dryRun'],
    },
  },
  {
    name: 'get_queue',
    description: 'Read the most recent posts in this project, each with its campaign and its status (queued, uploading, published, failed and so on), any error, and the link once published.',
    input_schema: { type: 'object', properties: { limit: { type: 'integer', description: 'Default 20.' } } },
  },
  {
    name: 'get_analytics',
    description: 'Read the latest views, likes, comments and shares for this project\'s published posts, in total, by platform and by campaign, with suggestions worked out from those numbers for what to post next.',
    input_schema: { type: 'object', properties: {} },
  },
];

const LABELS = {
  get_project: 'Looking at the project',
  list_videos: 'Reading the video library',
  create_video: 'Making a video',
  update_video_text: 'Updating post text',
  save_style: 'Saving the project look',
  start_campaign: 'Starting a campaign',
  get_queue: 'Checking the campaigns',
  get_analytics: 'Reading analytics',
};

/** Real posting happens on the person's accounts, so they confirm each campaign. */
const needsApproval = (call) => call.name === 'start_campaign' && call.input?.dryRun !== true;

function systemPrompt(project) {
  return `You are the assistant built into ReelPilot, a local app that makes short videos and posts them to a person's social accounts through their own signed-in browser.

This chat belongs to one project: "${project.name}". Everything you make is saved in this project, and everything you post goes only to this project's accounts. Other projects have their own chats and you cannot reach them from here, so if the person asks for something in another project, tell them to switch project at the top of the page.

What your tools do:
- get_project, list_videos, get_queue and get_analytics read the project. Account ids, video ids and file names come from these; read before you use one.
- create_video renders a storyboard of text scenes into an MP4 in the project's video folder and adds it to the library. Pictures and music can be used when the person has put the files in that folder. If get_project shows a videoGenerator, the project has its own way of making videos: use it by passing studio (written as videoGenerator.input says) unless the person asks for a plain text video.
- update_video_text and save_style change saved text and the project's default look.
- start_campaign posts on the person's real accounts: a video, a picture taken from a video, or text only. The app shows them an approve or decline card, so call the tool when they have asked for it rather than asking again in text. A dry run needs no approval and is the safe way to check a platform still works.

Making videos people watch to the end:
- The first scene is the hook: one plain claim or question in a few words. One idea per scene, then a last scene that says what to do next.
- Five to eight scenes and 15 to 35 seconds suits Reels, TikTok and Shorts unless the person asks otherwise.
- Use only facts, numbers, prices and offers the person gave you or that are in the project. If the video needs one you do not have, ask for it instead of inventing it.
- Keep the project's saved look unless they ask for a change. When they settle on a new look, save it.
- Write the title, description and hashtags that go out with the post as well, in the same voice.

When the person asks to post without saying where, leave accountIds out so it goes to every connected account in this project that takes that format. If an account they want is not connected, say so; they connect accounts on the Accounts page.

Write short, plain replies. After a tool finishes, say in a sentence or two what happened and what comes next. The app already shows a card for each video and each campaign, so do not repeat file paths or lists the person can see.`;
}

// --- chats ------------------------------------------------------------------------

const running = new Map(); // chatId -> AbortController
const progress = new Map(); // tool_use id -> 0..1 while a video renders

const touch = (chatId, fields = {}) => {
  const keys = Object.keys(fields);
  run(`UPDATE chats SET ${keys.map((k) => `${k} = ?`).join(', ')}${keys.length ? ', ' : ''}updated_at = ? WHERE id = ?`, ...Object.values(fields), now(), chatId);
};
const notify = (chat, extra = {}) => emit(chat.user_id, 'chat', { chatId: chat.id, ...extra });
const chatById = (id) => get('SELECT * FROM chats WHERE id = ?', id);
const blocks = (row) => JSON.parse(row.content);
const append = (chatId, role, content, cred) => run(
  'INSERT INTO chat_messages (chat_id, role, content, model, key_id) VALUES (?, ?, ?, ?, ?)',
  chatId, role, JSON.stringify(content), cred?.model ?? null, cred?.keyId ?? null,
);

export function createChat(userId, project) {
  const { lastInsertRowid } = run('INSERT INTO chats (user_id, project_id, system) VALUES (?, ?, ?)', userId, project.id, systemPrompt(project));
  return chatById(lastInsertRowid);
}

/** Adds the person's message and starts the assistant's reply in the background. */
export function send(chat, { text, keyId, model }) {
  if (running.has(chat.id) || chat.status === 'running') throw new Error('The assistant is still working on the last message.');
  if (chat.status === 'awaiting_approval') throw new Error('Approve or decline the pending action first.');
  if (keyId != null) llm.credentials(chat.user_id, { keyId }); // throws if the key is gone
  closeOpenCalls(chat.id);
  append(chat.id, 'user', [{ type: 'text', text }]);
  touch(chat.id, { title: chat.title || text.replace(/\s+/g, ' ').slice(0, 70), key_id: keyId ?? null, model: model || null, status: 'running', error: null });
  loop(chat.id);
}

/** The person's answer to an approve/decline card. */
export function resolveApproval(chat, approve) {
  if (chat.status !== 'awaiting_approval') throw new Error('Nothing is waiting for approval in this chat.');
  touch(chat.id, { status: 'running' });
  const calls = lastCalls(chat.id);
  const controller = new AbortController();
  running.set(chat.id, controller);
  runTools(chat, calls, approve, controller.signal)
    .catch((err) => fail(chat.id, err))
    .finally(() => {
      running.delete(chat.id);
      if (chatById(chat.id)?.status === 'running') loop(chat.id);
    });
}

export function stop(chat) {
  running.get(chat.id)?.abort();
  if (chat.status === 'awaiting_approval' || !running.has(chat.id)) {
    closeOpenCalls(chat.id, 'The person stopped this before it ran.');
    touch(chat.id, { status: 'idle' });
    notify(chat);
  }
}

export function forget(chatId) {
  running.get(chatId)?.abort();
}

function lastCalls(chatId) {
  const row = get(`SELECT * FROM chat_messages WHERE chat_id = ? ORDER BY id DESC LIMIT 1`, chatId);
  return row?.role === 'assistant' ? blocks(row).filter((b) => b.type === 'tool_use') : [];
}

/** A turn that ended with tool calls and no results cannot be sent again as it is. */
function closeOpenCalls(chatId, why = 'This did not run: the chat was stopped first.') {
  const calls = lastCalls(chatId);
  if (calls.length) append(chatId, 'user', calls.map((c) => ({ type: 'tool_result', tool_use_id: c.id, is_error: true, content: why })));
}

function fail(chatId, err) {
  const aborted = err?.name === 'AbortError' || err instanceof Anthropic.APIUserAbortError || /^Stopped\.?$/.test(err?.message || '');
  closeOpenCalls(chatId);
  touch(chatId, aborted ? { status: 'idle' } : { status: 'error', error: llm.describe(err) });
  if (!aborted) console.error(`[chat ${chatId}]`, err?.message || err);
}

// --- the loop ---------------------------------------------------------------------

async function loop(chatId) {
  if (running.has(chatId)) return;
  const controller = new AbortController();
  running.set(chatId, controller);
  const first = chatById(chatId);
  notify(first);
  try {
    for (let step = 0; ; step += 1) {
      if (step >= MAX_STEPS) throw new Error('That took more steps than one message is allowed. Send another message to carry on.');
      const chat = chatById(chatId);
      if (!chat) return;
      const cred = OPTIONS.aiStandIn ? { model: chat.model || 'stand-in', keyId: null } : llm.credentials(chat.user_id, { keyId: chat.key_id ?? undefined, model: chat.model || undefined });
      const message = await callModel(chat, cred, controller.signal);
      llm.logUsage(chat.user_id, 'chat', cred.model, message.usage);

      if (message.stop_reason === 'refusal') {
        touch(chatId, { status: 'error', error: 'The model declined to answer that. Try wording it differently.' });
        return;
      }
      const content = afterFallback(message.content);
      if (content.length) append(chatId, 'assistant', content, cred);
      notify(chat);

      if (message.stop_reason === 'pause_turn') continue;
      if (message.stop_reason === 'max_tokens') throw new Error('The reply was cut off for length. Ask for it in smaller pieces.');
      const calls = content.filter((b) => b.type === 'tool_use');
      if (message.stop_reason !== 'tool_use' || !calls.length) {
        closeOpenCalls(chatId);
        touch(chatId, { status: 'idle' });
        return;
      }
      if (calls.some(needsApproval)) {
        touch(chatId, { status: 'awaiting_approval' });
        return;
      }
      await runTools(chat, calls, true, controller.signal);
    }
  } catch (err) {
    fail(chatId, err);
  } finally {
    running.delete(chatId);
    const chat = chatById(chatId);
    if (chat) notify(chat);
  }
}

/**
 * If a safety classifier handed the turn to a fallback model part-way, what the
 * first model had produced before the hand-over must not be sent back or run.
 */
function afterFallback(content) {
  const cut = content.map((b) => b.type).lastIndexOf('fallback');
  if (cut < 0) return content;
  return content.filter((b, i) => i >= cut || !['thinking', 'redacted_thinking', 'tool_use'].includes(b.type));
}

function history(chatId, cred, withoutThinking = false) {
  const rows = all('SELECT * FROM chat_messages WHERE chat_id = ? ORDER BY id', chatId);
  // Reasoning blocks only mean something to the model and key that wrote them.
  // If this chat has changed either, send it without any of them (removing all
  // of them is always valid; removing some is not).
  const mixed = rows.some((r) => r.role === 'assistant' && (r.model !== cred.model || (r.key_id ?? null) !== (cred.keyId ?? null)));
  const drop = withoutThinking || mixed;
  return rows
    .map((r) => ({ role: r.role, content: drop ? blocks(r).filter((b) => !['thinking', 'redacted_thinking'].includes(b.type)) : blocks(r) }))
    .filter((m) => m.content.length);
}

const usesAdaptiveThinking = (model) => /^claude-(fable|mythos|opus|sonnet|haiku)-5/.test(model) || /^claude-(opus|sonnet)-4-[6-8]/.test(model);

async function callModel(chat, cred, signal) {
  const onText = (delta) => emit(chat.user_id, 'chat-delta', { chatId: chat.id, text: delta });
  if (OPTIONS.aiStandIn) {
    const standIn = (await import(pathToFileURL(path.resolve(OPTIONS.aiStandIn)).href)).default;
    return standIn({ system: chat.system, tools: TOOLS, messages: history(chat.id, cred) });
  }

  const request = (messages) => {
    const params = {
      model: cred.model,
      max_tokens: MAX_TOKENS,
      // The system prompt and tool list are the same on every request of a chat, so they can be cached.
      system: [{ type: 'text', text: chat.system, cache_control: { type: 'ephemeral' } }],
      tools: TOOLS,
      messages,
    };
    if (usesAdaptiveThinking(cred.model)) {
      params.thinking = { type: 'adaptive' };
      params.output_config = { effort: 'medium' };
    }
    return params;
  };
  const attempts = [];
  // 1. With a server-side fallback, so a declined request is retried on another model in the same call.
  if (llm.supportsFallback(cred.model)) {
    attempts.push(() => cred.client.beta.messages.stream(
      { ...request(history(chat.id, cred)), betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { signal },
    ));
  }
  // 2. Plainly. 3. Without earlier reasoning blocks, for a chat they no longer fit.
  attempts.push(() => cred.client.messages.stream(request(history(chat.id, cred)), { signal }));
  attempts.push(() => cred.client.messages.stream(request(history(chat.id, cred, true)), { signal }));

  for (let i = 0; ; i += 1) {
    try {
      const stream = attempts[i]();
      stream.on('text', onText);
      return await stream.finalMessage();
    } catch (err) {
      if (!(err instanceof Anthropic.BadRequestError) || i === attempts.length - 1) throw err;
    }
  }
}

async function runTools(chat, calls, approved, signal) {
  const results = [];
  for (const call of calls) {
    if (signal.aborted) {
      results.push({ type: 'tool_result', tool_use_id: call.id, is_error: true, content: 'The person stopped this before it ran.' });
      continue;
    }
    if (needsApproval(call) && !approved) {
      results.push({ type: 'tool_result', tool_use_id: call.id, is_error: true, content: 'The person declined this in the app. Do not try it again unless they ask.' });
      continue;
    }
    notify(chat, { toolId: call.id, progress: 0 });
    try {
      const out = await TOOL_RUNNERS[call.name]?.(chat, call.input || {}, { id: call.id, signal })
        ?? raise(new Error(`There is no tool called ${call.name}.`));
      results.push({ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(out) });
    } catch (err) {
      results.push({ type: 'tool_result', tool_use_id: call.id, is_error: true, content: String(err?.message || err) });
    } finally {
      progress.delete(call.id);
    }
  }
  append(chat.id, 'user', results);
  notify(chat);
  emit(chat.user_id, 'changed', { kind: 'chat' });
}

function raise(err) {
  throw err;
}

// --- what each tool does ------------------------------------------------------------

const projectOf = (chat) => get('SELECT * FROM projects WHERE id = ?', chat.project_id) || raise(new Error('This chat\'s project was deleted.'));
const int = (v, fallback, min, max) => Math.max(min, Math.min(max, Number.isFinite(Number(v)) ? Math.round(Number(v)) : fallback));
const accountLine = (a) => ({
  id: a.id, platform: platforms[a.platform]?.name || a.platform, name: a.label, handle: a.handle || null,
  connected: a.status === 'connected', takes: (platforms[a.platform]?.kinds || ['video']).map((k) => (k === 'image' ? 'picture' : k)), canWarmUp: !!platforms[a.platform]?.feed,
});

const TOOL_RUNNERS = {
  async get_project(chat) {
    const project = projectOf(chat);
    // The project's own generator, when it has one: new videos should be asked of it.
    const videoGenerator = generatorOf(project) ? await describeGenerator(project).catch((err) => ({ error: err.message })) : undefined;
    const dir = videoFolder(project);
    const files = fs.readdirSync(dir).filter((f) => /\.(png|jpe?g|webp|gif|mp3|m4a|wav|aac|ogg)$/i.test(f)).slice(0, 60);
    return {
      project: project.name,
      today: new Date().toISOString().slice(0, 10),
      accounts: all('SELECT * FROM accounts WHERE project_id = ? ORDER BY platform, id', project.id).map(accountLine),
      videosInLibrary: get('SELECT COUNT(*) AS n FROM videos WHERE project_id = ?', project.id).n,
      videoFolder: dir,
      picturesAndMusicInFolder: files,
      savedLook: savedStyle(project),
      ...(videoGenerator ? { videoGenerator } : {}),
    };
  },

  list_videos(chat, input) {
    const rows = all('SELECT * FROM videos WHERE project_id = ? ORDER BY id DESC LIMIT ?', chat.project_id, int(input.limit, 20, 1, 100));
    return {
      videos: rows.map((v) => ({
        id: v.id, title: v.title, description: v.description, hashtags: v.hashtags,
        seconds: v.duration ? Math.round(v.duration) : null, file: v.file_path,
        posted: all(
          `SELECT a.label, x.platform, x.status FROM posts x JOIN accounts a ON a.id = x.account_id
           WHERE x.video_id = ? AND x.status IN ('published', 'queued', 'uploading', 'warming_up')`, v.id,
        ).map((p) => `${platforms[p.platform]?.name || p.platform} (${p.label}): ${p.status}`),
      })),
    };
  },

  async create_video(chat, input, { id, signal }) {
    const { video, file, storyboard, studio } = await makeVideo(projectOf(chat), input, {
      signal,
      onNote: (line) => notify(chat, { toolId: id, note: line }),
      onProgress: (fraction) => {
        progress.set(id, fraction);
        notify(chat, { toolId: id, progress: fraction });
      },
    });
    if (studio) return { videoId: video.id, title: video.title, file, seconds: Math.round((video.duration || 0) * 10) / 10, madeBy: 'the project\'s video generator' };
    return { videoId: video.id, title: video.title, file, seconds: Math.round(storyboard.duration * 10) / 10, scenes: storyboard.scenes.length, format: storyboard.format };
  },

  update_video_text(chat, input) {
    const v = get('SELECT * FROM videos WHERE id = ? AND project_id = ?', Number(input.videoId), chat.project_id)
      || raise(new Error(`Video ${input.videoId} is not in this project.`));
    const next = {
      title: input.title === undefined ? v.title : String(input.title).trim().slice(0, 300),
      description: input.description === undefined ? v.description : String(input.description).trim().slice(0, 5000),
      hashtags: input.hashtags === undefined ? v.hashtags : String(input.hashtags).trim().slice(0, 1000),
    };
    run('UPDATE videos SET title = ?, description = ?, hashtags = ? WHERE id = ?', next.title, next.description, next.hashtags, v.id);
    return { videoId: v.id, ...next };
  },

  save_style(chat, input) {
    const project = projectOf(chat);
    const look = normalizeStyle(input, savedStyle(project));
    run('UPDATE projects SET style = ? WHERE id = ?', JSON.stringify(look), project.id);
    return { savedLook: look };
  },

  async start_campaign(chat, input) {
    const project = projectOf(chat);
    const out = await createCampaign(project, campaignInput(input));
    return {
      campaignId: out.campaignId, campaign: out.name, queuedPosts: out.postIds.length, postIds: out.postIds, dryRun: out.dryRun, scheduledAt: out.scheduledAt,
      posts: out.posts.map((p) => `${platforms[p.account.platform].name} (${p.account.label}): ${KIND_NAMES[p.kind]}`),
      note: 'The posts are queued and run one account at a time. Use get_queue later to see how they went.',
    };
  },

  get_queue(chat, input) {
    return {
      posts: all(
        `SELECT x.id, x.status, x.platform, x.kind, x.dry_run, x.error, x.post_url, x.scheduled_at, x.finished_at, c.id AS campaign_id, c.name AS title, a.label
         FROM posts x JOIN campaigns c ON c.id = x.campaign_id JOIN accounts a ON a.id = x.account_id
         WHERE x.project_id = ? AND c.imported = 0 ORDER BY x.id DESC LIMIT ?`, chat.project_id, int(input.limit, 20, 1, 100),
      ).map((p) => ({
        postId: p.id, campaignId: p.campaign_id, campaign: p.title, format: KIND_NAMES[p.kind], where: `${platforms[p.platform]?.name || p.platform} (${p.label})`, status: p.status,
        dryRun: !!p.dry_run, error: p.error || undefined, link: p.post_url || undefined, scheduledAt: p.scheduled_at || undefined, finishedAt: p.finished_at || undefined,
      })),
    };
  },

  async get_analytics(chat) {
    const every = all(
      `SELECT x.platform, x.kind, x.title AS post_title, x.finished_at, c.imported, c.id AS campaign_id, c.name AS title, m.views, m.likes, m.comments, m.shares
       FROM posts x JOIN campaigns c ON c.id = x.campaign_id
       LEFT JOIN metrics m ON m.id = (SELECT MAX(id) FROM metrics WHERE post_id = x.id)
       WHERE x.project_id = ? AND x.status = 'published'`, chat.project_id,
    );
    const rows = every.filter((r) => !r.imported);
    // Posts that were on the accounts before ReelPilot, most viewed first.
    const earlier = every.filter((r) => r.imported).sort((a, b) => (b.views || 0) - (a.views || 0));
    const tally = (list) => ({
      posts: list.length,
      ...Object.fromEntries(['views', 'likes', 'comments', 'shares'].map((k) => [k, list.some((r) => r[k] != null) ? list.reduce((n, r) => n + (r[k] || 0), 0) : null])),
    });
    const group = (key, name) => Object.values(rows.reduce((acc, r) => {
      (acc[r[key]] ||= { name: name(r), rows: [] }).rows.push(r);
      return acc;
    }, {})).map((g) => ({ name: g.name, ...tally(g.rows) }));
    return {
      totals: tally(rows),
      byPlatform: group('platform', (r) => platforms[r.platform]?.name || r.platform),
      byCampaign: group('campaign_id', (r) => r.title).sort((a, b) => b.views - a.views).slice(0, 30),
      earlierPosts: earlier.length ? {
        ...tally(earlier),
        mostViewed: earlier.slice(0, 15).map((r) => ({
          platform: platforms[r.platform]?.name || r.platform, format: KIND_NAMES[r.kind], text: r.post_title || undefined, postedAt: r.finished_at || undefined,
          views: r.views, likes: r.likes, comments: r.comments,
        })),
      } : undefined,
      suggestions: (await currentSuggestions(chat.project_id))?.items || [],
      note: rows.length ? undefined : 'Nothing has been published from this project with ReelPilot yet.',
    };
  },
};

/** A start_campaign call in the shape the library takes. */
const campaignInput = (i) => ({
  name: i.name, videoId: i.videoId, title: i.title, description: i.description, hashtags: i.hashtags, pictureAt: i.pictureAt,
  kind: { video: 'video', picture: 'image', image: 'image', text: 'text' }[i.format],
  accountIds: i.accountIds, allConnected: !i.accountIds?.length, dryRun: i.dryRun === true, scheduledAt: i.scheduledAt,
  warmupMinutes: i.warmupMinutes,
});

// --- what the page shows ------------------------------------------------------------

function approvalSummary(chat, call) {
  const project = projectOf(chat);
  try {
    const plan = planCampaign(project, campaignInput(call.input || {}));
    const kinds = [...new Set(plan.posts.map((p) => p.kind))];
    return {
      title: `Post ${kinds.length === 1 ? `a ${KIND_NAMES[kinds[0]]} post` : 'this'} to ${plan.posts.length} ${project.name} account${plan.posts.length === 1 ? '' : 's'}`,
      lines: [
        `Campaign: ${plan.name}`,
        ...(plan.video ? [`Video: ${plan.video.title || plan.video.original_name}`] : []),
        `Where: ${plan.posts.map((p) => `${platforms[p.account.platform].name} (${p.account.label})${kinds.length > 1 ? `, ${KIND_NAMES[p.kind]}` : ''}`).join('; ')}`,
        `Text: ${(plan.posts[0].caption || plan.posts[0].title).replace(/\s+/g, ' ').slice(0, 160)}`,
        ...(plan.posts.some((p) => p.warmupMinutes) ? [`Warm-up first: ${plan.posts.find((p) => p.warmupMinutes).warmupMinutes} min on the feed of ${plan.posts.filter((p) => p.warmupMinutes).map((p) => platforms[p.account.platform].name).join(', ')}`] : []),
        plan.scheduledAt ? `Starts ${new Date(plan.scheduledAt).toLocaleString()}` : 'Starts as soon as you approve',
      ],
      warning: plan.posts.some((p) => p.account.status !== 'connected') ? 'Some of these accounts are not connected; their posts will stop at "Signed out".' : null,
      approveLabel: 'Approve and post',
    };
  } catch (err) {
    return { title: LABELS[call.name], lines: [String(err.message)], warning: 'This cannot run as asked. Decline it and tell the assistant what to change.', approveLabel: 'Approve anyway' };
  }
}

/** The conversation as the page shows it: text, tool activity and pending approvals. */
export function view(chat) {
  const items = [];
  const tools = new Map();
  for (const row of all('SELECT * FROM chat_messages WHERE chat_id = ? ORDER BY id', chat.id)) {
    for (const b of blocks(row)) {
      if (b.type === 'text' && b.text.trim()) items.push({ kind: row.role, text: b.text });
      else if (b.type === 'tool_use') {
        const item = { kind: 'tool', id: b.id, name: b.name, label: LABELS[b.name] || b.name, state: 'running', detail: toolDetail(b) };
        tools.set(b.id, item);
        items.push(item);
      } else if (b.type === 'tool_result' && tools.has(b.tool_use_id)) {
        const item = tools.get(b.tool_use_id);
        item.state = b.is_error ? 'error' : 'done';
        // Some results are written for the model; the page says the same thing in the person's terms.
        if (b.is_error) {
          const why = typeof b.content === 'string' ? b.content : 'It did not work.';
          item.error = /^The person declined/.test(why) ? 'You declined this.' : /^(The person stopped|This did not run)/.test(why) ? 'Stopped before it ran.' : why;
        }
        else {
          try {
            item.result = JSON.parse(b.content);
          } catch { /* not JSON: nothing extra to show */ }
        }
      }
    }
  }
  const waiting = chat.status === 'awaiting_approval';
  const pending = lastCalls(chat.id);
  for (const item of items) {
    if (item.kind !== 'tool' || item.state !== 'running') continue;
    const call = pending.find((c) => c.id === item.id);
    if (waiting && call && needsApproval(call)) {
      item.state = 'approval';
      item.approval = approvalSummary(chat, call);
    } else if (waiting || !running.has(chat.id)) item.state = waiting ? 'waiting' : 'stopped';
    else item.progress = progress.get(item.id) ?? null;
  }
  if (items.some((i) => i.result?.videoId)) {
    for (const item of items) {
      if (!item.result?.videoId) continue;
      const v = get('SELECT id, title, duration, has_thumb FROM videos WHERE id = ? AND project_id = ?', item.result.videoId, chat.project_id);
      item.video = v ? { id: v.id, title: v.title, duration: v.duration, hasThumb: !!v.has_thumb } : null;
    }
  }
  return {
    chat: { id: chat.id, projectId: chat.project_id, title: chat.title, status: chat.status, error: chat.error, keyId: chat.key_id, model: chat.model, updatedAt: chat.updated_at },
    items,
  };
}

function toolDetail(call) {
  const i = call.input || {};
  if (call.name === 'create_video') return `${i.title || 'Untitled'} · ${Array.isArray(i.scenes) ? i.scenes.length : 0} scenes`;
  if (call.name === 'start_campaign') return `${i.format || (i.videoId ? 'video' : 'text')}${i.dryRun === true ? ' · dry run' : ''}`;
  if (call.name === 'update_video_text') return i.title || '';
  return '';
}
