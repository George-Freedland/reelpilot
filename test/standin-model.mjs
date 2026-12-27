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
