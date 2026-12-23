import test from 'node:test';
import assert from 'node:assert/strict';
import { validateResponses } from '../src/standard/responses-schema.mjs';
import { validateChat } from '../src/standard/chat-schema.mjs';
import { ResponseEvents } from '../src/standard/responses-events.mjs';
import { chatEvents, sseRawFrames } from '../src/shared/sse.mjs';

const model = 'google/gemini-4-hydrogen';
const user = { role: 'user', content: 'hello' };
const fn = name => ({ type: 'function', name });
const response = fields => validateResponses({ model, input: 'hello', ...fields });
const chat = fields => validateChat({ model, messages: [user], ...fields });
const reject = (run, param, code = 'invalid_request') => assert.throws(run, { status: 400, code, param });

test('strict request boundaries distinguish unsupported parameters from unknown keys', () => {
  for (const validate of [response, chat]) {
    for (const field of ['client_metadata', 'extra_body', 'constructor', '__proto__']) {
      reject(() => validate({ [field]: null }), field, 'unknown_parameter');
    }
    reject(() => validate({ store: true }), 'store', 'unsupported_parameter');
    reject(() => validate({ stream: 1 }), 'stream');
    reject(() => validate({ parallel_tool_calls: 'false' }), 'parallel_tool_calls');
    reject(() => validate({ temperature: 3 }), 'temperature');
    reject(() => validate({ top_logprobs: 2 }), 'top_logprobs', 'unsupported_parameter');
  }
  reject(() => response({ reasoning_effort: 'high' }), 'reasoning_effort', 'unknown_parameter');
  reject(() => response({ max_tool_calls: 0 }), 'max_tool_calls');
  reject(() => chat({ max_tool_calls: 1 }), 'max_tool_calls', 'unknown_parameter');
  reject(() => response({ previous_response_id: 'resp_1' }), 'previous_response_id', 'unsupported_parameter');
  reject(() => response({ input: [{ type: 'compaction' }] }), 'input[0].type', 'unsupported_parameter');
  reject(() => response({ input: [{ type: 'new_item' }] }), 'input[0].type', 'unknown_parameter');
  reject(() => response({ input: [{ ...user, content: [{ type: 'input_audio' }] }] }),
    'input[0].content[0].type', 'unsupported_parameter');
  reject(() => chat({ messages: [{ ...user, content: [{ type: 'bad' }] }] }),
    'messages[0].content[0].type', 'unknown_parameter');
});

test('Responses accepts B2 replay and checks assistant phases without modifying history', () => {
  const input = [
    user, { type: 'reasoning', summary: [{ type: 'summary_text', text: 'summary' }] },
    { role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'answer' }] },
    { type: 'reasoning', summary: [], encrypted_content: 'sealed' }, user,
  ];
  assert.deepEqual(response({ input }).input, input);
  reject(() => response({ input: [{ ...user, phase: 'commentary' }] }), 'input[0].phase');
  reject(() => response({ input: [{ ...input[2], phase: 'answer' }] }), 'input[0].phase');
});

test('configuration updates resolve independently and can disable, restore and replace tools', () => {
  const lookup = fn('lookup');
  const search = { type: 'web_search' };
  const update = changes => ({ type: 'configuration_update', ...changes });
  const request = {
    reasoning: { effort: 'low', summary: 'auto' }, tools: [search],
    input: [user, update({ reasoning: { effort: 'high' } }), { type: 'additional_tools', tools: [lookup] },
      update({ tools: { remove: [search] } }), update({ text: { format: { type: 'json_object' } } }), user],
  };
  const original = structuredClone(request);
  const effective = response(request);
  assert.deepEqual(request, original);
  assert.deepEqual(effective.input, [user, user]);
  assert.deepEqual(effective.tools, [lookup]);
  assert.deepEqual(effective.reasoning, { effort: 'high', summary: 'auto' });
  assert.equal(effective.text.format.type, 'json_object');
  request.input.push(update({ tools: { add: [{ reference: search }, { definition: fn('write') }] } }));
  assert.deepEqual(response(request).tools, [lookup, search, fn('write')]);
  request.input.push(update({ tools: { replace: [] } }));
  assert.deepEqual(response(request).tools, []);
  reject(() => response({ input: [update({ tools: { replace: [], add: [] } })] }), 'input[0].tools');
  reject(() => response({ input: [update({ tools: { add: [{ reference: lookup }] } })] }),
    'input[0].tools.add[0].reference');
});

test('tool updates keep namespaces separate from plain functions with the same name', () => {
  const read = fn('read');
  const group = { type: 'namespace', name: 'fs', tools: [read, fn('write')] };
  const ref = { ...read, namespace: 'fs' };
  const input = [user, { type: 'configuration_update', tools: { remove: [ref] } }];
  assert.deepEqual(response({ input, tools: [read, group] }).tools, [read, { ...group, tools: [fn('write')] }]);
  input.push({ type: 'configuration_update', tools: { replace: [{ reference: ref }] } });
  assert.deepEqual(response({ input, tools: [read, group] }).tools, [{ ...group, tools: [read] }]);
  assert.deepEqual(group.tools, [read, fn('write')]);
});

test('Responses validates function, custom and client tool-search result pairing', () => {
  const call = { type: 'function_call', name: 'f', arguments: '{}', call_id: 'a' };
  const output = { type: 'function_call_output', call_id: 'a', output: 'ok' };
  const other = { type: 'custom_tool_call', name: 'g', input: 'text', call_id: 'b' };
  const result = { type: 'custom_tool_call_output', call_id: 'b', output: 'ok' };
  response({ input: [user, call, other, result, output] });
  reject(() => response({ input: [call, call] }), 'input[1].call_id');
  reject(() => response({ input: [call, output, output] }), 'input[2].call_id');
  reject(() => response({ input: [call, { ...result, call_id: 'a' }] }), 'input[1].call_id');
  reject(() => response({ input: [call] }), 'input');
  response({ tools: [{ type: 'tool_search', execution: 'client' }], input: [
    user, { type: 'tool_search_call', call_id: 's', arguments: {} },
    { type: 'tool_search_output', call_id: 's', tools: [fn('read')] },
  ] });
  reject(() => response({ tools: [{ type: 'tool_search', execution: 'server' }] }),
    'tools[0].execution', 'unsupported_parameter');
  reject(() => response({ tools: [{ type: 'mcp' }] }), 'tools[0].type', 'unsupported_parameter');
  reject(() => response({ tools: [{ type: 'unknown' }] }), 'tools[0].type', 'unknown_parameter');
});

test('Chat validates messages, tools and multimodal content before translation', () => {
  const call = id => ({ id, type: 'function', function: { name: 'f', arguments: '{}' } });
  const assistant = { role: 'assistant', content: null, tool_calls: [call('a'), call('b')] };
  const result = id => ({ role: 'tool', tool_call_id: id, content: 'value' });
  chat({ messages: [user, assistant, result('b'), result('a')], stream_options: { include_usage: true } });
  reject(() => chat({ messages: [assistant, result('b')] }), 'messages');
  reject(() => chat({ messages: [result('a')] }), 'messages[0].tool_call_id');
  reject(() => chat({ messages: [assistant, user] }), 'messages[1]');
  chat({ messages: [{ ...user, content: [{ type: 'image_url', image_url: { url: 'https://example.org/i.png' } }] }] });
  reject(() => chat({ tools: [{ type: 'function', function: { name: 'bad.name' } }] }), 'tools[0].function.name');
  reject(() => chat({ n: 2 }), 'n', 'unsupported_parameter');
  reject(() => chat({ stream_options: { include_usage: '1' } }), 'stream_options.include_usage');
});

test('SSE parser tolerates bytewise UTF-8, comments, split CRLF and an unterminated last frame', async () => {
  const bytes = Buffer.from(': keep-alive\r\n\r\nevent: test\r\ndata: 你好\r\ndata: world\r\n\r\ndata: [DONE]');
  const source = Array.from(bytes, b => Buffer.from([b]));
  let first = 0;
  const frames = await Array.fromAsync(sseRawFrames(source, () => first++));
  assert.equal(first, 1);
  assert.equal(frames[0].rawText, ': keep-alive\n\n');
  assert.equal(frames[1].eventName, 'test');
  assert.deepEqual(await Array.fromAsync(chatEvents(source)), ['你好\nworld', '[DONE]']);
});

test('standard events snapshot output and keep sequence numbers across drains', () => {
  const stream = new ResponseEvents({ model });
  const first = stream.drain();
  const item = { type: 'message', content: [] };
  stream.add(item);
  item.content.push({ type: 'output_text', text: 'hi' });
  const next = stream.drain();
  assert.deepEqual(first[0].response.output, []);
  assert.deepEqual(next[0].item.content, []);
  assert.deepEqual([...first, ...next].map(e => e.sequence_number), [0, 1, 2]);
});

test('Responses validates local shell and apply_patch tools and rejects container shell environments', () => {
  response({
    tools: [{ type: 'shell', environment: { type: 'local' } }, { type: 'apply_patch' }],
    tool_choice: { type: 'shell' },
    input: [
      user,
      { type: 'shell_call', call_id: 's1', action: { commands: ['ls'], timeout_ms: 5000 } },
      { type: 'shell_call_output', call_id: 's1', output: [{ stdout: 'a\n', stderr: '', outcome: { type: 'exit', exit_code: 0 } }] },
      { type: 'apply_patch_call', call_id: 'p1', operation: { type: 'create_file', path: 'a.txt', diff: '+hi' } },
      { type: 'apply_patch_call_output', call_id: 'p1', status: 'completed', output: 'ok' },
    ],
  });
  reject(() => response({ tools: [{ type: 'shell', environment: { type: 'container_auto' } }] }),
    'tools[0].environment.type', 'unsupported_parameter');
  reject(() => response({ tools: [{ type: 'shell', environment: { type: 'container_reference' } }] }),
    'tools[0].environment.type', 'unsupported_parameter');
  reject(() => response({ input: [{ type: 'apply_patch_call', call_id: 'p1', operation: { type: 'update_file', path: 'a.txt' } }] }),
    'input[0].operation.diff');
});

test('Chat schema validates custom format, verbosity, web_search_options, and image detail', () => {
  chat({
    verbosity: 'low',
    web_search_options: { search_context_size: 'medium', user_location: { country: 'US' } },
    tools: [{ type: 'custom', custom: { name: 'edit', format: { type: 'grammar', syntax: 'lark', definition: 'start: "a"' } } }],
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.org/a.png', detail: 'high' } }] }],
  });
  reject(() => chat({ verbosity: 'loud' }), 'verbosity');
  reject(() => chat({ web_search_options: { search_context_size: 'huge' } }), 'web_search_options.search_context_size');
  reject(() => chat({ tools: [{ type: 'custom', custom: { name: 'edit', format: { type: 'grammar', syntax: 'ebnf', definition: 'x' } } }] }),
    'tools[0].custom.format.syntax');
  reject(() => chat({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.org/a.png', detail: 'ultra' } }] }] }),
    'messages[0].content[0].image_url.detail');
});
