import test from 'node:test';
import assert from 'node:assert/strict';
import { toChatRequest } from '../src/openai-chat/from-responses.mjs';
import { validateResponses } from '../src/standard/responses-schema.mjs';
import { providerCallId } from '../src/shared/provider-state.mjs';
import { ResponsesStream, fromChatResponse } from '../src/openai-chat/to-responses.mjs';

const HYDROGEN = 'google/gemini-4-hydrogen';
const DEEPSEEK = 'deepseek-ai/deepseek-v4.1-flash-1017-maas';

test('MaaS Responses translation reads only standard fields and rejects what Chat cannot express', () => {
  const translate = body => toChatRequest(validateResponses({ model: DEEPSEEK, ...body }));
  const reject = (body, code, param) => assert.throws(() => translate(body), { status: 400, code, param });

  // Standard settings map to their Chat equivalents.
  const { chat } = translate({ input: 'hi', reasoning: { effort: 'high', summary: 'auto' }, text: { verbosity: 'low' } });
  assert.equal(chat.reasoning_effort, 'high');
  assert.equal(chat.verbosity, 'low');
  assert.equal(chat.extra_body, undefined);

  // Non-standard nested fields and upstream-executed history are not forwarded.
  const legacyId = providerCallId('call_up', 'gcp1_opaque');
  const { chat: history } = translate({
    input: [
      { role: 'user', content: 'hi', extra_content: { google: { x: 1 } } },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'think' }], encrypted_content: 'llmb2_x' },
      { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'q' } },
      { type: 'function_call', call_id: legacyId, name: 'lookup', arguments: '{}', extra_content: { google: { thought_signature: 'S' } } },
      { type: 'function_call_output', call_id: legacyId, output: 'ok' },
      { role: 'assistant', content: [{ type: 'refusal', refusal: 'no' }] },
    ],
    tools: [{ type: 'function', name: 'lookup' }],
  });
  assert.deepEqual(history.messages, [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_up', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_up', content: 'ok' },
    { role: 'assistant', content: [{ type: 'text', text: 'no' }] },
  ]);

  // Non-standard top-level fields fail strict validation first.
  for (const field of ['client_metadata', 'extra_body', 'reasoning_effort']) reject({ input: 'hi', [field]: {} }, 'unknown_parameter', field);
  reject({ input: 'hi', store: true }, 'unsupported_parameter', 'store');

  // Standard tools and items with no Chat equivalent are rejected, not dropped.
  for (const tool of [{ type: 'shell', environment: { type: 'local' } }, { type: 'apply_patch' }, { type: 'code_interpreter', container: { type: 'auto' } }, { type: 'tool_search', execution: 'client' }]) {
    reject({ input: 'hi', tools: [tool] }, 'unsupported_parameter', 'tools[0].type');
  }
  reject({ input: [
    { role: 'user', content: 'hi' },
    { type: 'shell_call', call_id: 's1', action: { commands: ['ls'] } },
    { type: 'shell_call_output', call_id: 's1', output: [{ stdout: '', stderr: '', outcome: { type: 'exit', exit_code: 0 } }] },
  ] }, 'unsupported_parameter', 'input[1].type');

  // A built-in tool cannot be forced or call-limited on this upstream.
  reject({ input: 'hi', tools: [{ type: 'web_search' }], tool_choice: 'required' }, 'unsupported_parameter', 'tool_choice');
  reject({ input: 'hi', tools: [{ type: 'web_search' }], tool_choice: { type: 'web_search' } }, 'unsupported_parameter', 'tool_choice');
  reject({ input: 'hi', tools: [{ type: 'web_search' }], max_tool_calls: 2 }, 'unsupported_parameter', 'max_tool_calls');
  assert.equal(translate({ input: 'hi', tools: [{ type: 'function', name: 'f' }], max_tool_calls: 2 }).chat.tools.length, 1);
});

test('MaaS Chat replies become standard-only Responses output, non-streamed and streamed', () => {
  const body = { model: DEEPSEEK, input: 'hi' };
  const allowed = {
    reasoning: ['id', 'type', 'summary', 'content'],
    message: ['id', 'type', 'status', 'role', 'content'],
    function_call: ['id', 'type', 'status', 'call_id', 'name', 'arguments'],
    web_search_call: ['id', 'type', 'status', 'action'],
  };
  const checkStandard = response => {
    assert.equal(response.google, undefined);
    for (const item of response.output) {
      assert.deepEqual(Object.keys(item).filter(key => !allowed[item.type].includes(key)), [], item.type);
    }
  };
  const extensions = { extra_content: { google: { thought_signature: 'SIG' } } };

  const result = fromChatResponse({ choices: [{ index: 0, finish_reason: 'tool_calls', message: {
    role: 'assistant', content: 'answer', reasoning_content: 'thinking', ...extensions,
    annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.org/', title: 'Ex', start_index: 0, end_index: 6 } }],
    extra_properties: { google: { web_search_queries: ['q1'] } },
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"k":1}' }, ...extensions }],
  } }] }, body);
  assert.deepEqual(result.output.map(item => item.type), ['web_search_call', 'reasoning', 'message', 'function_call']);
  assert.equal(result.output[3].call_id, 'call_1');
  assert.deepEqual(result.output[0].action.queries, ['q1']);
  checkStandard(result);

  const stream = new ResponsesStream(body);
  stream.push({ choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'think', content: 'ans', ...extensions } }] });
  stream.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_2', type: 'function', function: { name: 'lookup', arguments: '{"k"' }, ...extensions }] } }] });
  stream.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ':2}' } }] }, finish_reason: 'tool_calls' }] });
  stream.finish();
  const events = stream.drain();
  // Arguments stream as they arrive instead of waiting for the end.
  assert.deepEqual(events.filter(e => e.type === 'response.function_call_arguments.delta').map(e => e.delta), ['{"k"', ':2}']);
  assert.equal(stream.response.output.find(item => item.type === 'function_call').call_id, 'call_2');
  checkStandard(stream.response);
  assert.ok(!JSON.stringify(events).includes('extra_content'));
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

test('MaaS custom tools map one-to-one to standard Chat custom tools, in both directions', () => {
  const translate = body => toChatRequest(validateResponses({ model: DEEPSEEK, ...body }));
  const reject = (body, param) => assert.throws(() => translate(body), { status: 400, code: 'unsupported_parameter', param });
  const edit = { type: 'custom', name: 'edit', description: 'Edit text.', format: { type: 'grammar', syntax: 'regex', definition: '[a-z]+' } };

  // Any custom tool name, definition fields passed through; no client-specific prompt text.
  const { chat, toolNames } = translate({
    input: [
      { role: 'user', content: 'go' },
      { type: 'custom_tool_call', call_id: 'c1', name: 'edit', input: 'abc' },
      { type: 'custom_tool_call_output', call_id: 'c1', output: 'ok' },
    ],
    tools: [edit, { type: 'namespace', name: 'fs', description: 'Files', tools: [{ type: 'custom', name: 'write' }] }],
    tool_choice: { type: 'custom', name: 'edit' },
  });
  const nsName = [...toolNames.keys()][0];
  assert.deepEqual(chat.tools, [
    { type: 'custom', custom: { name: 'edit', description: 'Edit text.', format: edit.format } },
    { type: 'custom', custom: { name: nsName } },
  ]);
  assert.deepEqual(toolNames.get(nsName), { name: 'write', namespace: 'fs' });
  assert.deepEqual(chat.messages[1].tool_calls, [{ id: 'c1', type: 'custom', custom: { name: 'edit', input: 'abc' } }]);
  assert.deepEqual(chat.messages[2], { role: 'tool', tool_call_id: 'c1', content: 'ok' });
  assert.deepEqual(chat.tool_choice, { type: 'custom', custom: { name: 'edit' } });
  assert.ok(!JSON.stringify(chat).includes('Codex'));

  // allowed_tools maps to Chat allowed_tools; web search stays enabled only when listed.
  const lookup = { type: 'function', name: 'lookup' };
  let r = translate({ input: 'hi', tools: [lookup, edit, { type: 'web_search' }],
    tool_choice: { type: 'allowed_tools', mode: 'required', tools: [{ type: 'custom', name: 'edit' }, { type: 'web_search' }] } }).chat;
  assert.deepEqual(r.tool_choice, { type: 'allowed_tools', allowed_tools: { mode: 'required', tools: [{ type: 'custom', custom: { name: 'edit' } }] } });
  assert.deepEqual(r.web_search_options, {});
  r = translate({ input: 'hi', tools: [lookup, { type: 'web_search' }], tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [lookup] } }).chat;
  assert.equal(r.web_search_options, undefined);
  r = translate({ input: 'hi', tools: [lookup, { type: 'web_search' }], tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'web_search' }] } }).chat;
  assert.equal(r.tool_choice, 'none');
  assert.deepEqual(r.web_search_options, {});
  reject({ input: 'hi', tools: [lookup, { type: 'web_search' }], tool_choice: { type: 'allowed_tools', mode: 'required', tools: [{ type: 'web_search' }] } }, 'tool_choice');

  // Upstream custom calls become custom_tool_call items (real streamed shape: later deltas carry id null).
  const body = { model: DEEPSEEK, input: 'hi' };
  const json = fromChatResponse({ choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
    tool_calls: [{ id: 'call_1', type: 'custom', custom: { name: nsName, input: '*** Begin Patch' } }] } }] }, body, toolNames);
  assert.deepEqual(json.output.map(({ id: _id, ...item }) => item), [
    { type: 'custom_tool_call', status: 'completed', call_id: 'call_1', name: 'write', namespace: 'fs', input: '*** Begin Patch' },
  ]);
  const stream = new ResponsesStream(body);
  for (const chunk of [
    { custom: { input: '', name: 'edit' }, id: 'call_2', index: 0, type: 'custom' },
    { custom: { input: '' }, id: null, index: 0, type: 'custom' },
    { custom: { input: 'ab' }, id: null, index: 0, type: 'custom' },
    { custom: { input: 'c' }, id: null, index: 0, type: 'custom' },
  ]) stream.push({ choices: [{ index: 0, delta: { tool_calls: [chunk] } }] });
  stream.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  stream.finish();
  const events = stream.drain();
  assert.deepEqual(events.filter(e => e.type === 'response.custom_tool_call_input.delta').map(e => e.delta), ['ab', 'c']);
  assert.equal(events.find(e => e.type === 'response.custom_tool_call_input.done').input, 'abc');
  const { id: _id, ...item } = stream.response.output[0];
  assert.deepEqual(item, { type: 'custom_tool_call', status: 'completed', call_id: 'call_2', name: 'edit', input: 'abc' });
});
