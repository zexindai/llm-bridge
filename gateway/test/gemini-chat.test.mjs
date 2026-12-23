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
import { chatToGemini } from '../src/gemini/from-chat.mjs';
import { GeminiChatStream, fromGeminiChatResponse } from '../src/gemini/to-chat.mjs';
import { SKIP_THOUGHT_SIGNATURE, openChatToolId } from '../src/gemini/state.mjs';
import { providerCallId, sealProviderState } from '../src/shared/provider-state.mjs';

const HYDROGEN = 'google/gemini-4-hydrogen';
const NEON = 'google/gemini-4-neon';
const KEY = 'client-key-gem-chat-1234567890abcd';
const OTHER_KEY = 'client-key-other-1234567890abcdef';

const UPSTREAMS = {
  version: 1,
  upstreams: {
    'google-ai-platform': {
      vendor: 'google', protocol: 'ai-platform',
      auth: { type: 'api_key', secret_env: 'KEY_P' },
      project_id: 'proj-p', visibility: 'shared', billing: { mode: 'payg', pricing: 'gcp-global-standard' },
    },
    'google-ai-studio-1': {
      vendor: 'google', protocol: 'ai-studio',
      auth: { type: 'api_key', secret_env: 'KEY_S' },
      visibility: 'shared', billing: { mode: 'payg', pricing: 'google-ai-studio-paid' },
    },
  },
};
const ROUTES = {
  version: 1,
  clients: {
    tester: {
      key_env: 'CLIENT_KEY_TEST', label: 'tester', allow_personal: false,
      routes: [
        { models: [HYDROGEN], upstream: 'google-ai-platform', fallback: 'google-ai-studio-1' },
        { models: [NEON], upstream: 'google-ai-studio-1', fallback: 'google-ai-platform' },
      ],
    },
  },
};

async function startFixture(t, handler) {
  const dir = mkdtempSync(join(tmpdir(), 'gw-gemini-chat-'));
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
  const cfg = loadConfig({ CLIENT_KEY_TEST: KEY, AUTH_SOCKET: socketPath }, { upstreams: UPSTREAMS, routes: ROUTES, codexModels: { models: [] } });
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

test('chatToGemini maps messages, Scheme C developer, images, multimodal tool outputs, parameters, tools, and never sets includeThoughts', () => {
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  const chat = validateChat({
    model: HYDROGEN,
    messages: [
      { role: 'system', content: 'sys1' },
      { role: 'developer', content: 'dev1' },
      { role: 'user', content: [
        { type: 'text', text: 'see' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
        { type: 'image_url', image_url: { url: 'https://example.org/a.webp' } },
      ] },
      { role: 'developer', content: 'mid dev' },
      { role: 'assistant', content: 'calling', tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"k":"A"}' } },
      ] },
      { role: 'tool', tool_call_id: 'c1', content: [
        { type: 'text', text: 'res' },
        { type: 'image_url', image_url: { url: 'https://example.org/r.jpg' } },
      ] },
    ],
    tools: [
      { type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } },
      { type: 'custom', custom: { name: 'patch', format: { type: 'grammar', syntax: 'regex', definition: '.*' } } },
    ],
    web_search_options: {},
    tool_choice: { type: 'allowed_tools', allowed_tools: { mode: 'auto', tools: [{ type: 'function', function: { name: 'lookup' } }] } },
    reasoning_effort: 'xhigh',
    max_completion_tokens: 512,
    temperature: 0.4,
    top_p: 0.8,
    seed: 7,
    frequency_penalty: 0.1,
    presence_penalty: -0.2,
    stop: ['END'],
    response_format: { type: 'json_schema', json_schema: { name: 'out', schema } },
  });

  const { request } = chatToGemini(chat, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY });
  assert.deepEqual(request.systemInstruction.parts.map(p => p.text), ['sys1', 'dev1']);
  assert.equal(request.contents[0].parts[1].inlineData.mimeType, 'image/png');
  assert.equal(request.contents[0].parts[2].fileData.mimeType, 'image/webp');
  assert.equal(request.contents[0].parts[3].text, '[Developer instruction]\nmid dev');
  assert.equal(request.contents[1].parts[1].thoughtSignature, SKIP_THOUGHT_SIGNATURE);
  assert.deepEqual(request.contents[2].parts[0].functionResponse, {
    id: 'c1', name: 'lookup', response: { output: 'res' },
    parts: [{ fileData: { mimeType: 'image/jpeg', fileUri: 'https://example.org/r.jpg' } }],
  });
  assert.deepEqual(request.toolConfig.functionCallingConfig, { mode: 'AUTO' });
  assert.deepEqual(request.generationConfig, {
    maxOutputTokens: 512,
    temperature: 0.4,
    topP: 0.8,
    seed: 7,
    frequencyPenalty: 0.1,
    presencePenalty: -0.2,
    stopSequences: ['END'],
    thinkingConfig: { thinkingLevel: 'XHIGH' },
    responseMimeType: 'application/json',
    responseJsonSchema: schema,
  });
  assert.equal(request.generationConfig.thinkingConfig.includeThoughts, undefined);

  const zeroPenalty = chatToGemini(validateChat({
    model: HYDROGEN, messages: [{ role: 'user', content: 'hi' }], frequency_penalty: 0, presence_penalty: 0,
  }), { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY });
  assert.equal(zeroPenalty.request.generationConfig, undefined);

  assert.throws(() => chatToGemini(validateChat({
    model: HYDROGEN, messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'none',
  }), { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY }), { status: 400, code: 'unsupported_parameter' });
});

test('Gemini Chat serial tool calling filters cross-chunk and partialArgs/willContinue calls', () => {
  const body = validateChat({
    model: HYDROGEN,
    messages: [{ role: 'user', content: 'lookup A B C' }],
    tools: [{ type: 'function', function: { name: 'lookup' } }],
    parallel_tool_calls: false,
    stream: true,
    stream_options: { include_usage: true },
  });
  const built = chatToGemini(body, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY });
  assert.match(built.request.systemInstruction.parts[0].text, /one function call/);

  const stream = new GeminiChatStream(body, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY, tools: built.tools });
  stream.push({ candidates: [{ index: 0, content: { parts: [
    { functionCall: { id: 'cA', name: 'lookup', partialArgs: [{ jsonPath: '$.key', stringValue: 'A', willContinue: true }], willContinue: true }, thoughtSignature: 'SIG-A' },
  ] } }] });
  stream.push({ candidates: [{ index: 0, content: { parts: [
    { functionCall: { partialArgs: [{ jsonPath: '$.key', stringValue: '1' }], willContinue: false } },
    { functionCall: { id: 'cB', name: 'lookup', args: { key: 'B' } }, thoughtSignature: 'SIG-B' },
  ] } }] });
  stream.push({
    candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [{ functionCall: { id: 'cC', name: 'lookup', args: { key: 'C' } } }] } }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 8, thoughtsTokenCount: 3, totalTokenCount: 21 },
  });
  stream.finish();
  const chunks = stream.drain();
  // Check structure, not substrings: random ids and sealed tokens can contain "cB"/"cC".
  const toolDeltas = chunks.flatMap(chunk => chunk.choices?.[0]?.delta?.tool_calls ?? []);
  assert.deepEqual(toolDeltas.map(delta => [delta.index, delta.function?.arguments]), [[0, '{"key":"A1"}']]);
  const completion = stream.completion();
  assert.equal(completion.choices[0].finish_reason, 'tool_calls');
  assert.equal(completion.choices[0].message.tool_calls.length, 1);
  assert.equal(completion.choices[0].message.tool_calls[0].function.arguments, '{"key":"A1"}');
  assert.equal(chunks.at(-1).usage.completion_tokens, 11);

  // Without include_usage, no trailing usage chunk is emitted.
  const noUsageBody = validateChat({ model: HYDROGEN, messages: [{ role: 'user', content: 'hi' }], stream: true });
  const s2 = new GeminiChatStream(noUsageBody, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY });
  s2.push({ candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 } });
  s2.finish();
  assert.equal(s2.drain().some(c => c.usage), false);
});

test('Gemini Chat grounding produces nested url_citation with UTF-8 byte -> code point offsets and unwraps legacy gcp_call_', () => {
  const payload = {
    candidates: [{
      index: 0, finishReason: 'STOP',
      content: { parts: [
        { thought: true, text: 'skip' },
        { text: '猫🐈' },
        { text: '好棒' },
      ] },
      groundingMetadata: {
        groundingChunks: [{ web: { uri: 'https://example.org/cat', title: 'Cat' } }],
        groundingSupports: [{ segment: { partIndex: 1, startIndex: 0, endIndex: 3 }, groundingChunkIndices: [0] }],
      },
    }],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4, totalTokenCount: 9 },
  };
  const out = fromGeminiChatResponse(payload, validateChat({ model: HYDROGEN, messages: [{ role: 'user', content: 'q' }] }), {
    canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY,
  });
  assert.deepEqual(out.choices[0].message.annotations, [{
    type: 'url_citation',
    url_citation: { url: 'https://example.org/cat', title: 'Cat', start_index: 2, end_index: 3 },
  }]);

  // Legacy gcp_call_ unwraps cleanly to original short id + placeholder signature.
  const old = sealProviderState({ google: { thought_signature: 'OLD' } }, { key: KEY, model: HYDROGEN, callId: 'orig1', name: 'lookup' });
  const legacyId = providerCallId('orig1', old);
  const req = chatToGemini(validateChat({
    model: HYDROGEN,
    messages: [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: null, tool_calls: [{ id: legacyId, type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: legacyId, content: 'ok' },
    ],
  }), { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY }).request;
  assert.equal(req.contents[1].parts[0].functionCall.id, 'orig1');
  assert.equal(req.contents[1].parts[0].thoughtSignature, SKIP_THOUGHT_SIGNATURE);
  assert.equal(req.contents[2].parts[0].functionResponse.id, 'orig1');
});

test('HTTP/UDS: Chat to Gemini validates strictly, degrades llmb2c_ on cross-protocol fallback, and records usage without double-counting', async t => {
  const f = await startFixture(t, (call, res) => {
    const firstText = call.jsonBody?.contents?.[0]?.parts?.[0]?.text;
    if (firstText === 'fb-p2s' && call.url.includes('google-ai-platform')) {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"busy"}}');
      return;
    }
    if (firstText === 'fb-s2p' && call.url.includes('google-ai-studio-1')) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end('{"error":{"code":403,"status":"PERMISSION_DENIED","message":"denied"}}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [
        { functionCall: { id: 'fc1', name: 'lookup', args: { x: 1 } }, thoughtSignature: call.url.includes('studio') ? 'STUDIO-SIG' : 'PLATFORM-SIG' },
      ] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 7, totalTokenCount: 22 },
    }));
  });

  const post = body => fetch(`http://127.0.0.1:${f.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  for (const invalidBody of [
    { model: HYDROGEN, messages: [{ role: 'user', content: 'hi' }], extra_body: {} },
    { model: HYDROGEN, messages: [{ role: 'user', content: 'hi' }], n: 2 },
    { model: HYDROGEN, messages: [{ role: 'user', content: 'hi' }], logprobs: true },
  ]) {
    const r = await post(invalidBody);
    assert.equal(r.status, 400);
  }
  assert.equal(f.calls.length, 0);

  const r1 = await (await post({ model: HYDROGEN, messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'lookup' } }] })).json();
  const id1 = r1.choices[0].message.tool_calls[0].id;
  assert.match(id1, /^llmb2c_/);

  // ai-platform -> ai-studio fallback degrades foreign llmb2c_ signature cleanly.
  const r2 = await (await post({
    model: HYDROGEN,
    tools: [{ type: 'function', function: { name: 'lookup' } }],
    messages: [
      { role: 'user', content: 'fb-p2s' },
      r1.choices[0].message,
      { role: 'tool', tool_call_id: id1, content: 'ok' },
    ],
  })).json();
  assert.equal(f.calls.at(-1).url, '/v1/egress/google-ai-studio-1/models/gemini-4-hydrogen:generateContent');
  assert.equal(f.calls.at(-1).jsonBody.contents[1].parts[0].functionCall.id, 'fc1');
  assert.equal(f.calls.at(-1).jsonBody.contents[1].parts[0].thoughtSignature, SKIP_THOUGHT_SIGNATURE);
  assert.equal(openChatToolId(r2.choices[0].message.tool_calls[0].id, { key: KEY, model: HYDROGEN, protocol: 'ai-studio', name: 'lookup' }).sig, 'STUDIO-SIG');

  // ai-studio -> ai-platform fallback on NEON.
  const n1 = await (await post({ model: NEON, messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'lookup' } }] })).json();
  const nid = n1.choices[0].message.tool_calls[0].id;
  const n2 = await (await post({
    model: NEON,
    tools: [{ type: 'function', function: { name: 'lookup' } }],
    messages: [
      { role: 'user', content: 'fb-s2p' },
      n1.choices[0].message,
      { role: 'tool', tool_call_id: nid, content: 'ok' },
    ],
  })).json();
  assert.equal(f.calls.at(-1).url, '/v1/egress/google-ai-platform/models/gemini-4-neon:generateContent');
  assert.equal(f.calls.at(-1).jsonBody.contents[1].parts[0].thoughtSignature, SKIP_THOUGHT_SIGNATURE);
  assert.equal(openChatToolId(n2.choices[0].message.tool_calls[0].id, { key: KEY, model: NEON, protocol: 'ai-platform', name: 'lookup' }).sig, 'PLATFORM-SIG');

  // UsageStore records thinking tokens without double-counting.
  const row = f.usageStore.queryDetailed({ clientIds: ['tester'] }).rows.find(r => r.model === HYDROGEN && r.upstream === 'google-ai-platform');
  assert.equal(row.input_tokens, 10);
  assert.equal(row.output_tokens_with_reasoning, 12);
});

test('HTTP/UDS: Gemini Chat stream reports mid-stream failures in-band without [DONE]; non-stream returns 502', async t => {
  const text = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Partial answer. ' }] } }] };
  const f = await startFixture(t, (call, res) => {
    const scenario = call.jsonBody.contents[0].parts[0].text;
    const finish = scenario === 'malformed'
      ? [{ candidates: [{ index: 0, finishReason: 'MALFORMED_FUNCTION_CALL', content: { role: 'model', parts: [] } }] }]
      : scenario === 'ok'
        ? [{ candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [] } }] }]
        : []; // 'truncated': upstream ends without a finish reason
    if (call.url.endsWith(':streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const chunk of [text, ...finish]) res.write(`data: ${JSON.stringify(chunk)}\r\n\r\n`);
      res.end();
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ candidates: [{ ...(finish[0]?.candidates[0] ?? {}), index: 0, content: text.candidates[0].content }] }));
    }
  });
  const post = body => fetch(`http://127.0.0.1:${f.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const streamData = async scenario => {
    const r = await post({ model: HYDROGEN, stream: true, messages: [{ role: 'user', content: scenario }] });
    assert.equal(r.status, 200);
    // r.text() rejects if the connection is destroyed; a clean end is required.
    return (await r.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6));
  };

  for (const [scenario, code, message] of [
    ['malformed', 'upstream_protocol_error', 'Upstream stopped with finish reason MALFORMED_FUNCTION_CALL.'],
    ['truncated', 'upstream_stream_error', 'Upstream stream ended without a finish reason.'],
  ]) {
    const data = await streamData(scenario);
    assert.equal(JSON.parse(data[0]).choices[0].delta.content, 'Partial answer. ', scenario);
    assert.ok(!data.includes('[DONE]'), scenario);
    assert.deepEqual(JSON.parse(data.at(-1)), { error: { message, type: 'api_connection_error', param: null, code } }, scenario);
    assert.ok(data.slice(0, -1).every(d => JSON.parse(d).choices?.[0]?.finish_reason == null), scenario);
  }

  const ok = await streamData('ok');
  assert.equal(ok.at(-1), '[DONE]');
  assert.equal(JSON.parse(ok.at(-2)).choices[0].finish_reason, 'stop');

  const r = await post({ model: HYDROGEN, messages: [{ role: 'user', content: 'malformed' }] });
  assert.equal(r.status, 502);
  assert.deepEqual(await r.json(), { error: {
    message: 'Upstream stopped with finish reason MALFORMED_FUNCTION_CALL.', type: 'api_connection_error', param: null, code: 'upstream_protocol_error',
  } });
});
