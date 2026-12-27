import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { get, run, all } from './db.js';
import { OPTIONS } from './config.js';
import { decrypt } from './crypto.js';
import { platforms } from './platforms/index.js';

// Every AI call in ReelPilot goes through this file. The design goal is to
// spend as few tokens as possible:
//   - uploads run on scripted selectors and never call a model when those work,
//   - the model is only asked small, single-shot questions with a JSON answer,
//   - answers that can be reused (a selector that worked) are stored.
// Each user supplies their own Anthropic API key and chooses their own model.

export const DEFAULT_MODEL = 'claude-opus-5-6';

// Shown when the live model list cannot be fetched. Prices are USD per million tokens.
export const KNOWN_MODELS = [
  { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', input: 4, output: 20, note: 'Most reliable at finding the right button' },
  { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', input: 2, output: 10, note: 'Half the price of Opus' },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', input: 0.1, output: 0.5, note: 'Cheapest by far' },
  { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', input: 8, output: 40, note: 'Most capable, most expensive' },
];

const price = (model) => KNOWN_MODELS.find((m) => model.startsWith(m.id)) || null;

export function estimateCost(model, inputTokens, outputTokens) {
  const p = price(model);
  return p ? (inputTokens * p.input + outputTokens * p.output) / 1e6 : null;
}

export class AiUnavailable extends Error {}

/**
 * Works out which key and model a request runs on.
 * With no keyId it is the user's active saved key; with no saved key at all it
 * falls back to whatever this machine is signed in with (ANTHROPIC_API_KEY or
 * an `ant auth login` profile).
 * @returns {{ client: Anthropic, model: string, keyId: number | null }}
 */
export function credentials(userId, { keyId, model } = {}) {
  const user = get('SELECT * FROM users WHERE id = ?', userId);
  const wanted = keyId || user.ai_key_id;
  const key = wanted ? get('SELECT * FROM ai_keys WHERE id = ? AND user_id = ?', wanted, userId) : null;
  if (keyId && !key) throw new AiUnavailable('That API key is no longer saved. Pick another one.');
  let client;
  if (key) client = new Anthropic({ apiKey: decrypt(key.key_enc) });
  else {
    try {
      client = new Anthropic();
    } catch {
      throw new AiUnavailable('No API key saved. Add one in Settings.');
    }
  }
  return { client, model: model || key?.model || user.ai_model || DEFAULT_MODEL, keyId: key?.id ?? null };
}

export const savedKeys = (userId) => {
  const active = get('SELECT ai_key_id FROM users WHERE id = ?', userId)?.ai_key_id;
  return all('SELECT id, label, provider, key_hint AS hint, model, created_at FROM ai_keys WHERE user_id = ? ORDER BY id', userId)
    .map((k) => ({ ...k, active: k.id === active }));
};

export async function listModels(userId, apiKey) {
  try {
    const client = apiKey ? new Anthropic({ apiKey }) : credentials(userId).client;
    const out = [];
    for await (const m of client.models.list({ limit: 100 })) {
      const known = price(m.id);
      out.push({ id: m.id, name: m.display_name || m.id, input: known?.input ?? null, output: known?.output ?? null, note: known?.note || '' });
    }
    return { live: true, models: out };
  } catch (err) {
    return { live: false, models: KNOWN_MODELS, error: describe(err) };
  }
}

/** Confirms a key works without spending tokens (listing models is free). */
export async function testKey(apiKey) {
  const client = new Anthropic({ apiKey });
  await client.models.list({ limit: 1 });
}

export function describe(err) {
  if (err instanceof AiUnavailable) return err.message;
  // With no saved key and nothing signed in on this machine, the SDK only finds out when it sends.
  if (/Could not resolve authentication method/i.test(err?.message || '')) return 'No API key saved. Add one under Settings → API keys.';
  if (err instanceof Anthropic.AuthenticationError) return 'The API key was rejected. Check it in Settings.';
  if (err instanceof Anthropic.PermissionDeniedError) return 'This API key is not allowed to use that model.';
  if (err instanceof Anthropic.NotFoundError) return 'That model is not available to this API key. Pick another in Settings.';
  if (err instanceof Anthropic.RateLimitError) return 'Rate limited by the API. Try again in a minute.';
  if (err instanceof Anthropic.APIConnectionError) return 'Could not reach the Anthropic API.';
  if (err instanceof Anthropic.APIError) return `API error ${err.status}: ${err.message}`;
  return err?.message || String(err);
}

// Haiku has no server-side refusal fallback; the others do.
export const supportsFallback = (model) => /^claude-(opus|sonnet|fable|mythos)-5/.test(model);

export function logUsage(userId, purpose, model, usage) {
  run(
    'INSERT INTO ai_usage (user_id, purpose, model, input_tokens, output_tokens) VALUES (?, ?, ?, ?, ?)',
    userId, purpose, model,
    (usage?.input_tokens || 0) + (usage?.cache_read_input_tokens || 0) + (usage?.cache_creation_input_tokens || 0),
    usage?.output_tokens || 0,
  );
}

/**
 * One request, one JSON object back.
 * @returns {Promise<object>} the parsed answer
 */
async function askJson(userId, purpose, { system, prompt, schema, maxTokens = 8000, effort = 'low', asked = false }) {
  const user = get('SELECT * FROM users WHERE id = ?', userId);
  // The background helpers run only with AI assist on. Something the person pressed a button for needs just a key.
  if (!asked && !user?.ai_enabled) throw new AiUnavailable('AI assist is turned off in Settings.');
  const { client, model } = credentials(userId);

  const params = {
    model,
    max_tokens: maxTokens,
    system,
    messages: [{ role: 'user', content: prompt }],
    // Most of these are small lookups, so the lowest effort keeps thinking tokens down.
    output_config: { effort, format: { type: 'json_schema', schema } },
  };

  let response;
  if (supportsFallback(model)) {
    try {
      // If a safety classifier declines, the API retries on a fallback model in the same call.
      response = await client.beta.messages.create({
        ...params,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      });
    } catch (err) {
      if (!(err instanceof Anthropic.BadRequestError)) throw err;
      response = await client.messages.create(params);
    }
  } else {
    response = await client.messages.create(params);
  }

  logUsage(userId, purpose, response.model || model, response.usage);

  if (response.stop_reason !== 'end_turn') {
    throw new Error(`The model returned no usable answer (${response.stop_reason}).`);
  }
  const text = response.content.filter((b) => b.type === 'text').at(-1)?.text;
  if (!text) throw new Error('The model returned an empty answer.');
  return JSON.parse(text);
}

/** Selector repair: which element on the page matches the goal? Returns its id or null. */
export function makeSelectorHelper(userId, platformName) {
  const user = get('SELECT ai_enabled FROM users WHERE id = ?', userId);
  if (!user?.ai_enabled) return null;
  return async (goal, elements) => {
    const answer = await askJson(userId, 'selector', {
      system:
        'You help a browser automation script that uploads a video to a social network on behalf of the signed-in account owner. '
        + 'The script could not find one element. You get the goal and a JSON list of the interactive elements visible on the page. '
        + 'Answer with the id of the single element that matches the goal, or null if none clearly does. Never guess: a wrong click can publish or discard a post.',
      prompt: `Site: ${platformName}\nGoal: ${goal}\n\nElements:\n${JSON.stringify(elements)}`,
      schema: {
        type: 'object',
        properties: { element_id: { type: ['integer', 'null'] } },
        required: ['element_id'],
        additionalProperties: false,
      },
      maxTokens: 4000,
    });
    return Number.isInteger(answer.element_id) && elements.some((e) => e.id === answer.element_id) ? answer.element_id : null;
  };
}

/** Rewrites one video's text for each chosen platform. */
export async function adaptCaptions(userId, video, platformIds) {
  const targets = platformIds.filter((id) => platforms[id]);
  const properties = {};
  for (const id of targets) {
    const p = platforms[id];
    properties[id] = {
      type: 'object',
      properties: {
        ...(p.usesTitle ? { title: { type: 'string' } } : {}),
        caption: { type: 'string' },
      },
      required: [...(p.usesTitle ? ['title'] : []), 'caption'],
      additionalProperties: false,
    };
  }
  const rules = targets.map((id) => {
    const p = platforms[id];
    return `- ${id} (${p.name}): ${p.usesTitle ? `title up to ${p.limits.title} characters, ` : ''}caption up to ${p.limits.caption} characters.`;
  }).join('\n');

  return askJson(userId, 'captions', {
    system:
      'You adapt one short video\'s post text for several social networks. Keep the creator\'s meaning, claims, links and voice; do not invent facts, numbers or offers. '
      + 'Write the way a person posts on each network: a hook first, short lines, hashtags at the end (3 to 5 on Instagram and TikTok, 1 or 2 on X, 3 on LinkedIn, in the description on YouTube). '
      + 'Stay inside each length limit. On X a link counts as 23 characters.',
    prompt: `Networks and limits:\n${rules}\n\nSource text:\nTitle: ${video.title}\nDescription: ${video.description}\nHashtags: ${video.hashtags}`,
    schema: { type: 'object', properties, required: targets, additionalProperties: false },
    maxTokens: 16000,
  });
}

/** Turns a project's numbers into a few ideas for what to post next. */
export async function writeSuggestions(userId, facts) {
  const { suggestions } = await askJson(userId, 'suggestions', {
    system:
      'You advise one creator on what to post next on their social accounts, from their own results. '
      + 'Give 3 to 5 suggestions for the next campaigns: what subject or angle to repeat, which platform and format (video, picture from the video, text only) to use, when to post, what to change in the text or hashtags. '
      + 'Base every suggestion on the numbers given and name the number that supports it. Do not invent results, audiences or trends that are not in the data. '
      + 'With few campaigns, say what to try next to learn the most, rather than drawing conclusions. '
      + 'Each suggestion has a title of at most 8 words that says what to do, and a detail of one or two plain sentences. No hashtags or emoji in the titles.',
    prompt: `Results so far, as JSON:\n${JSON.stringify(facts, null, 1)}`,
    schema: {
      type: 'object',
      properties: {
        suggestions: {
          type: 'array',
          items: { type: 'object', properties: { title: { type: 'string' }, detail: { type: 'string' } }, required: ['title', 'detail'], additionalProperties: false },
        },
      },
      required: ['suggestions'],
      additionalProperties: false,
    },
    maxTokens: 4000,
  });
  return suggestions.slice(0, 5).map((s) => ({ title: String(s.title).slice(0, 120), detail: String(s.detail).slice(0, 600) }));
}

/** Throws AiUnavailable when there is no key to run a model on. */
export function ready(userId) {
  if (!OPTIONS.aiStandIn) credentials(userId);
}

/**
 * Whole campaigns for the project, written from its numbers: text, format,
 * platforms, and a library video or the scenes of a new one.
 * @returns {Promise<object[]>} ideas as the model wrote them; drafts.js checks and tidies each one
 */
export async function writeCampaigns(userId, facts, count, platformIds) {
  if (OPTIONS.aiStandIn) {
    // Tests swap the model for a script, so they need no key and spend nothing.
    const standIn = await import(pathToFileURL(path.resolve(OPTIONS.aiStandIn)).href);
    return standIn.campaigns(facts, count);
  }
  const text = { type: 'string' };
  const { campaigns } = await askJson(userId, 'campaigns', {
    asked: true,
    effort: 'medium',
    maxTokens: 16000,
    system:
      'You plan the next social media campaigns for one creator or brand, from their own results. '
      + 'You are given the campaigns they sent with each post\'s numbers, the posts that were on their accounts before (earlierPosts), findings worked out from those numbers, the videos in their library, and their connected accounts with the formats each takes.\n\n'
      + `Write exactly ${count} campaign${count === 1 ? '' : 's'}, ready to post${count === 1 ? '' : ', each on a different subject or angle'}. For each one:\n`
      + '- name: a short working name, at most 8 words.\n'
      + '- why: one or two plain sentences naming the numbers the idea rests on (which post or campaign did well, on which platform, in which format). With little data, say what posting it will teach them. Never invent a result.\n'
      + '- format: "video", "picture" (one frame of the video) or "text".\n'
      + '- platforms: where it goes, chosen from their connected accounts, and only platforms that take that format.\n'
      + '- title: the hook, at most 90 characters, no hashtags. It is the first line of the post and the YouTube title.\n'
      + '- description: the post text, one to four short sentences in the voice of their own earlier text, ending with a question or a call to action where that fits. No hashtags here.\n'
      + '- hashtags: three to six, separated by spaces, each starting with #. Reuse the ones attached to their better posts.\n'
      + '- For "video" and "picture", give the video one of two ways. Either videoId: a library video that fits the idea and has been posted little (never the same video in two campaigns), with scenes []. Or scenes for a new video, with videoId null: three to six text scenes that open on the hook and end on the call to action, 10 to 25 seconds in total. A scene has a headline of at most 8 words (wrap the words to emphasise in *asterisks*), and may have a kicker (a few words above it), a body sentence, up to four bullets, and seconds (use 0 to let the length follow the text). Use empty strings and empty lists for what a scene does not use.\n'
      + '- For "text": videoId null and scenes [].\n'
      + (facts.videoGenerator
        ? '- This project has its own video generator, described in videoGenerator. A new video for this project is made by it, not from scenes: give studio, a JSON object written as text that follows videoGenerator.input exactly and uses only choices it lists, with videoId null and scenes []. Write the title, description and hashtags to fit what that video shows. Prefer what the generator offers that has been posted least on the chosen platforms (compare with the titles of their earlier posts), unless the numbers say to repeat something. When a library video is used instead, studio is "".\n\n'
        : '- studio: always "".\n\n')
      + 'Lean on what worked (subject, platform, format) without copying an old post word for word. Most campaigns should use what performs best; one may be an experiment with something untried, and its why says so. '
      + 'Write in the language of their existing posts. Do not promise offers, quote people, or state facts about the brand or its products that are not in the data.',
    prompt: `Their results and material, as JSON:\n${JSON.stringify(facts, null, 1)}`,
    schema: {
      type: 'object',
      properties: {
        campaigns: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: text, why: text,
              format: { type: 'string', enum: ['video', 'picture', 'text'] },
              platforms: { type: 'array', items: { type: 'string', enum: platformIds } },
              title: text, description: text, hashtags: text,
              videoId: { type: ['integer', 'null'] },
              studio: text,
              scenes: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { kicker: text, headline: text, body: text, bullets: { type: 'array', items: text }, seconds: { type: 'number' } },
                  required: ['kicker', 'headline', 'body', 'bullets', 'seconds'],
                  additionalProperties: false,
                },
              },
            },
            required: ['name', 'why', 'format', 'platforms', 'title', 'description', 'hashtags', 'videoId', 'studio', 'scenes'],
            additionalProperties: false,
          },
        },
      },
      required: ['campaigns'],
      additionalProperties: false,
    },
  });
  return Array.isArray(campaigns) ? campaigns : [];
}

/**
 * One comment for the clip on screen during a warm-up, from its caption.
 * @returns {Promise<string>} the comment, or '' when there is nothing fitting to say
 */
export async function writeComment(userId, { platform, clip, brand }) {
  if (OPTIONS.aiStandIn) {
    const standIn = await import(pathToFileURL(path.resolve(OPTIONS.aiStandIn)).href);
    return standIn.comment ? standIn.comment({ platform, clip, brand }) : '';
  }
  const { comment } = await askJson(userId, 'comment', {
    asked: true,
    maxTokens: 2000,
    system:
      'You write one comment that a viewer leaves under a short video, as the account described. You are given only the video\'s caption.\n'
      + 'Write a single short reaction to what the caption says, at most 90 characters, in the caption\'s language, the way a person types: specific to this clip, friendly, no selling. '
      + 'No links, no hashtags, no @mentions, no mention of the account\'s own brand or content, no questions asking people to follow or visit anything, and at most one emoji.\n'
      + 'Return an empty string instead when the caption is too thin to react to, or the clip is about news, politics, religion, health, death, a crime or an accident, involves children, is an advert or a giveaway, or anything else where a stranger\'s remark could be unwelcome.',
    prompt: `Platform: ${platform}\nThe account commenting: ${brand}\n\nCaption of the video:\n${String(clip).slice(0, 600)}`,
    schema: { type: 'object', properties: { comment: { type: 'string' } }, required: ['comment'], additionalProperties: false },
  });
  return String(comment || '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

/** Last resort for analytics: read the numbers out of the page text. */
export async function extractMetrics(userId, platformName, pageText) {
  const count = { type: ['integer', 'null'] };
  return askJson(userId, 'metrics', {
    system:
      'You read public engagement numbers for one social media post from the visible text of its page. '
      + 'Return whole numbers ("1.2K" is 1200). Use null for any number the text does not show for this post. Do not estimate.',
    prompt: `Site: ${platformName}\n\nPage text:\n${pageText}`,
    schema: {
      type: 'object',
      properties: { views: count, likes: count, comments: count, shares: count, saves: count },
      required: ['views', 'likes', 'comments', 'shares', 'saves'],
      additionalProperties: false,
    },
    maxTokens: 4000,
  });
}

export function usageSummary(userId) {
  const rows = all(
    `SELECT purpose, model, COUNT(*) AS calls, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens
     FROM ai_usage WHERE user_id = ? GROUP BY purpose, model ORDER BY purpose`,
    userId,
  );
  let cost = 0;
  let priced = true;
  for (const r of rows) {
    r.cost = estimateCost(r.model, r.input_tokens, r.output_tokens);
    if (r.cost === null) priced = false;
    else cost += r.cost;
  }
  return {
    rows,
    calls: rows.reduce((n, r) => n + r.calls, 0),
    inputTokens: rows.reduce((n, r) => n + r.input_tokens, 0),
    outputTokens: rows.reduce((n, r) => n + r.output_tokens, 0),
    estimatedCost: priced ? cost : null,
  };
}
