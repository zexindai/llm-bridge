import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { loadConfig } from '../src/config.mjs';
import { hasDuplicateTopLevelKey } from '../src/chat-body.mjs';
import { createBridgeServer } from '../src/relay.mjs';
import { UsageStore } from '../src/usage.mjs';
import { openChatToolId } from '../src/gemini/state.mjs';
import { responsesToGemini } from '../src/gemini/from-responses.mjs';
import { validateResponses } from '../src/standard/responses-schema.mjs';
import { openTurnState, SKIP_THOUGHT_SIGNATURE } from '../src/gemini/state.mjs';

const NEON = 'google/gemini-4-neon';
const HYDROGEN = 'google/gemini-4-hydrogen';
const ARGON = 'google/gemini-4-argon';
const DEEPSEEK = 'deepseek-ai/deepseek-v4.1-flash-1017-maas';

const ENV = {
  CLIENT_KEY_SELFUSE: 'client-selfuse-secret-1234567890abcdef',
  CLIENT_KEY_SHARED: 'client-shared-secret-1234567890abcdef',
};

const UPSTREAMS = {
  version: 1,
  upstreams: {
    'google-ai-platform': {
      vendor: 'google',
      protocol: 'ai-platform',
      auth: { type: 'api_key', secret_env: 'UPSTREAM_GOOGLE_AI_PLATFORM_KEY' },
      project_id: 'proj-alpha',
      embedding_location: 'us-central1',
      visibility: 'shared',
      billing: { mode: 'payg', pricing: 'gcp-global-standard' },
    },
    'google-ai-studio-1': {
      vendor: 'google',
      protocol: 'ai-studio',
      auth: { type: 'api_key', secret_env: 'UPSTREAM_GOOGLE_AI_STUDIO_KEY_1' },
      visibility: 'shared',
      billing: { mode: 'payg' },
    },
    'chatgpt-personal': {
      vendor: 'openai',
      protocol: 'siwc-responses',
      auth: { type: 'oauth', provider: 'openai-siwc', app: 'chatgpt-oauth' },
      visibility: 'personal',
      billing: { mode: 'subscription' },
    },
  },
};

const ROUTES = {
  version: 1,
  clients: {
    selfuse: {
      key_env: 'CLIENT_KEY_SELFUSE',
      label: 'selfuse',
      allow_personal: true,
      search_model: HYDROGEN,
      compat: ['codex'],
      routes: [
        {
          models: [ARGON, HYDROGEN, NEON, DEEPSEEK],
          upstream: 'google-ai-platform',
          fallback: 'google-ai-studio-1',
        },
        {
          model_prefix: 'chatgpt/',
          strip_prefix: true,
          upstream: 'chatgpt-personal',
        },
      ],
    },
    shared: {
      key_env: 'CLIENT_KEY_SHARED',
      label: 'shared',
      allow_personal: false,
      compat: ['codex'],
      routes: [
        {
          models: [ARGON],
          upstream: 'google-ai-platform',
        },
      ],
    },
  },
};

const CODEX_MODELS = {
  models: [
    { slug: ARGON, display_name: 'Argon' },
    { slug: HYDROGEN, display_name: 'Hydrogen' },
    { slug: NEON, display_name: 'Neon' },
  ],
};

async function startUDSAuth(t, handler) {
  const dir = mkdtempSync(join(tmpdir(), 'gw-google-test-'));
  const socketPath = join(dir, 'app.sock');
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bytes = Buffer.concat(chunks);
    let jsonBody = null;
    if (bytes.length > 0 && req.headers['content-type']?.includes('json')) {
      try {
        const plain = req.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes;
        jsonBody = JSON.parse(plain.toString('utf8'));
      } catch { /* keep raw bytes */ }
    }
    const call = { method: req.method, url: req.url, headers: req.headers, bytes, jsonBody };
    calls.push(call);
    await handler(call, req, res, calls.length);
  });
  server.listen(socketPath);
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    rmSync(dir, { recursive: true, force: true });
  });
  return { socketPath, calls, server };
}

async function startGateway(t, socketPath, { diagnostics = false, usageStore, routes = ROUTES, idleTimeoutMs } = {}) {
  const logs = [];
  const recorded = Promise.withResolvers();
  const config = loadConfig({ ...ENV, AUTH_SOCKET: socketPath, IDLE_TIMEOUT_MS: idleTimeoutMs?.toString() }, { upstreams: UPSTREAMS, routes, codexModels: CODEX_MODELS });
  const gw = createBridgeServer(config, {
    log: e => { logs.push(e); if (e.route) recorded.resolve(e); },
    reasoningDiagnosticsEnabled: () => diagnostics,
    usageStore,
  });
  gw.listen(0, '127.0.0.1');
  await once(gw, 'listening');
  t.after(() => new Promise(resolve => { gw.close(resolve); gw.closeAllConnections(); }));
  return { port: gw.address().port, logs, config, recorded: recorded.promise };
}

test('MaaS Chat keeps raw gzip bytes with strict validation; Gemini Chat routes native and falls back on 401', async t => {
  const authMock = await startUDSAuth(t, (call, _req, res, n) => {
    for (const forbidden of ['authorization', 'x-goog-api-key', 'x-api-key', 'proxy-authorization']) {
      assert.equal(call.headers[forbidden], undefined, `header ${forbidden} leaked to auth.sock`);
    }
    if (call.url === '/v1/egress/google-ai-platform/chat/completions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: DEEPSEEK,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'maas ok' } }],
        usage: { prompt_tokens: 6, completion_tokens: 3, total_tokens: 9 },
      }));
      return;
    }
    if (call.url === '/v1/egress/google-ai-platform/models/gemini-4-neon:generateContent') {
      res.writeHead(401, { 'content-type': 'application/json', 'retry-after': '12' });
      res.end('{"error":{"code":401,"status":"UNAUTHENTICATED","message":"quota"}}');
      return;
    }
    if (call.url === '/v1/egress/google-ai-studio-1/models/gemini-4-neon:generateContent') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [{ text: '你好 🐈' }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 },
      }));
      return;
    }
    res.writeHead(500).end(JSON.stringify({ n }));
  });

  const usageStore = new UsageStore(':memory:');
  t.after(() => usageStore.close());
  const gw = await startGateway(t, authMock.socketPath, { diagnostics: true, usageStore });

  // Strict validation rejects unknown key before reaching auth.
  const bad = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: DEEPSEEK, messages: [{ role: 'user', content: 'hi' }], extra_body: {} }),
  });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, 'unknown_parameter');
  assert.equal(authMock.calls.length, 0);

  // MaaS preserves raw gzip bytes and does not rewrite responses.
  const maasCompressed = gzipSync(JSON.stringify({ model: DEEPSEEK, messages: [{ role: 'user', content: 'hi' }] }));
  const maasRes = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`,
      'x-goog-api-key': 'spoofed-client-header',
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'x-request-id': 'spoofed-client-req',
    },
    body: maasCompressed,
  });
  assert.equal(maasRes.status, 200);
  assert.equal((await maasRes.json()).choices[0].message.content, 'maas ok');
  assert.equal(authMock.calls[0].url, '/v1/egress/google-ai-platform/chat/completions');
  assert.deepEqual(authMock.calls[0].bytes, maasCompressed);
  assert.notEqual(authMock.calls[0].headers['x-request-id'], 'spoofed-client-req');

  // Gemini native Chat falls back from AI Platform to AI Studio on 401.
  const gemRes = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`,
      'content-type': 'application/json',
      'content-encoding': 'gzip',
    },
    body: gzipSync(JSON.stringify({ model: NEON, messages: [{ role: 'user', content: '巴黎 🐈' }] })),
  });
  assert.equal(gemRes.status, 200);
  assert.equal((await gemRes.json()).choices[0].message.content, '你好 🐈');
  assert.equal(authMock.calls[1].url, '/v1/egress/google-ai-platform/models/gemini-4-neon:generateContent');
  assert.equal(authMock.calls[2].url, '/v1/egress/google-ai-studio-1/models/gemini-4-neon:generateContent');

  const diag = JSON.stringify(gw.logs.filter(l => l.event === 'reasoning_diagnostic'));
  assert.ok(!diag.includes(ENV.CLIENT_KEY_SELFUSE));
  const gemLog = gw.logs.filter(l => l.route === '/v1/chat/completions').find(l => l.model === NEON);
  assert.equal(gemLog.upstream, 'google-ai-studio-1');
  assert.equal(gemLog.fallback_from, 'google-ai-platform');
  assert.equal(gemLog.fallback_status, 401);

  const neonRow = usageStore.queryDetailed({ clientIds: ['selfuse'] }).rows.find(r => r.model === NEON);
  assert.equal(neonRow.upstream, 'google-ai-studio-1');
  assert.equal(neonRow.input_tokens, 10);
});

test('Google Responses SSE/JSON translation, search override, thought signature seal, MaaS route, and codex catalog', async t => {
  const authMock = await startUDSAuth(t, (call, _req, res) => {
    if (call.url === '/v1/upstreams/chatgpt-personal/models') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":{"code":"not_connected","action":"authorize"}}');
      return;
    }
    if (call.url === '/v1/egress/google-ai-platform/models/gemini-4-hydrogen:streamGenerateContent') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({
        candidates: [{
          index: 0,
          finishReason: 'STOP',
          content: {
            parts: [{
              functionCall: {
                id: 'call_patch_1',
                name: 'apply_patch',
                args: { input: '*** Begin Patch\n*** End Patch' },
              },
              thoughtSignature: 'sig-opaque-xyz',
            }],
          },
        }],
        usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 5, thoughtsTokenCount: 8, totalTokenCount: 28 },
      })}\n\n`);
      res.end();
      return;
    }
    if (call.url === '/v1/egress/google-ai-platform/models/gemini-4-hydrogen:generateContent') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '5' });
      res.end('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"rate"}}');
      return;
    }
    if (call.url === '/v1/egress/google-ai-studio-1/models/gemini-4-hydrogen:generateContent') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{
          finishReason: 'STOP',
          content: { parts: [{ text: 'Search answer' }] },
          groundingMetadata: { webSearchQueries: ['node 24'], groundingChunks: [{ web: { uri: 'https://nodejs.org/', title: 'Node.js' } }] },
        }],
        usageMetadata: { promptTokenCount: 8, cachedContentTokenCount: 2, candidatesTokenCount: 4, thoughtsTokenCount: 6, totalTokenCount: 20 },
      }));
      return;
    }
    if (call.url === '/v1/egress/google-ai-platform/chat/completions') {
      if (call.jsonBody?.tool_choice?.type === 'allowed_tools') {
        // Google-shaped error from the OpenAI-compatible endpoint.
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ error: { code: 400, message: 'tool_choice type must be function', status: 'INVALID_ARGUMENT' } }]));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'maas ok' } }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }));
      return;
    }
    res.writeHead(500).end('{}');
  });

  const usageStore = new UsageStore(':memory:');
  t.after(() => usageStore.close());
  const gw = await startGateway(t, authMock.socketPath, { usageStore });

  // 1. /v1/codex/models works even when chatgpt-personal is disconnected
  const codexRes = await fetch(`http://127.0.0.1:${gw.port}/v1/codex/models?client_version=1.2.3`, {
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SHARED}` },
  });
  assert.equal(codexRes.status, 200);
  assert.deepEqual((await codexRes.json()).models.map(m => m.slug), [ARGON]);
  const badCodex = await fetch(`http://127.0.0.1:${gw.port}/v1/codex/models?client_version=bad!`, {
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SHARED}` },
  });
  assert.equal(badCodex.status, 400);

  // 2. /v1/responses SSE stream with Gemini native apply_patch + B2 llmb2_ thought signature
  const sseRes = await fetch(`http://127.0.0.1:${gw.port}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: HYDROGEN,
      stream: true,
      tools: [{ type: 'custom', name: 'apply_patch' }],
      input: 'edit',
    }),
  });
  assert.equal(sseRes.status, 200);
  const sseText = await sseRes.text();
  assert.match(sseText, /event: response\.custom_tool_call_input\.done/);
  assert.match(sseText, /event: response\.completed/);
  const completedPayload = JSON.parse(sseText.split('event: response.completed\ndata: ')[1].split('\n\n')[0]);
  assert.equal(completedPayload.response.usage.output_tokens, 13);
  const reasoning = completedPayload.response.output.find(i => i.type === 'reasoning');
  const ctc = completedPayload.response.output.find(i => i.type === 'custom_tool_call');
  assert.ok(reasoning.encrypted_content.startsWith('llmb2_'));
  assert.equal(ctc.call_id, 'call_patch_1');
  assert.equal(ctc.extra_content, undefined);
  assert.equal(ctc.encrypted_content, undefined);
  assert.deepEqual(
    openTurnState(reasoning.encrypted_content, { key: ENV.CLIENT_KEY_SELFUSE, model: HYDROGEN, protocol: 'ai-platform' }),
    { v: 2, pos: 'before', kind: 'function_call', id: 'call_patch_1', uid: 'call_patch_1', name: 'apply_patch', sig: 'sig-opaque-xyz' },
  );
  // Verify replay restores thoughtSignature on Gemini native request
  const replayBody = validateResponses({
    model: HYDROGEN,
    input: [{ role: 'user', content: 'edit' }, reasoning, ctc, { type: 'custom_tool_call_output', call_id: ctc.call_id, output: 'ok' }],
  });
  const replayed = responsesToGemini(replayBody, { canonicalModel: HYDROGEN, protocol: 'ai-platform', clientKey: ENV.CLIENT_KEY_SELFUSE });
  assert.equal(replayed.request.contents[1].parts[0].thoughtSignature, 'sig-opaque-xyz');
  assert.equal(replayed.request.contents[1].parts[0].functionCall.id, 'call_patch_1');

  // 2b. MaaS non-Google model on /v1/responses stays on /chat/completions
  const maasRes = await fetch(`http://127.0.0.1:${gw.port}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: DEEPSEEK, input: 'hi' }),
  });
  assert.equal(maasRes.status, 200);
  assert.equal((await maasRes.json()).output[0].content[0].text, 'maas ok');

  // 2c. MaaS upstream errors are normalized to standard error fields.
  const maasErr = await fetch(`http://127.0.0.1:${gw.port}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: DEEPSEEK, input: 'hi', tools: [{ type: 'function', name: 'f' }],
      tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'f' }] } }),
  });
  assert.equal(maasErr.status, 400);
  assert.deepEqual(await maasErr.json(), { error: {
    message: 'tool_choice type must be function', type: 'invalid_request_error', param: null, code: 'invalid_argument',
  } });

  // 3. /v1/alpha/search overrides model -> search_model (HYDROGEN), tries AI Platform then falls back to AI Studio :generateContent
  const searchRes = await fetch(`http://127.0.0.1:${gw.port}/v1/alpha/search`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: DEEPSEEK, input: 'node 24 release' }),
  });
  assert.equal(searchRes.status, 200);
  const searchJson = await searchRes.json();
  assert.equal(searchJson.results[0].url, 'https://nodejs.org/');
  assert.ok(authMock.calls.some(c => c.url === '/v1/egress/google-ai-platform/models/gemini-4-hydrogen:generateContent'));
  assert.ok(authMock.calls.some(c => c.url === '/v1/egress/google-ai-studio-1/models/gemini-4-hydrogen:generateContent'));

  // 4. Unauthorized model returns 404 and records upstream="none", upstream_requests=0
  const denied = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SHARED}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: NEON, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(denied.status, 404);
  const sharedUsage = usageStore.queryDetailed({ clientIds: ['shared'] });
  assert.equal(sharedUsage.rows[0].upstream, 'none');
  assert.equal(sharedUsage.rows[0].upstream_requests, 0);

  // 5. /healthz checks storage readability
  assert.equal((await fetch(`http://127.0.0.1:${gw.port}/healthz`)).status, 200);
  usageStore.close();
  assert.equal((await fetch(`http://127.0.0.1:${gw.port}/healthz`)).status, 503);
});

test('client disconnect cancels pending UDS request to auth immediately', async t => {
  let abortedOnAuth = false;
  let upstreamStarted;
  const startedPromise = new Promise(resolve => { upstreamStarted = resolve; });

  const authMock = await startUDSAuth(t, (_call, _req, res) => {
    res.on('close', () => {
      if (!res.writableEnded) abortedOnAuth = true;
    });
    upstreamStarted();
    // Hang response until client aborts
  });
  const gw = await startGateway(t, authMock.socketPath);

  const ac = new AbortController();
  const reqPromise = fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SHARED}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: ARGON, messages: [{ role: 'user', content: 'hang' }] }),
    signal: ac.signal,
  }).catch(() => {});

  await startedPromise;
  ac.abort();
  await reqPromise;
  await new Promise(r => setTimeout(r, 40));
  assert.equal(abortedOnAuth, true);
});

test('hasDuplicateTopLevelKey detects repeated top-level keys only', () => {
  assert.equal(hasDuplicateTopLevelKey('{"model":"a","messages":[]}'), false);
  assert.equal(hasDuplicateTopLevelKey('{"model":"a","model":"b"}'), true);
  assert.equal(hasDuplicateTopLevelKey('{"model":"a", "\\u006dodel":"b"}'), true);
  assert.equal(hasDuplicateTopLevelKey('{"a":{"model":1,"model":2},"model":"x"}'), false);
  assert.equal(hasDuplicateTopLevelKey('{"messages":[{"role":"user"},{"role":"user"}],"model":"x"}'), false);
  assert.equal(hasDuplicateTopLevelKey('{"text":"say \\"model\\", \\\\","model":"x"}'), false);
  assert.equal(hasDuplicateTopLevelKey('{"s":"{\\"model\\":1,","model":"x"}'), false);
  assert.equal(hasDuplicateTopLevelKey(' { "stream" : true , "stream" : false } '), true);
});

test('Chat Completions rejects duplicate top-level model keys before reaching auth', async t => {
  const authMock = await startUDSAuth(t, (_call, _req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const gw = await startGateway(t, authMock.socketPath);

  for (const [encoding, raw] of [
    ['identity', `{"model":"${DEEPSEEK}","messages":[],"model":"${ARGON}"}`],
    ['gzip', gzipSync(`{"model":"${HYDROGEN}","model":"${ARGON}","messages":[]}`)],
  ]) {
    const res = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ENV.CLIENT_KEY_SHARED}`,
        'content-type': 'application/json',
        ...(encoding === 'gzip' ? { 'content-encoding': 'gzip' } : {}),
      },
      body: raw,
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'duplicate_json_key');
  }
  assert.equal(authMock.calls.length, 0);
});

test('Gemini Chat Completions carries thought signatures in llmb2c_ tool call ids with no extra_content or gcp_call_', async t => {
  const TOOLS = [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];
  const authMock = await startUDSAuth(t, (call, _req, res) => {
    assert.match(call.url, /^\/v1\/egress\/google-ai-platform\/models\/gemini-4-(hydrogen|argon):generateContent$/);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      candidates: [{
        index: 0,
        finishReason: 'STOP',
        content: {
          parts: [
            { functionCall: { id: 'call_A', name: 'get_weather', args: { city: 'Paris' } }, thoughtSignature: 'SIG-A' },
            { functionCall: { id: 'call_B', name: 'get_weather', args: { city: 'Lyon' } } },
          ],
        },
      }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
    }));
  });
  const gw = await startGateway(t, authMock.socketPath);
  const post = (key, body) => fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const user = { role: 'user', content: 'Weather in Paris and Lyon?' };

  let res = await post(ENV.CLIENT_KEY_SELFUSE, { model: HYDROGEN, messages: [user], tools: TOOLS });
  assert.equal(res.status, 200);
  const body1 = await res.json();
  const returned = body1.choices[0].message.tool_calls;
  assert.match(returned[0].id, /^llmb2c_/);
  assert.equal(returned[1].id, 'call_B');
  assert.equal(returned[0].extra_content, undefined);
  assert.ok(!JSON.stringify(body1).includes('gcp_call_'));
  assert.equal(openChatToolId(returned[0].id, { key: ENV.CLIENT_KEY_SELFUSE, model: HYDROGEN, protocol: 'ai-platform', name: 'get_weather' }).sig, 'SIG-A');

  // Turn 2 restores signature and original short IDs.
  const history = [
    user,
    { role: 'assistant', content: null, tool_calls: returned },
    { role: 'tool', tool_call_id: returned[0].id, content: '18C' },
    { role: 'tool', tool_call_id: 'call_B', content: '20C' },
  ];
  res = await post(ENV.CLIENT_KEY_SELFUSE, { model: HYDROGEN, messages: history, tools: TOOLS });
  assert.equal(res.status, 200);
  await res.arrayBuffer();
  const sentParts = authMock.calls[1].jsonBody.contents[1].parts;
  assert.deepEqual(sentParts.map(p => p.functionCall.id), ['call_A', 'call_B']);
  assert.equal(sentParts[0].thoughtSignature, 'SIG-A');
  assert.equal(sentParts[1].thoughtSignature, undefined);
  assert.deepEqual(authMock.calls[1].jsonBody.contents[2].parts.map(p => p.functionResponse.id), ['call_A', 'call_B']);

  // Different key or model cannot decrypt llmb2c_: degrades to original id + SKIP_THOUGHT_SIGNATURE.
  res = await post(ENV.CLIENT_KEY_SHARED, { model: ARGON, messages: history, tools: TOOLS });
  assert.equal(res.status, 200);
  await res.arrayBuffer();
  const otherParts = authMock.calls[2].jsonBody.contents[1].parts;
  assert.deepEqual(otherParts.map(p => p.functionCall.id), ['call_A', 'call_B']);
  assert.equal(otherParts[0].thoughtSignature, SKIP_THOUGHT_SIGNATURE);
});

test('streamed Gemini Chat drops thought parts, omits non-standard fields, and emits include_usage chunk + [DONE]', async t => {
  const authMock = await startUDSAuth(t, (call, _req, res) => {
    assert.equal(call.url, '/v1/egress/google-ai-platform/models/gemini-4-hydrogen:streamGenerateContent');
    assert.equal(call.jsonBody.generationConfig?.thinkingConfig?.includeThoughts, undefined);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ candidates: [{ index: 0, content: { parts: [{ thought: true, text: 'secret plan' }] } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ candidates: [{ index: 0, content: { parts: [{ text: 'The answer is 391.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 6, thoughtsTokenCount: 4, totalTokenCount: 20 } })}\n\n`);
    res.end();
  });
  const gw = await startGateway(t, authMock.socketPath);
  const res = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: HYDROGEN, stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: '17*23?' }] }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes('reasoning_content'));
  assert.ok(!text.includes('extra_content'));
  assert.ok(!text.includes('secret plan'));
  const frames = text.split('\n\n').filter(Boolean);
  assert.equal(frames.at(-1), 'data: [DONE]');
  const chunks = frames.slice(0, -1).map(f => JSON.parse(f.slice(6)));
  assert.equal(chunks[0].choices[0].delta.content, 'The answer is 391.');
  assert.equal(chunks[1].choices[0].finish_reason, 'stop');
  assert.deepEqual(chunks[2].choices, []);
  assert.equal(chunks[2].usage.completion_tokens, 10);
  assert.equal(chunks[2].usage.completion_tokens_details.reasoning_tokens, 4);
});

test('a model outside the key routes returns model_not_found listing available models on every endpoint before reaching auth', async t => {
  const authMock = await startUDSAuth(t, (_call, _req, res) => { res.writeHead(500); res.end(); });
  const { port } = await startGateway(t, authMock.socketPath);
  const post = (path, body, headers = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SHARED}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const expected = model => ({
    message: `The model ${model} is not available for this key. Available models: ${ARGON}.`,
    type: 'invalid_request_error', param: 'model', code: 'model_not_found',
  });

  for (const [path, body, headers] of [
    ['/v1/responses', { model: HYDROGEN, input: 'hi' }],
    ['/v1/chat/completions', { model: HYDROGEN, messages: [{ role: 'user', content: 'hi' }] }],
    ['/v1/embeddings', { model: 'google/gemini-embedding-2', input: 'hi' }],
    ['/v1/alpha/search', { model: HYDROGEN, commands: { search_query: [{ q: 'hi' }] } }, { originator: 'codex_exec' }],
  ]) {
    const res = await post(path, body, headers);
    assert.equal(res.status, 404, path);
    assert.deepEqual((await res.json()).error, expected(body.model), path);
  }
  assert.equal(authMock.calls.length, 0);
});

test('client disconnect after SSE headers cancels auth and records one interruption', { timeout: 5000 }, async t => {
  const closed = Promise.withResolvers();
  const auth = await startUDSAuth(t, (_call, _req, res) => {
    res.once('close', () => closed.resolve(res.writableEnded));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"candidates":[{"content":{"parts":[{"text":"start"}]}}]}\n\n');
  });
  const usageStore = new UsageStore(':memory:');
  t.after(() => usageStore.close());
  const gw = await startGateway(t, auth.socketPath, { usageStore });
  const result = await fetch(`http://127.0.0.1:${gw.port}/v1/responses`, {
    method: 'POST', headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SHARED}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: ARGON, input: 'test', stream: true }),
  });
  assert.equal(result.status, 200);
  await result.body.cancel();
  assert.equal(await closed.promise, false);
  assert.deepEqual(gw.logs.map(l => l.fault), ['client_disconnected']);
  const { totals } = usageStore.summary('shared');
  assert.deepEqual([totals.requests, totals.interrupted, totals.failures], [1, 1, 1]);
});

test('a truncated raw MaaS stream fails the client read and is never counted as a success', { timeout: 5000 }, async t => {
  const sent = Promise.withResolvers();
  const auth = await startUDSAuth(t, async (_call, _req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[]}\n\n');
    await sent.promise;
    res.destroy();
  });
  const usageStore = new UsageStore(':memory:');
  t.after(() => usageStore.close());
  const gw = await startGateway(t, auth.socketPath, { usageStore });
  const result = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: DEEPSEEK, messages: [{ role: 'user', content: 'test' }], stream: true }),
  });
  sent.resolve();
  await assert.rejects(result.text());
  assert.equal((await gw.recorded).fault, 'upstream_stream_error');
  const { totals } = usageStore.summary('selfuse');
  assert.deepEqual([totals.requests, totals.interrupted, totals.failures], [1, 1, 1]);
});

test('idle timeout before headers stops the upstream and returns a single 504', { timeout: 5000 }, async t => {
  const closed = Promise.withResolvers();
  const auth = await startUDSAuth(t, (_call, _req, res) => {
    res.once('close', () => closed.resolve(res.writableEnded));
  });
  const gw = await startGateway(t, auth.socketPath, { idleTimeoutMs: 100 });
  const result = await fetch(`http://127.0.0.1:${gw.port}/v1/responses`, {
    method: 'POST', headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SHARED}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: ARGON, input: 'test' }),
  });
  assert.equal(result.status, 504);
  assert.equal((await result.json()).error.code, 'upstream_timeout');
  assert.equal(await closed.promise, false);
  assert.deepEqual(gw.logs.map(l => l.fault), ['upstream_timeout']);
});
