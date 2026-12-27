// A scripted stand-in for the model, used by the end-to-end test through
// REELPILOT_AI_STANDIN. It answers the way a model would for three requests:
// "make ...", and "post ..." (add "dry" for a dry run).
let n = 0;
const reply = (content, stop = 'end_turn') => ({ content, stop_reason: stop, usage: { input_tokens: 0, output_tokens: 0 } });
const say = (text) => reply([{ type: 'text', text }]);
const call = (name, input, text) => reply([
  ...(text ? [{ type: 'text', text }] : []),
  { type: 'tool_use', id: `toolu_standin_${Date.now()}_${n += 1}`, name, input },
], 'tool_use');

/**
 * Stands in for the model that writes draft campaigns: one idea per format the
 * accounts take, built from the facts it is given the way a model would use them.
 */
export async function campaigns(facts, count) {
  await new Promise((r) => setTimeout(r, 600)); // a model takes a moment
  const takes = (format) => facts.accounts.some((a) => a.takes.includes(format));
  const top = facts.earlierPosts?.mostViewed?.[0];
  const unused = facts.libraryVideos.find((v) => !v.timesPosted);
  const ideas = [
    // A project with its own generator gets a video asked of it, in the words its description gives.
    takes('video') && facts.videoGenerator && {
      name: 'Made by the generator', why: `The project's generator (${facts.videoGenerator.name}) makes this one.`,
      format: 'video', platforms: [], title: 'A card from the generator', description: 'Made by this project\'s own generator.', hashtags: '#standin',
      videoId: null, scenes: [], studio: JSON.stringify({ colour: facts.videoGenerator.colours[1], seconds: 3 }),
    },
    takes('video') && {
      name: 'Follow up the top post', why: top ? `Your earlier post "${top.text}" has ${top.views} views, the most of ${facts.earlierPosts.count}.` : 'No numbers yet; this shows what a first video does.',
      format: 'video', platforms: facts.accounts.map((a) => a.platform), title: 'What we learned from our best post', description: 'Three things that worked. Which one surprised you?',
      hashtags: '#standin #test', videoId: null,
      scenes: [{ kicker: facts.project, headline: 'What *worked*', body: '', bullets: [], seconds: 1 }, { kicker: '', headline: 'Try it *today*', body: '', bullets: ['One', 'Two'], seconds: 1 }],
    },
    takes('text') && {
      name: 'A text-only check-in', why: 'Nothing has gone out as text yet, so this shows whether the audience reads as well as watches.',
      format: 'text', platforms: [], title: 'A quick question for you', description: 'What should we post more of?', hashtags: '#standin', videoId: null, scenes: [],
    },
    takes('video') && unused && {
      name: 'Use the video that is waiting', why: `"${unused.title}" is in the library and has not been posted.`,
      format: 'video', platforms: [], title: unused.title, description: 'Fresh from the library.', hashtags: '#standin', videoId: unused.videoId, scenes: [],
    },
    // A model can get things wrong: a platform that is not connected and a video that is not in the library.
    { name: 'An idea with nothing to show', why: 'Checks that a bad answer is tidied.', format: 'picture', platforms: ['nowhere'], title: 'Falls back to text', description: 'No video and no scenes were given.', hashtags: '', videoId: 999999, scenes: [] },
  ].filter(Boolean);
  return Array.from({ length: count }, (_, i) => ({ ...ideas[i % ideas.length], name: `${ideas[i % ideas.length].name}${i >= ideas.length ? ` ${i + 1}` : ''}` }));
}

/** Stands in for the model that writes a warm-up comment from a clip's caption. */
export async function comment({ clip }) {
  return clip ? `Love this one: ${clip}` : '';
}

export default async function standIn({ messages }) {
  const asked = messages.findLastIndex((m) => m.role === 'user' && m.content.some((b) => b.type === 'text'));
  const text = messages[asked].content.find((b) => b.type === 'text').text.toLowerCase();
  const results = messages.slice(asked + 1).filter((m) => m.role === 'user').flatMap((m) => m.content).filter((b) => b.type === 'tool_result');
  const last = results.at(-1);
  const data = last && !last.is_error ? JSON.parse(last.content) : null;

  if (/make/.test(text)) {
    if (results.length === 0) return call('get_project', {}, 'Let me look at the project first.');
    if (results.length === 1) {
      return call('create_video', {
        title: 'Stand-in demo video',
        description: 'Made by the test stand-in.',
        hashtags: '#test #demo',
        scenes: [
          { kicker: data.project, headline: 'A *short* test', seconds: 1 },
          { headline: 'Posted *everywhere*', bullets: ['One upload', 'Every account'], seconds: 1.2, animation: 'zoom' },
        ],
      });
    }
    return say(last.is_error ? `That did not work: ${last.content}` : `Done. "${data.title}" is ${data.seconds} seconds long and in your library.`);
  }
  if (/post/.test(text)) {
    if (results.length === 0) return call('list_videos', { limit: 5 });
    if (results.length === 1) return call('start_campaign', { videoId: data.videos[0].id, dryRun: /dry/.test(text) });
    return say(last.is_error ? 'Okay, I have not posted anything.' : `Queued ${data.queuedPosts} post(s).`);
  }
  return say('Tell me what to make or post.');
}
