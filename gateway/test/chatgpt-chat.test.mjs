import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { createBridgeServer } from '../src/relay.mjs';
import { UsageStore } from '../src/usage.mjs';
import { validateChat } from '../src/standard/chat-schema.mjs';
import { chatToChatGPTResponses } from '../src/chatgpt/from-chat.mjs';
import { ChatGPTToChatStream, fromChatGPTResponse } from '../src/chatgpt/to-chat.mjs';
import { openChatGPTReasoningId } from '../src/chatgpt/state.mjs';

const MODEL = 'chatgpt/gpt-5.2-codex';
const KEY = 'client-key-chatgpt-chat-1234567890';
const OTHER_KEY = 'client-key-other-chat-1234567890ab';

const ALLOWED_SIWC_KEYS = new Set([
  'model', 'input', 'instructions', 'store', 'stream', 'tools', 'tool_choice',
  'parallel_tool_calls', 'reasoning', 'text', 'include', 'prompt_cache_key',
]);

async function startFixture(t, handler) {
  const dir = mkdtempSync(join(tmpdir(), 'gw-chatgpt-chat-'));
  const socketPath = join(dir, 'app.sock');
  const calls = [];
  const auth = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bytes = Buffer.concat(chunks);
    const jsonBody = bytes.length ? JSON.parse(bytes.toString('utf8')) : null;
    const call = { url: req.url, headers: req.headers, jsonBody };
    calls.push(call);
    await handler(call, res, calls.length);
  });
  auth.listen(socketPath);
  await once(auth, 'listening');

  const usageStore = new UsageStore(':memory:');
  const cfg = loadConfig({ CLIENT_KEY_TEST: KEY, AUTH_SOCKET: socketPath }, {
    config: {
      version: 1,
      upstreams: {
        'chatgpt-personal': {
          vendor: 'openai', protocol: 'siwc-responses',
          auth: { type: 'oauth', provider: 'openai-siwc', app: 'chatgpt-oauth' },
          visibility: 'personal', billing: { mode: 'subscription' },
        },
      },
      clients: {
        tester: {
          key_env: 'CLIENT_KEY_TEST', label: 'tester', allow_personal: true,
          routes: [{ model_prefix: 'chatgpt/', strip_prefix: true, upstream: 'chatgpt-personal' }],
        },
      },
    },
    codexModels: { models: [] },
  });
  const gw = createBridgeServer(cfg, { log: () => {}, usageStore });
  gw.listen(0, '127.0.0.1');
  await once(gw, 'listening');

  t.after(async () => {
    usageStore.close();
    await new Promise(r => { gw.close(r); gw.closeAllConnections(); });
    await new Promise(r => { auth.close(r); auth.closeAllConnections(); });
    rmSync(dir, { recursive: true, force: true });
  });
  return { port: gw.address().port, calls, usageStore };
}

test('chatToChatGPTResponses obeys siwc_payload.go rules and rejects unsupported parameters', () => {
  const schema = { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] };
  const chat = validateChat({
    model: MODEL,
    messages: [
      { role: 'system', content: 'sys rule' },
      { role: 'developer', content: 'dev rule' },
      { role: 'user', content: [
        { type: 'text', text: 'look' },
        { type: 'image_url', image_url: { url: 'https://example.org/pic.png', detail: 'high' } },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
      ] },
      { role: 'system', content: 'mid sys' },
    ],
    tools: [
      { type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } },
      { type: 'custom', custom: { name: 'edit', format: { type: 'text' } } },
    ],
    web_search_options: { search_context_size: 'low' },
    tool_choice: { type: 'allowed_tools', allowed_tools: { mode: 'required', tools: [{ type: 'function', function: { name: 'lookup' } }] } },
    parallel_tool_calls: false,
    reasoning_effort: 'high',
    response_format: { type: 'json_schema', json_schema: { name: 'res', schema } },
    verbosity: 'low',
    prompt_cache_key: 'cache-1',
    stream: true,
  });

  const out = chatToChatGPTResponses(chat, { upstreamModel: 'gpt-5.2-codex', canonicalModel: MODEL, clientKey: KEY });
  for (const key of Object.keys(out)) assert.ok(ALLOWED_SIWC_KEYS.has(key), `disallowed key: ${key}`);
  assert.equal(out.model, 'gpt-5.2-codex');
  assert.equal(out.store, false);
  assert.equal(out.stream, true);
  assert.equal(out.instructions, 'sys rule');
  assert.equal(out.input[0].role, 'developer');
  assert.equal(out.input[2].role, 'developer');
  assert.equal(out.input[2].content[0].text, 'mid sys');
  assert.deepEqual(out.include, ['reasoning.encrypted_content']);
  assert.deepEqual(out.reasoning, { effort: 'high' });
  assert.deepEqual(out.text, { verbosity: 'low', format: { type: 'json_schema', name: 'res', schema } });

  for (const [field, val] of [
    ['temperature', 0.5], ['top_p', 0.9], ['max_tokens', 100], ['max_completion_tokens', 100],
    ['stop', 'x'], ['seed', 1], ['frequency_penalty', 0.1], ['presence_penalty', 0.1],
  ]) {
    assert.throws(
      () => chatToChatGPTResponses(validateChat({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], [field]: val }), {
        upstreamModel: 'gpt-5.2-codex', canonicalModel: MODEL, clientKey: KEY,
      }),
      { status: 400, code: 'unsupported_parameter', param: field },
    );
  }

  // Penalty 0 is the Chat default (no penalty): accept it and send nothing upstream.
  const opts = { upstreamModel: 'gpt-5.2-codex', canonicalModel: MODEL, clientKey: KEY };
  const plain = chatToChatGPTResponses(validateChat({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }), opts);
  for (const extra of [{ frequency_penalty: 0 }, { presence_penalty: 0 }, { frequency_penalty: 0, presence_penalty: 0 }]) {
    const zeroed = chatToChatGPTResponses(validateChat({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], ...extra }), opts);
    assert.deepEqual(zeroed, plain, JSON.stringify(extra));
  }

  assert.throws(
    () => chatToChatGPTResponses(validateChat({
      model: MODEL,
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://insecure.example/a.png' } }] }],
    }), { upstreamModel: 'gpt-5.2-codex', canonicalModel: MODEL, clientKey: KEY }),
    { status: 400, code: 'invalid_request' },
  );
});

test('llmb2r_ seals encrypted reasoning only on tool-call turns and replays before function_call', () => {
  const payload = {
    status: 'completed',
    output: [
      { id: 'rs_1', type: 'reasoning', summary: [], encrypted_content: 'enc-xyz' },
      { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"a":1}' },
      { id: 'fc_2', type: 'function_call', call_id: 'call_2', name: 'lookup', arguments: '{"a":2}' },
    ],
    usage: { input_tokens: 10, output_tokens: 8, total_tokens: 18, input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 3 } },
  };
  const body = validateChat({ model: MODEL, messages: [{ role: 'user', content: 'go' }] });
  const result = fromChatGPTResponse(payload, body, { canonicalModel: MODEL, clientKey: KEY });
  const calls = result.choices[0].message.tool_calls;
  assert.match(calls[0].id, /^llmb2r_/);
  assert.equal(calls[1].id, 'call_2');
  assert.equal(result.choices[0].finish_reason, 'tool_calls');
  assert.equal(result.usage.completion_tokens_details.reasoning_tokens, 3);

  // Text-only turn discards reasoning state.
  const textOnly = fromChatGPTResponse({
    status: 'completed',
    output: [
      { id: 'rs_1', type: 'reasoning', summary: [], encrypted_content: 'enc-text' },
      { type: 'message', content: [{ type: 'output_text', text: 'hi', annotations: [{ type: 'url_citation', url: 'https://example.org', title: 'Ex', start_index: 0, end_index: 2 }] }] },
    ],
  }, body, { canonicalModel: MODEL, clientKey: KEY });
  assert.ok(!JSON.stringify(textOnly).includes('llmb2r_'));
  assert.deepEqual(textOnly.choices[0].message.annotations, [{
    type: 'url_citation', url_citation: { url: 'https://example.org', title: 'Ex', start_index: 0, end_index: 2 },
  }]);

  // Turn 2 restores short call_id and places reasoning BEFORE function_call.
  const turn2 = chatToChatGPTResponses(validateChat({
    model: MODEL,
    messages: [
      { role: 'user', content: 'go' },
      result.choices[0].message,
      { role: 'tool', tool_call_id: calls[0].id, content: 'v1' },
      { role: 'tool', tool_call_id: calls[1].id, content: 'v2' },
    ],
  }), { upstreamModel: 'gpt-5.2-codex', canonicalModel: MODEL, clientKey: KEY });
  assert.deepEqual(turn2.input.map(i => i.type), ['message', 'reasoning', 'function_call', 'function_call', 'function_call_output', 'function_call_output']);
  assert.equal(turn2.input[1].encrypted_content, 'enc-xyz');
  assert.equal(turn2.input[2].call_id, 'call_1');
  assert.equal(turn2.input[4].call_id, 'call_1');

  // Wrong key / different model drops reasoning cleanly while keeping short call_id.
  assert.deepEqual(openChatGPTReasoningId(calls[0].id, { key: OTHER_KEY, model: MODEL }), { callId: 'call_1', reasoning: null });
  assert.deepEqual(openChatGPTReasoningId(calls[0].id, { key: KEY, model: 'chatgpt/other' }), { callId: 'call_1', reasoning: null });
});

test('ChatGPTToChatStream streams text, refusal, annotations, function/custom deltas, and usage', () => {
  const body = validateChat({ model: MODEL, messages: [{ role: 'user', content: 'go' }], stream: true, stream_options: { include_usage: true } });
  const stream = new ChatGPTToChatStream(body, { canonicalModel: MODEL, clientKey: KEY });
  stream.push({ type: 'response.output_item.done', output_index: 0, item: { id: 'rs_1', type: 'reasoning', encrypted_content: 'enc-s' } });
  stream.push({ type: 'response.output_text.delta', delta: 'hi ' });
  stream.push({ type: 'response.output_text.annotation.added', annotation: { type: 'url_citation', url: 'https://a.test', title: 'A', start_index: 0, end_index: 2 } });
  stream.push({ type: 'response.refusal.delta', delta: 'no' });
  stream.push({ type: 'response.output_item.added', output_index: 1, item: { id: 'fc_1', type: 'function_call', call_id: 'c1', name: 'lookup' } });
  stream.push({ type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_1', delta: '{"k":' });
  stream.push({ type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_1', delta: '"A"}' });
  stream.push({ type: 'response.output_item.added', output_index: 2, item: { id: 'ct_1', type: 'custom_tool_call', call_id: 'c2', name: 'edit' } });
  stream.push({ type: 'response.custom_tool_call_input.delta', output_index: 2, item_id: 'ct_1', delta: 'raw' });
  stream.push({ type: 'response.incomplete', response: { incomplete_details: { reason: 'content_filter' }, usage: { input_tokens: 4, output_tokens: 6, total_tokens: 10 } } });
  stream.finish();
  const chunks = stream.drain();
  const completion = stream.completion();
  assert.equal(completion.choices[0].message.content, 'hi ');
  assert.equal(completion.choices[0].message.refusal, 'no');
  assert.match(completion.choices[0].message.tool_calls[0].id, /^llmb2r_/);
  assert.equal(completion.choices[0].message.tool_calls[0].function.arguments, '{"k":"A"}');
  assert.equal(completion.choices[0].message.tool_calls[1].custom.input, 'raw');
  assert.equal(completion.choices[0].finish_reason, 'content_filter');
  assert.equal(chunks.at(-1).usage.total_tokens, 10);
});

test('HTTP/UDS: Chat to ChatGPT enforces no chunked TE, forwards request id, sanitizes SIWC errors, and records usage', async t => {
  let mode = 'sse';
  const f = await startFixture(t, (call, res) => {
    assert.equal(call.url, '/v1/egress/chatgpt-personal/v1/responses');
    assert.equal(call.headers['transfer-encoding'], undefined);
    assert.ok(Number(call.headers['content-length']) > 0);
    if (mode === 'error') {
      res.writeHead(409, { 'content-type': 'application/json', 'retry-after': '3', 'x-upstream-request-id': 'req_e1' });
      res.end('{"error":{"code":"busy","action":"retry_later"}}');
      return;
    }
    if (mode === 'midstream') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello"}\n\n');
      res.end('event: error\ndata: {"error":{"action":"check_result","code":"response_failed","request_id":"r1"},"type":"error"}\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-upstream-request-id': 'req_s1' });
    res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello"}\n\n');
    res.end('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":12,"output_tokens":5,"total_tokens":17}}}\n\n');
  });

  const rBad = await fetch(`http://127.0.0.1:${f.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], temperature: 0.7 }),
  });
  assert.equal(rBad.status, 400);
  assert.equal((await rBad.json()).error.code, 'unsupported_parameter');
  assert.equal(f.calls.length, 0);

  const rSse = await fetch(`http://127.0.0.1:${f.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(rSse.status, 200);
  assert.equal(rSse.headers.get('x-upstream-request-id'), 'req_s1');
  const sseText = await rSse.text();
  assert.match(sseText, /"content":"hello"/);
  assert.ok(sseText.endsWith('data: [DONE]\n\n'));

  // Mid-stream failure, in the shape auth emits for response.failed: report it in-band, no [DONE].
  mode = 'midstream';
  const rMid = await fetch(`http://127.0.0.1:${f.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(rMid.status, 200);
  const midData = (await rMid.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6));
  assert.equal(JSON.parse(midData[0]).choices[0].delta.content, 'hello');
  assert.ok(!midData.includes('[DONE]'));
  assert.deepEqual(JSON.parse(midData.at(-1)), { error: {
    message: 'Upstream Responses stream failed.', type: 'api_connection_error', param: null, code: 'upstream_stream_error',
  } });

  mode = 'error';
  const rErr = await fetch(`http://127.0.0.1:${f.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(rErr.status, 409);
  assert.equal(rErr.headers.get('retry-after'), '3');
  assert.equal((await rErr.json()).error.code, 'busy');

  const row = f.usageStore.queryDetailed({ clientIds: ['tester'] }).rows.find(r => r.route === '/v1/chat/completions');
  assert.equal(row.upstream, 'chatgpt-personal');
  assert.equal(row.model, MODEL);
  assert.equal(row.input_tokens, 12);
  assert.equal(row.output_tokens, 5);
});
