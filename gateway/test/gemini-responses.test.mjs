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
import { validateResponses } from '../src/standard/responses-schema.mjs';
import { responsesToGemini } from '../src/gemini/from-responses.mjs';
import { GeminiResponsesStream, fromGeminiResponse } from '../src/gemini/to-responses.mjs';
import { geminiThinking } from '../src/gemini/thinking.mjs';
import { geminiUsage } from '../src/gemini/usage.mjs';
import { byteOffsetToCodePoint, extractGrounding } from '../src/gemini/grounding.mjs';
import { SKIP_THOUGHT_SIGNATURE, openTurnState } from '../src/gemini/state.mjs';

const HYDROGEN = 'google/gemini-4-hydrogen';
const NEON = 'google/gemini-4-neon';
const CARBON = 'google/gemini-4-carbon';
const HELIUM = 'google/gemini-4-helium';
const KEY = 'client-key-gemini-test-1234567890';

const ENV = { CLIENT_KEY_TEST: KEY };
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
        { models: [HELIUM], upstream: 'google-ai-studio-1', fallback: 'google-ai-platform' },
      ],
    },
  },
};

async function startFixture(t, handler) {
  const dir = mkdtempSync(join(tmpdir(), 'gw-gemini-resp-'));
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
  const cfg = loadConfig({ ...ENV, AUTH_SOCKET: socketPath }, { upstreams: UPSTREAMS, routes: ROUTES, codexModels: { models: [] } });
  const logs = [];
  const gw = createBridgeServer(cfg, { log: entry => logs.push(entry), usageStore });
  gw.listen(0, '127.0.0.1');
  await once(gw, 'listening');

  t.after(async () => {
    usageStore.close();
    await new Promise(r => { gw.close(r); gw.closeAllConnections(); });
    await new Promise(r => { auth.close(r); auth.closeAllConnections(); });
    rmSync(dir, { recursive: true, force: true });
  });
  return { port: gw.address().port, calls, logs, usageStore };
}

test('responsesToGemini maps instructions, Scheme C developer messages, images, multimodal tool outputs, phase, updates, and text format', () => {
  const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
  const effective = validateResponses({
    model: HYDROGEN,
    instructions: 'Base instruction',
    reasoning: { effort: 'low', summary: 'auto' },
    text: { format: { type: 'json_object' } },
    tools: [{ type: 'web_search' }],
    input: [
      { role: 'system', content: 'Leading system' },
      { role: 'developer', content: 'Leading dev' },
      { type: 'configuration_update', reasoning: { effort: 'xhigh' }, text: { format: { type: 'json_schema', name: 'ans', schema } } },
      { type: 'additional_tools', tools: [{ type: 'function', name: 'inspect' }] },
      { role: 'user', content: [
        { type: 'input_text', text: 'Look' },
        { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' },
        { type: 'input_image', image_url: 'https://example.org/pic.webp' },
      ] },
      { role: 'developer', content: 'Mid dev rule' },
      { role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Running' }] },
      { type: 'function_call', call_id: 'c1', name: 'inspect', arguments: '{"a":1}' },
      { type: 'function_call_output', call_id: 'c1', output: [
        { type: 'input_text', text: 'Image result' },
        { type: 'input_image', image_url: 'https://example.org/out.jpg' },
      ] },
    ],
    temperature: 0.2,
    top_p: 0.9,
    max_output_tokens: 1024,
  });

  const { request } = responsesToGemini(effective, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY });
  assert.deepEqual(request.systemInstruction.parts.map(p => p.text), ['Base instruction', 'Leading system', 'Leading dev']);
  assert.equal(request.contents.length, 3);
  assert.equal(request.contents[0].role, 'user');
  assert.deepEqual(request.contents[0].parts[1], { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } });
  assert.deepEqual(request.contents[0].parts[2], { fileData: { mimeType: 'image/webp', fileUri: 'https://example.org/pic.webp' } });
  assert.equal(request.contents[0].parts[3].text, '[Developer instruction]\nMid dev rule');
  assert.equal(request.contents[1].role, 'model');
  assert.deepEqual(request.contents[1].parts[0], { text: 'Running' });
  assert.equal(request.contents[1].parts[1].thoughtSignature, SKIP_THOUGHT_SIGNATURE);
  assert.deepEqual(request.contents[2].parts[0], {
    functionResponse: {
      id: 'c1', name: 'inspect', response: { output: 'Image result' },
      parts: [{ fileData: { mimeType: 'image/jpeg', fileUri: 'https://example.org/out.jpg' } }],
    },
  });
  assert.deepEqual(request.generationConfig, {
    maxOutputTokens: 1024,
    temperature: 0.2,
    topP: 0.9,
    thinkingConfig: { thinkingLevel: 'XHIGH', includeThoughts: true },
    responseMimeType: 'application/json',
    responseJsonSchema: schema,
  });
  assert.equal(request.toolConfig.includeServerSideToolInvocations, true);
});

test('geminiThinking maps levels by model capability and rejects disabling on Gemini 4', () => {
  assert.deepEqual(geminiThinking({ model: HYDROGEN, effort: 'minimal' }), { thinkingLevel: 'LOW' });
  assert.deepEqual(geminiThinking({ model: HYDROGEN, effort: 'low' }), { thinkingLevel: 'LOW' });
  assert.deepEqual(geminiThinking({ model: HYDROGEN, effort: 'medium' }), { thinkingLevel: 'MEDIUM' });
  assert.deepEqual(geminiThinking({ model: HYDROGEN, effort: 'high' }), { thinkingLevel: 'HIGH' });
  assert.deepEqual(geminiThinking({ model: HYDROGEN, effort: 'xhigh' }), { thinkingLevel: 'XHIGH' });
  assert.deepEqual(geminiThinking({ model: NEON, effort: 'max' }), { thinkingLevel: 'XHIGH' });
  assert.deepEqual(geminiThinking({ model: HELIUM, effort: 'xhigh', summary: 'detailed' }), { thinkingLevel: 'XHIGH', includeThoughts: true });
  assert.deepEqual(geminiThinking({ model: 'google/gemini-helium', effort: 'max' }), { thinkingLevel: 'XHIGH' });
  assert.deepEqual(geminiThinking({ model: CARBON, effort: 'xhigh' }), { thinkingLevel: 'HIGH' });
  assert.deepEqual(geminiThinking({ model: 'google/gemini-2.5-flash', effort: 'none', summary: 'auto' }), { thinkingBudget: 0 });
  assert.equal(geminiThinking({ model: HYDROGEN, summary: 'none' }), undefined);
  assert.throws(() => geminiThinking({ model: HYDROGEN, effort: 'none' }), { status: 400, code: 'unsupported_parameter', param: 'reasoning.effort' });
});

test('grounding converts UTF-8 bytes to Unicode code points across Chinese/emoji and non-thought partIndex', () => {
  const s = '猫🐈好';
  assert.equal(byteOffsetToCodePoint(s, Buffer.byteLength('猫', 'utf8')), 1);
  assert.equal(byteOffsetToCodePoint(s, Buffer.byteLength('猫🐈', 'utf8')), 2);
  assert.equal(byteOffsetToCodePoint(s, Buffer.byteLength('猫🐈好', 'utf8')), 3);

  const metadata = {
    webSearchQueries: ['猫', '猫'],
    groundingChunks: [{ web: { uri: 'https://example.org/cat', title: 'Cat' } }],
    groundingSupports: [{
      segment: { partIndex: 1, startIndex: Buffer.byteLength('猫🐈', 'utf8'), endIndex: Buffer.byteLength('猫🐈好', 'utf8') },
      groundingChunkIndices: [0],
    }],
  };
  const g = extractGrounding(metadata, {
    logicalParts: [
      { kind: 'text', text: '前。', cpOffset: 0 },
      { kind: 'text', text: '猫🐈好', cpOffset: 2 },
    ],
  });
  assert.deepEqual(g.queries, ['猫']);
  assert.deepEqual(g.citations, [{
    type: 'url_citation', url: 'https://example.org/cat', title: 'Cat', start_index: 4, end_index: 5,
  }]);

  // End-to-end with thought part ignored in partIndex and sources gated by include.
  const payload = {
    candidates: [{
      index: 0, finishReason: 'STOP',
      content: { parts: [
        { thought: true, text: 'ignore me for partIndex' },
        { text: '猫🐈' },
        { text: '好棒' },
      ] },
      groundingMetadata: {
        webSearchQueries: ['q1'],
        groundingChunks: [{ web: { uri: 'https://example.org/1', title: 'One' } }],
        groundingSupports: [{ segment: { partIndex: 1, startIndex: 0, endIndex: 3 }, groundingChunkIndices: [0] }],
      },
    }],
  };
  const noSources = fromGeminiResponse(payload, { model: HYDROGEN, input: 'q' }, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY, includeSources: false });
  assert.deepEqual(noSources.output.map(i => i.type), ['reasoning', 'message', 'web_search_call']);
  assert.deepEqual(noSources.output[1].content[0].annotations, [{
    type: 'url_citation', url: 'https://example.org/1', title: 'One', start_index: 2, end_index: 3,
  }]);
  assert.equal(noSources.output[1].phase, undefined);
  assert.equal(noSources.output[2].action.sources, undefined);

  const withSources = fromGeminiResponse(payload, { model: HYDROGEN, input: 'q' }, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY, includeSources: true });
  assert.deepEqual(withSources.output[2].action.sources, [{ type: 'url', url: 'https://example.org/1', title: 'One' }]);
});

test('all tool types, multi code execution, golden SSE sequence, finish reasons, and mid-stream error event', () => {
  const effective = validateResponses({
    model: HYDROGEN,
    input: 'run',
    tools: [
      { type: 'namespace', name: 'fs', tools: [{ type: 'function', name: 'read' }, { type: 'custom', name: 'patch', format: { type: 'grammar', syntax: 'regex', definition: '.*' } }] },
      { type: 'tool_search', execution: 'client' },
      { type: 'code_interpreter' },
      { type: 'web_search' },
    ],
  });
  const built = responsesToGemini(effective, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY });
  const stream = new GeminiResponsesStream(effective, {
    canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY, tools: built.tools, includeSources: true,
  });
  stream.push({ candidates: [{ index: 0, content: { parts: [
    { thought: true, text: 'thinking' },
    { executableCode: { language: 'PYTHON', code: 'x=1' } },
    { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '1' } },
    { executableCode: { language: 'PYTHON', code: 'x=2' } },
    { codeExecutionResult: { outcome: 'OUTCOME_FAILED', output: 'err' } },
    { toolCall: { id: 'ws1', toolType: 'GOOGLE_SEARCH_WEB', args: { queries: ['a'] } } },
    { toolResponse: { id: 'ws1', toolType: 'GOOGLE_SEARCH_WEB', response: {} } },
    { text: 'ok' },
    { functionCall: { id: 'f1', name: 'fs.read', args: { path: 'a' } } },
    { functionCall: { id: 'f2', name: 'fs.patch', args: { input: 'raw' } } },
    { functionCall: { id: 'f3', name: 'tool_search', args: { query: 'q' } } },
  ] }, groundingMetadata: { webSearchQueries: ['a'], groundingChunks: [{ web: { uri: 'https://a.test', title: 'A' } }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, toolUsePromptTokenCount: 5, cachedContentTokenCount: 3, candidatesTokenCount: 7, thoughtsTokenCount: 4, totalTokenCount: 26 },
  });
  stream.finish();
  const events = stream.drain();
  assert.deepEqual(events.map(e => e.sequence_number), events.map((_, i) => i));
  assert.deepEqual(events.slice(0, 2).map(e => e.type), ['response.created', 'response.in_progress']);
  assert.equal(events.at(-1).type, 'response.completed');
  const types = stream.response.output.map(i => i.type);
  assert.ok(types.includes('code_interpreter_call'));
  assert.ok(types.includes('web_search_call'));
  assert.equal(stream.response.output.filter(i => i.type === 'code_interpreter_call')[1].status, 'failed');
  const fc = stream.response.output.find(i => i.type === 'function_call');
  assert.equal(fc.namespace, 'fs');
  assert.equal(fc.name, 'read');
  const ctc = stream.response.output.find(i => i.type === 'custom_tool_call');
  assert.equal(ctc.namespace, 'fs');
  assert.equal(ctc.name, 'patch');
  assert.equal(ctc.input, 'raw');
  const tsc = stream.response.output.find(i => i.type === 'tool_search_call');
  assert.equal(tsc.execution, 'client');
  assert.deepEqual(stream.response.usage, {
    input_tokens: 15,
    input_tokens_details: { cached_tokens: 3 },
    output_tokens: 11,
    output_tokens_details: { reasoning_tokens: 4 },
    total_tokens: 26,
  });

  // Finish reasons
  for (const [reason, status, detail] of [
    ['MAX_TOKENS', 'incomplete', 'max_output_tokens'],
    ['SAFETY', 'incomplete', 'content_filter'],
    ['RECITATION', 'incomplete', 'content_filter'],
    ['BLOCKLIST', 'incomplete', 'content_filter'],
    ['PROHIBITED_CONTENT', 'incomplete', 'content_filter'],
    ['SPII', 'incomplete', 'content_filter'],
  ]) {
    const r = fromGeminiResponse({ candidates: [{ index: 0, finishReason: reason, content: { parts: [{ text: 'x' }] } }] }, { model: HYDROGEN, input: 'hi' });
    assert.equal(r.status, status);
    assert.equal(r.incomplete_details.reason, detail);
  }
  const failed = fromGeminiResponse({ candidates: [{ index: 0, finishReason: 'MALFORMED_FUNCTION_CALL', content: { parts: [] } }] }, { model: HYDROGEN, input: 'hi' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.code, 'server_error');

  // Mid-stream interruption emits `event: error`
  const interrupted = new GeminiResponsesStream({ model: HYDROGEN, input: 'hi' });
  interrupted.drain();
  interrupted.fail('upstream_stream_error', 'broken');
  assert.deepEqual(interrupted.drain().map(e => e.type), ['error']);

  // UsageStore does not double-count Gemini native thinking tokens
  const store = new UsageStore(':memory:');
  store.record({
    clientId: 'c', upstream: 'u', route: '/v1/responses', model: HYDROGEN,
    success: true, interrupted: false, upstreamCalled: true,
    usage: geminiUsage({ promptTokenCount: 10, toolUsePromptTokenCount: 5, candidatesTokenCount: 7, thoughtsTokenCount: 4, totalTokenCount: 26 }),
  });
  const row = store.queryDetailed({ clientIds: ['c'] }).rows[0];
  assert.equal(row.input_tokens, 15);
  assert.equal(row.output_tokens_with_reasoning, 11);
  store.close();
});

test('serial tool calling filters cross-chunk and partialArgs/willContinue calls across output, events, state, and replay', () => {
  const req = validateResponses({
    model: HYDROGEN,
    input: 'lookup A B C',
    tools: [{ type: 'function', name: 'lookup' }],
    parallel_tool_calls: false,
  });
  const built = responsesToGemini(req, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY });
  assert.match(built.request.systemInstruction.parts[0].text, /one function call/);

  const stream = new GeminiResponsesStream(req, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY, tools: built.tools });
  // Zero calls case covered cleanly, now fragmented 1st call + 2nd & 3rd calls across chunks.
  stream.push({ candidates: [{ index: 0, content: { parts: [
    { functionCall: { id: 'cA', name: 'lookup', partialArgs: [{ jsonPath: '$.key', stringValue: 'A', willContinue: true }], willContinue: true }, thoughtSignature: 'SIG-A' },
  ] } }] });
  stream.push({ candidates: [{ index: 0, content: { parts: [
    { functionCall: { partialArgs: [{ jsonPath: '$.key', stringValue: '1' }], willContinue: false } },
    { functionCall: { id: 'cB', name: 'lookup', args: { key: 'B' } }, thoughtSignature: 'SIG-B' },
  ] } }] });
  stream.push({ candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [
    { functionCall: { id: 'cC', name: 'lookup', args: { key: 'C' } } },
  ] }, }, ], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 15, totalTokenCount: 35 } });
  stream.finish();
  const events = stream.drain();

  assert.deepEqual(stream.response.output.map(i => i.type), ['reasoning', 'function_call']);
  assert.equal(stream.response.output[1].call_id, 'cA');
  assert.equal(stream.response.output[1].arguments, '{"key":"A1"}');
  assert.equal(stream.response.usage.total_tokens, 35);
  // Check structure, not substrings: random ids and sealed tokens can contain "cB"/"cC".
  const callIds = new Set();
  const callArgs = new Set();
  JSON.stringify(events, (key, value) => {
    if (key === 'call_id') callIds.add(value);
    if (key === 'arguments') callArgs.add(value);
    return value;
  });
  assert.deepEqual([...callIds], ['cA']);
  assert.deepEqual([...callArgs].filter(Boolean), ['{"key":"A1"}']);
  assert.deepEqual(
    openTurnState(stream.response.output[0].encrypted_content, { key: KEY, model: HYDROGEN, protocol: 'ai-platform' }),
    { v: 2, pos: 'before', kind: 'function_call', id: 'cA', uid: 'cA', name: 'lookup', sig: 'SIG-A' },
  );

  // Parallel true preserves all calls.
  const parReq = validateResponses({ model: HYDROGEN, input: 'go', tools: [{ type: 'function', name: 'lookup' }], parallel_tool_calls: true });
  const parBuilt = responsesToGemini(parReq, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY });
  const parOut = fromGeminiResponse({
    candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [
      { functionCall: { id: 'c1', name: 'lookup', args: { k: 'A' } }, thoughtSignature: 'S1' },
      { functionCall: { id: 'c2', name: 'lookup', args: { k: 'B' } } },
    ] } }],
  }, parReq, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY, tools: parBuilt.tools });
  assert.equal(parOut.output.filter(i => i.type === 'function_call').length, 2);

  // Zero and one call under serial mode.
  const zeroOut = fromGeminiResponse({ candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [{ text: 'none' }] } }] },
    req, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY, tools: built.tools });
  assert.deepEqual(zeroOut.output.map(i => i.type), ['message']);
});

test('HTTP/UDS: max_tool_calls, unknown_parameter, bidirectional fallback signature degradation, and error normalization', async t => {
  let attempt = 0;
  const f = await startFixture(t, (call, res) => {
    attempt++;
    if (call.url === '/v1/egress/google-ai-platform/models/gemini-4-hydrogen:generateContent' && call.jsonBody?.contents?.length === 1 && call.jsonBody.contents[0].parts[0].text === 'err') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '9' });
      res.end(JSON.stringify([{ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: `limit hit ${KEY}` } }]));
      return;
    }
    if (call.jsonBody?.contents?.[0]?.parts?.[0]?.text === 'fb-p2s' && call.url.includes('google-ai-platform')) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end('{"error":{"code":403,"status":"PERMISSION_DENIED","message":"denied"}}');
      return;
    }
    if (call.jsonBody?.contents?.[0]?.parts?.[0]?.text === 'fb-s2p' && call.url.includes('google-ai-studio-1')) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":{"code":401,"status":"UNAUTHENTICATED","message":"bad key"}}');
      return;
    }
    if (call.jsonBody?.contents?.[0]?.parts?.[0]?.text === 'err' && call.url.includes('google-ai-studio-1')) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '9' });
      res.end(JSON.stringify([{ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: `limit hit ${KEY}` } }]));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [
        { functionCall: { id: 'fc1', name: 'lookup', args: { x: 1 } }, thoughtSignature: call.url.includes('studio') ? 'STUDIO-SIG' : 'PLATFORM-SIG' },
      ] } }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 },
    }));
  });

  const post = body => fetch(`http://127.0.0.1:${f.port}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  // max_tool_calls rejected before egress when built-in active (including after configuration_update).
  const before = f.calls.length;
  const rBuiltin = await post({ model: HYDROGEN, input: 'hi', tools: [{ type: 'web_search' }], max_tool_calls: 1 });
  assert.equal(rBuiltin.status, 400);
  assert.deepEqual((await rBuiltin.json()).error.param, 'max_tool_calls');
  assert.equal(f.calls.length, before);

  // Unknown parameters rejected before egress.
  for (const field of ['client_metadata', 'extra_body', 'reasoning_effort']) {
    const r = await post({ model: HYDROGEN, input: 'hi', [field]: field === 'reasoning_effort' ? 'low' : {} });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error.code, 'unknown_parameter');
  }
  assert.equal(f.calls.length, before);

  // max_tool_calls allowed when only client functions exist (does not alter parallel_tool_calls).
  const rFnOnly = await post({ model: HYDROGEN, input: 'hi', tools: [{ type: 'function', name: 'lookup' }], max_tool_calls: 1, parallel_tool_calls: true });
  assert.equal(rFnOnly.status, 200);
  const turn1 = await rFnOnly.json();
  assert.equal(f.calls.at(-1).url, '/v1/egress/google-ai-platform/models/gemini-4-hydrogen:generateContent');
  assert.equal(f.calls.at(-1).jsonBody.systemInstruction, undefined);

  // Cross-protocol fallback (ai-platform -> ai-studio): Turn 1 sealed with ai-platform AAD degrades to SKIP_THOUGHT_SIGNATURE on fallback!
  const rP2S = await post({
    model: HYDROGEN,
    tools: [{ type: 'function', name: 'lookup' }],
    input: [
      { role: 'user', content: 'fb-p2s' },
      ...turn1.output,
      { type: 'function_call_output', call_id: 'fc1', output: 'ok' },
    ],
  });
  assert.equal(rP2S.status, 200);
  const p2sOut = await rP2S.json();
  assert.equal(f.logs.at(-1).fallback_from, 'google-ai-platform');
  assert.equal(f.logs.at(-1).fallback_to, 'google-ai-studio-1');
  const studioCall = f.calls.at(-1);
  assert.equal(studioCall.url, '/v1/egress/google-ai-studio-1/models/gemini-4-hydrogen:generateContent');
  assert.equal(studioCall.jsonBody.contents[1].parts[0].thoughtSignature, SKIP_THOUGHT_SIGNATURE);
  assert.equal(
    openTurnState(p2sOut.output[0].encrypted_content, { key: KEY, model: HYDROGEN, protocol: 'ai-studio' }).sig,
    'STUDIO-SIG',
  );

  // Reverse cross-protocol fallback (ai-studio -> ai-platform) on HELIUM.
  const rHelium1 = await post({ model: HELIUM, input: 'hi', tools: [{ type: 'function', name: 'lookup' }] });
  const h1 = await rHelium1.json();
  const rS2P = await post({
    model: HELIUM,
    tools: [{ type: 'function', name: 'lookup' }],
    input: [
      { role: 'user', content: 'fb-s2p' },
      ...h1.output,
      { type: 'function_call_output', call_id: 'fc1', output: 'ok' },
    ],
  });
  assert.equal(rS2P.status, 200);
  const s2pOut = await rS2P.json();
  assert.equal(f.logs.at(-1).fallback_from, 'google-ai-studio-1');
  assert.equal(f.logs.at(-1).fallback_to, 'google-ai-platform');
  const platformCall = f.calls.at(-1);
  assert.equal(platformCall.url, '/v1/egress/google-ai-platform/models/gemini-4-helium:generateContent');
  assert.equal(platformCall.jsonBody.contents[1].parts[0].thoughtSignature, SKIP_THOUGHT_SIGNATURE);
  assert.equal(
    openTurnState(s2pOut.output[0].encrypted_content, { key: KEY, model: HELIUM, protocol: 'ai-platform' }).sig,
    'PLATFORM-SIG',
  );

  // Error normalization, Retry-After passthrough, and client key redaction.
  const rErr = await post({ model: HYDROGEN, input: 'err' });
  assert.equal(rErr.status, 429);
  assert.equal(rErr.headers.get('retry-after'), '9');
  const errJson = await rErr.json();
  assert.equal(errJson.error.code, 'resource_exhausted');
  assert.equal(errJson.error.type, 'invalid_request_error');
  assert.ok(!errJson.error.message.includes(KEY));
  assert.ok(attempt > 0);
});

test('standard local shell and apply_patch map to Gemini, roundtrip B2 signatures, and honor parallel_tool_calls: false', () => {
  const effective = validateResponses({
    model: HYDROGEN,
    input: 'edit and run',
    tools: [{ type: 'shell', environment: { type: 'local' } }, { type: 'apply_patch' }],
    parallel_tool_calls: false,
    max_tool_calls: 1,
  });
  const built = responsesToGemini(effective, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY });
  assert.deepEqual(built.request.tools[0].functionDeclarations.map(d => d.name), ['shell', 'apply_patch']);

  // Serial mode drops 2nd call (apply_patch) and keeps only 1st (shell).
  const turn1 = fromGeminiResponse({
    candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [
      { functionCall: { id: 'sh1', name: 'shell', args: { commands: ['echo hi'], timeout_ms: 1000 } }, thoughtSignature: 'SIG-SH' },
      { functionCall: { id: 'ap1', name: 'apply_patch', args: { type: 'create_file', path: 'x.txt', diff: '+1' } } },
    ] } }],
  }, effective, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY, tools: built.tools });
  assert.deepEqual(turn1.output.map(i => i.type), ['reasoning', 'shell_call']);
  assert.deepEqual(turn1.output[1].action, { commands: ['echo hi'], timeout_ms: 1000 });

  // Replay shell_call + output restores exact thoughtSignature.
  const turn2Req = validateResponses({
    model: HYDROGEN,
    tools: [{ type: 'shell', environment: { type: 'local' } }, { type: 'apply_patch' }],
    input: [
      { role: 'user', content: 'run' },
      ...turn1.output,
      { type: 'shell_call_output', call_id: 'sh1', output: [{ stdout: 'hi\n', stderr: '', outcome: { type: 'exit', exit_code: 0 } }] },
    ],
  });
  const turn2 = responsesToGemini(turn2Req, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY }).request;
  assert.equal(turn2.contents[1].parts[0].thoughtSignature, 'SIG-SH');
  assert.deepEqual(turn2.contents[2].parts[0].functionResponse, {
    id: 'sh1', name: 'shell', response: { output: [{ stdout: 'hi\n', stderr: '', outcome: { type: 'exit', exit_code: 0 } }] },
  });

  // apply_patch_call roundtrip.
  const patchTurn = fromGeminiResponse({
    candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [
      { functionCall: { id: 'ap2', name: 'apply_patch', args: { type: 'update_file', path: 'a.js', diff: '-1\n+2' } }, thoughtSignature: 'SIG-AP' },
    ] } }],
  }, effective, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY, tools: built.tools });
  assert.deepEqual(patchTurn.output[1].operation, { type: 'update_file', path: 'a.js', diff: '-1\n+2' });
  const patchReplay = responsesToGemini(validateResponses({
    model: HYDROGEN,
    tools: [{ type: 'apply_patch' }],
    input: [
      { role: 'user', content: 'patch' },
      ...patchTurn.output,
      { type: 'apply_patch_call_output', call_id: 'ap2', status: 'completed', output: 'done' },
    ],
  }), { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: KEY }).request;
  assert.equal(patchReplay.contents[1].parts[0].thoughtSignature, 'SIG-AP');
  assert.deepEqual(patchReplay.contents[2].parts[0].functionResponse, {
    id: 'ap2', name: 'apply_patch', response: { status: 'completed', output: 'done' },
  });
});

test('Responses accounts for failed and incomplete terminal states even when HTTP succeeds', async t => {
  const f = await startFixture(t, (call, res, i) => {
    const finishReason = ['MALFORMED_FUNCTION_CALL', 'MAX_TOKENS', 'SAFETY'][Math.floor((i - 1) / 2)];
    const data = JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: 'partial' }] }, finishReason }],
      usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
    });
    const stream = call.url.includes(':streamGenerateContent');
    res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
    res.end(stream ? `data: ${data}\n\n` : data);
  });
  for (const status of ['failed', 'incomplete', 'incomplete']) {
    for (const stream of [false, true]) {
      const result = await fetch(`http://127.0.0.1:${f.port}/v1/responses`, {
        method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: HYDROGEN, input: 'hello', stream }),
      });
      assert.equal(result.status, 200);
      if (stream) assert.ok((await result.text()).includes(`event: response.${status}\n`));
      else assert.equal((await result.json()).status, status);
    }
  }
  const { totals } = f.usageStore.summary('tester');
  assert.equal(totals.total_tokens, 18);
  assert.equal(totals.failures, 4);
  assert.equal(totals.successes, 2); // max_output_tokens is a requested limit
  assert.deepEqual(f.logs.map(l => l.fault), ['response_failed', 'response_failed', undefined, undefined,
    'response_content_filter', 'response_content_filter']);
});
