import test from 'node:test';
import assert from 'node:assert/strict';
import { ResponsesStream, applyGeminiThinking, fromChatResponse, toChatRequest } from '../src/responses.mjs';

const HYDROGEN = 'google/gemini-4-hydrogen';

test('Responses reasoning settings reach Gemini thinking_config', () => {
  // Standard Responses shape with a summary request.
  let { chat, reasoningSummary } = toChatRequest({ model: HYDROGEN, input: 'hi', reasoning: { effort: 'high', summary: 'auto' } });
  applyGeminiThinking(chat, { summary: reasoningSummary });
  assert.equal(chat.reasoning_effort, undefined);
  assert.deepEqual(chat.extra_body, { google: { thinking_config: { thinking_level: 'high', include_thoughts: true } } });

  // Effort only: stays reasoning_effort (works on both Google backends).
  ({ chat, reasoningSummary } = toChatRequest({ model: HYDROGEN, input: 'hi', reasoning: { effort: 'low' } }));
  applyGeminiThinking(chat, { summary: reasoningSummary });
  assert.equal(chat.reasoning_effort, 'low');
  assert.equal(chat.extra_body, undefined);

  // summary "none" does not request thoughts.
  ({ chat, reasoningSummary } = toChatRequest({ model: HYDROGEN, input: 'hi', reasoning: { effort: 'low', summary: 'none' } }));
  assert.equal(reasoningSummary, false);

  // Open WebUI style: Chat fields at the top level of a Responses request, both at once.
  ({ chat, reasoningSummary } = toChatRequest({ model: HYDROGEN, input: 'hi', reasoning_effort: 'medium',
    extra_body: { google: { thinking_config: { include_thoughts: true } } } }));
  applyGeminiThinking(chat, { summary: reasoningSummary });
  assert.equal(chat.reasoning_effort, undefined);
  assert.deepEqual(chat.extra_body.google.thinking_config, { include_thoughts: true, thinking_level: 'medium' });

  // An explicit thinking_level in extra_body wins over effort.
  ({ chat } = toChatRequest({ model: HYDROGEN, input: 'hi', reasoning: { effort: 'low' },
    extra_body: { google: { thinking_config: { thinking_level: 'high' } } } }));
  applyGeminiThinking(chat);
  assert.deepEqual(chat.extra_body.google.thinking_config, { thinking_level: 'high' });
  assert.equal(chat.reasoning_effort, undefined);

  assert.throws(() => toChatRequest({ model: HYDROGEN, input: 'hi', extra_body: 'x' }), /extra_body must be an object/);
});

test('Gemini thought summaries become reasoning items, not output text', () => {
  const body = { model: HYDROGEN, input: 'hi' };
  for (const tag of ['think', 'thought']) {
    const result = fromChatResponse({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant',
      content: `<${tag}>**Plan**\nadd numbers</${tag}>391`, extra_content: { google: { thought: true } } } }] }, body);
    assert.deepEqual(result.output.map(o => o.type), ['reasoning', 'message']);
    assert.equal(result.output[0].content[0].text, '**Plan**\nadd numbers');
    assert.equal(result.output[1].content[0].text, '391');
  }
  // Without the thought flag, tag-like text is left alone.
  const plain = fromChatResponse({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '<think>x</think>y' } }] }, body);
  assert.deepEqual(plain.output.map(o => o.type), ['message']);

  const stream = new ResponsesStream(body);
  stream.push({ choices: [{ index: 0, delta: { role: 'assistant', content: '**Plan**', extra_content: { google: { thought: true } } } }] });
  stream.push({ choices: [{ index: 0, delta: { content: '391' } }] });
  stream.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  stream.finish();
  const types = stream.drain().map(e => e.type);
  assert.ok(types.includes('response.reasoning_text.delta'));
  assert.deepEqual(stream.response.output.map(o => o.type), ['reasoning', 'message']);
  assert.equal(stream.response.output[1].content[0].text, '391');
});

test('Responses usage counts thinking that only appears in total_tokens', () => {
  const body = { model: HYDROGEN, input: 'hi' };
  const msg = { role: 'assistant', content: '14:13' };
  const studio = fromChatResponse({ choices: [{ index: 0, finish_reason: 'stop', message: { ...msg } }], usage: { prompt_tokens: 91, completion_tokens: 6, total_tokens: 416 } }, body);
  assert.equal(studio.usage.output_tokens, 325);
  assert.equal(studio.usage.output_tokens_details.reasoning_tokens, 319);
  const platform = fromChatResponse({ choices: [{ index: 0, finish_reason: 'stop', message: { ...msg } }],
    usage: { prompt_tokens: 91, completion_tokens: 6, total_tokens: 436, completion_tokens_details: { reasoning_tokens: 339 } } }, body);
  assert.equal(platform.usage.output_tokens, 345);
  const openai = fromChatResponse({ choices: [{ index: 0, finish_reason: 'stop', message: { ...msg } }],
    usage: { prompt_tokens: 50, completion_tokens: 120, total_tokens: 170, completion_tokens_details: { reasoning_tokens: 100 } } }, body);
  assert.equal(openai.usage.output_tokens, 120);
});

test('AI Studio thought tags are stripped from streamed reasoning and answer', async () => {
  const { createThoughtSplitter } = await import('../src/gemini-thoughts.mjs');
  const split = createThoughtSplitter();
  const deltas = [
    { content: '<thought>**Plan**\n', extra_content: { google: { thought: true } } },
    { content: 'more thinking', extra_content: { google: { thought: true } } },
    { content: '</thought>14:13' },
    { content: ' done' },
  ];
  deltas.forEach(split);
  assert.equal(deltas[0].reasoning_content, '**Plan**\n');
  assert.equal(deltas[1].reasoning_content, 'more thinking');
  assert.equal(deltas[2].content, '14:13');
  assert.equal(deltas[3].content, ' done');
  // AI Platform style (no tags) is unchanged apart from the move.
  const plain = createThoughtSplitter();
  const d = [{ content: '**Plan**', extra_content: { google: { thought: true } } }, { content: '</thought> is literal text' }];
  d.forEach(plain);
  assert.equal(d[0].reasoning_content, '**Plan**');
  assert.equal(d[1].content, 'is literal text');

  const stream = new ResponsesStream({ model: HYDROGEN, input: 'hi' });
  stream.push({ choices: [{ index: 0, delta: { role: 'assistant', content: '<thought>**Plan**', extra_content: { google: { thought: true } } } }] });
  stream.push({ choices: [{ index: 0, delta: { content: '</thought>391' } }] });
  stream.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  stream.finish();
  assert.equal(stream.response.output[0].content[0].text, '**Plan**');
  assert.equal(stream.response.output[1].content[0].text, '391');
});
