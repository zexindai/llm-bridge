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
      project_id: 'proj-multi',
      visibility: 'shared',
      billing: { mode: 'payg', pricing: 'gcp-global-standard' },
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
      compat: ['codex'],
      routes: [
        { models: ['google/gemini-4-argon'], upstream: 'google-ai-platform' },
        { model_prefix: 'chatgpt/', strip_prefix: true, upstream: 'chatgpt-personal' },
      ],
    },
    shared: {
      key_env: 'CLIENT_KEY_SHARED',
      label: 'shared',
      allow_personal: false,
      routes: [
        { models: ['google/gemini-4-argon'], upstream: 'google-ai-platform' },
      ],
    },
  },
};

async function startFixture(t, handler, routes = ROUTES) {
  const dir = mkdtempSync(join(tmpdir(), 'gw-siwc-test-'));
  const socketPath = join(dir, 'app.sock');
  const calls = [];
  const authSrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bytes = Buffer.concat(chunks);
    const body = bytes.length ? JSON.parse(bytes.toString('utf8')) : null;
    const call = { method: req.method, url: req.url, headers: req.headers, body };
    calls.push(call);
    await handler(call, res, calls.length);
  });
  authSrv.listen(socketPath);
  await once(authSrv, 'listening');

  const usageStore = new UsageStore(':memory:');
  const logs = [];
  const cfg = loadConfig({ ...ENV, AUTH_SOCKET: socketPath }, { upstreams: UPSTREAMS, routes, codexModels: { models: [] } });
  const gw = createBridgeServer(cfg, { log: e => logs.push(e), usageStore });
  gw.listen(0, '127.0.0.1');
  await once(gw, 'listening');

  t.after(async () => {
    usageStore.close();
    await new Promise(r => { gw.close(r); gw.closeAllConnections(); });
    await new Promise(r => { authSrv.close(r); authSrv.closeAllConnections(); });
    rmSync(dir, { recursive: true, force: true });
  });

  return { port: gw.address().port, calls, logs, usageStore };
}

test('dynamic /v1/models merges static Google models with OAuth catalog and applies prefix', async t => {
  const f = await startFixture(t, (call, res) => {
    if (call.url === '/v1/upstreams/chatgpt-personal/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        models: [
          { slug: 'gpt-5.2-codex', display_name: 'GPT-5.2 Codex' },
          { slug: 'gpt-5', display_name: 'GPT-5' },
        ],
      }));
      return;
    }
    res.writeHead(404).end('{}');
  });

  const selfuseModels = await fetch(`http://127.0.0.1:${f.port}/v1/models`, {
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}` },
  });
  assert.equal(selfuseModels.status, 200);
  const selfuseIds = (await selfuseModels.json()).data.map(m => m.id);
  assert.deepEqual(selfuseIds, ['google/gemini-4-argon', 'chatgpt/gpt-5.2-codex', 'chatgpt/gpt-5']);

  const sharedModels = await fetch(`http://127.0.0.1:${f.port}/v1/models`, {
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SHARED}` },
  });
  assert.deepEqual((await sharedModels.json()).data.map(m => m.id), ['google/gemini-4-argon']);
});

test('a ChatGPT prefix allowlist limits listed and routable models to the catalog entries it names', async t => {
  const routes = structuredClone(ROUTES);
  routes.clients.selfuse.routes[1].models = ['chatgpt/gpt-5.2-codex', 'chatgpt/gpt-9-missing'];
  const f = await startFixture(t, (call, res) => {
    if (call.url === '/v1/upstreams/chatgpt-personal/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [{ slug: 'gpt-5.2-codex' }, { slug: 'gpt-5' }] }));
      return;
    }
    assert.equal(call.url, '/v1/egress/chatgpt-personal/v1/responses');
    assert.equal(call.body.model, 'gpt-5.2-codex');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'r', object: 'response', status: 'completed', output: [] }));
  }, routes);
  const headers = { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' };

  // Listed: catalog entries that are also allowlisted; an allowlisted model missing from the catalog is not listed.
  const listed = await fetch(`http://127.0.0.1:${f.port}/v1/models`, { headers });
  assert.deepEqual((await listed.json()).data.map(m => m.id), ['google/gemini-4-argon', 'chatgpt/gpt-5.2-codex']);

  const ok = await fetch(`http://127.0.0.1:${f.port}/v1/responses`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'chatgpt/gpt-5.2-codex', input: 'hi' }),
  });
  assert.equal(ok.status, 200);

  const denied = await fetch(`http://127.0.0.1:${f.port}/v1/responses`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'chatgpt/gpt-5', input: 'hi' }),
  });
  assert.equal(denied.status, 404);
  assert.equal((await denied.json()).error.message, 'The model chatgpt/gpt-5 is not available for this key. '
    + 'Available models: google/gemini-4-argon, chatgpt/gpt-5.2-codex, chatgpt/gpt-9-missing.');
  assert.equal(f.calls.filter(c => c.url.includes('/egress/')).length, 1);
});

test('latest_per_family builds the allowlist from the catalog: listing, routing, caching and fail-open', async t => {
  const routes = structuredClone(ROUTES);
  routes.clients.selfuse.routes[1].latest_per_family = true;
  let catalogUp = true;
  const f = await startFixture(t, (call, res) => {
    if (call.url === '/v1/upstreams/chatgpt-personal/models') {
      if (!catalogUp) { res.writeHead(503, { 'content-type': 'application/json' }); res.end('{}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [{ slug: 'gpt-6.3-astra' }, { slug: 'gpt-6.2-astra' }, { slug: 'gpt-6-luna' }, { slug: 'gpt-5.6-luna' }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'r', object: 'response', status: 'completed', output: [] }));
  }, routes);
  const headers = { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' };
  const ask = model => fetch(`http://127.0.0.1:${f.port}/v1/responses`, { method: 'POST', headers, body: JSON.stringify({ model, input: 'hi' }) });
  const catalogCalls = () => f.calls.filter(c => c.url.endsWith('/models')).length;

  const listed = await fetch(`http://127.0.0.1:${f.port}/v1/models`, { headers });
  assert.deepEqual((await listed.json()).data.map(m => m.id), ['google/gemini-4-argon', 'chatgpt/gpt-6.3-astra', 'chatgpt/gpt-6-luna']);

  assert.equal((await ask('chatgpt/gpt-6.3-astra')).status, 200);
  const old = await ask('chatgpt/gpt-6.2-astra');
  assert.equal(old.status, 404);
  assert.equal((await old.json()).error.message, 'The model chatgpt/gpt-6.2-astra is not available for this key. '
    + 'Available models: google/gemini-4-argon, chatgpt/gpt-6.3-astra, chatgpt/gpt-6-luna.');
  const chatOld = await fetch(`http://127.0.0.1:${f.port}/v1/chat/completions`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'chatgpt/gpt-5.6-luna', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(chatOld.status, 404);
  assert.equal(catalogCalls(), 1, 'catalog is cached across listing and requests');
  assert.equal(f.calls.filter(c => c.url.includes('/egress/')).length, 1);

  // A fresh gateway whose catalog is unavailable lets the request through to auth.
  catalogUp = false;
  const g = await startFixture(t, (call, res) => {
    if (call.url.endsWith('/models')) { res.writeHead(503, { 'content-type': 'application/json' }); res.end('{}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'r', object: 'response', status: 'completed', output: [] }));
  }, routes);
  const passed = await fetch(`http://127.0.0.1:${g.port}/v1/responses`, { method: 'POST', headers, body: JSON.stringify({ model: 'chatgpt/gpt-6.2-astra', input: 'hi' }) });
  assert.equal(passed.status, 200);
});

test('SIWC /v1/responses strips prefix, forbids chunked TE, streams SSE & JSON, forwards X-Upstream-Request-Id, and records usage', async t => {
  let mode = 'stream_ok';
  const f = await startFixture(t, (call, res) => {
    if (call.url === '/v1/egress/google-ai-platform/models/gemini-4-argon:generateContent') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [{ text: 'from google' }] } }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
      }));
      return;
    }
    assert.equal(call.url, '/v1/egress/chatgpt-personal/v1/responses');
    // Go auth openai_siwc strictly rejects Transfer-Encoding: chunked.
    assert.equal(call.headers['transfer-encoding'], undefined);
    assert.ok(Number(call.headers['content-length']) > 0);
    assert.equal(call.headers.authorization, undefined);
    assert.equal(call.body.model, 'gpt-5.2-codex');
    // Go auth openai_siwc only accepts input as an array of items.
    assert.ok(Array.isArray(call.body.input));

    if (mode === 'stream_ok') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'x-upstream-request-id': 'req_openai_stream_1',
      });
      res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"r1","status":"in_progress"}}\n\n');
      res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello"}\n\n');
      res.end('event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","usage":{"input_tokens":100,"input_tokens_details":{"cached_tokens":20},"output_tokens":40,"output_tokens_details":{"reasoning_tokens":10},"total_tokens":140}}}\n\n');
      return;
    }
    if (mode === 'nonstream_ok') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-upstream-request-id': 'req_openai_json_2',
      });
      res.end(JSON.stringify({
        id: 'r2',
        object: 'response',
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }],
        usage: { input_tokens: 30, input_tokens_details: { cached_tokens: 0 }, output_tokens: 12, total_tokens: 42 },
      }));
      return;
    }
    if (mode === 'busy_err') {
      res.writeHead(409, { 'content-type': 'application/json', 'retry-after': '2', 'x-upstream-request-id': 'req_openai_err_3' });
      res.end('{"error":{"request_id":"r3","code":"busy","action":"retry_later","upstream_request_id":"req_openai_err_3"}}');
      return;
    }
    if (mode === 'midstream_err') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"r4","status":"in_progress"}}\n\n');
      res.end('event: error\ndata: {"type":"error","error":{"code":"response_failed","action":"check_result"}}\n\n');
    }
  });

  // 1. Streaming SIWC passthrough
  const r1 = await fetch(`http://127.0.0.1:${f.port}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'chatgpt/gpt-5.2-codex', input: 'hi', stream: true }),
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('x-upstream-request-id'), 'req_openai_stream_1');
  const sseBody = await r1.text();
  assert.match(sseBody, /response\.completed/);
  assert.deepEqual(f.calls.at(-1).body.input, [{ type: 'message', role: 'user', content: 'hi' }]);

  // 2. Non-streaming SIWC passthrough
  mode = 'nonstream_ok';
  const r2 = await fetch(`http://127.0.0.1:${f.port}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'chatgpt/gpt-5.2-codex', input: 'hi', stream: false }),
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('x-upstream-request-id'), 'req_openai_json_2');
  assert.equal((await r2.json()).status, 'completed');

  // Array input passes through unchanged.
  const items = [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }];
  const r2b = await fetch(`http://127.0.0.1:${f.port}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'chatgpt/gpt-5.2-codex', input: items, stream: false }),
  });
  assert.equal(r2b.status, 200);
  assert.deepEqual(f.calls.at(-1).body.input, items);

  // 3. Same single key routes Google chat model cleanly to google-ai-platform
  const rGoogle = await fetch(`http://127.0.0.1:${f.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'google/gemini-4-argon', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(rGoogle.status, 200);

  // 4. Chat Completions translates to SIWC Responses; /v1/alpha/search still rejects SIWC.
  mode = 'nonstream_ok';
  const chatViaSiwc = await fetch(`http://127.0.0.1:${f.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'chatgpt/gpt-5.2-codex', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(chatViaSiwc.status, 200);
  assert.equal(chatViaSiwc.headers.get('x-upstream-request-id'), 'req_openai_json_2');
  assert.equal((await chatViaSiwc.json()).choices[0].message.content, 'hi');

  const badSearch = await fetch(`http://127.0.0.1:${f.port}/v1/alpha/search`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'chatgpt/gpt-5.2-codex', input: 'test' }),
  });
  assert.equal(badSearch.status, 400);

  // 5. Upstream 409 busy forwarding & retry-after
  mode = 'busy_err';
  const rBusy = await fetch(`http://127.0.0.1:${f.port}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'chatgpt/gpt-5.2-codex', input: 'hi' }),
  });
  assert.equal(rBusy.status, 409);
  assert.equal(rBusy.headers.get('retry-after'), '2');
  const busyJson = await rBusy.json();
  assert.equal(busyJson.error.code, 'busy');
  assert.equal(busyJson.error.action, 'retry_later');
  assert.ok(typeof busyJson.error.message === 'string' && busyJson.error.message.length > 0);

  // 6. Mid-stream SSE error marks failure in usage_buckets
  mode = 'midstream_err';
  const rMidErr = await fetch(`http://127.0.0.1:${f.port}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENV.CLIENT_KEY_SELFUSE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'chatgpt/gpt-5.2-codex', input: 'hi', stream: true }),
  });
  assert.equal(rMidErr.status, 200);
  await rMidErr.text();

  // Verify Usage v2 recorded canonical prefixed model + chatgpt-personal upstream on both routes.
  const rows = f.usageStore.queryDetailed({ clientIds: ['selfuse'] }).rows;
  const siwcRow = rows.find(r => r.upstream === 'chatgpt-personal' && r.route === '/v1/responses');
  assert.equal(siwcRow.model, 'chatgpt/gpt-5.2-codex');
  assert.equal(siwcRow.requests, 5);
  assert.equal(siwcRow.successes, 3);
  assert.equal(siwcRow.failures, 2);
  assert.equal(siwcRow.input_tokens, 160);
  assert.equal(siwcRow.cached_input_tokens, 20);
  assert.equal(siwcRow.output_tokens, 64);
  assert.equal(siwcRow.reasoning_output_tokens, 10);
  const siwcChatRow = rows.find(r => r.upstream === 'chatgpt-personal' && r.route === '/v1/chat/completions');
  assert.equal(siwcChatRow.requests, 1);
  assert.equal(siwcChatRow.successes, 1);
  assert.equal(siwcChatRow.input_tokens, 30);
  assert.equal(siwcChatRow.output_tokens, 12);
});
