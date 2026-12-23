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

const HYDROGEN = 'google/gemini-4-hydrogen';
const GLM = 'zai-org/glm-5.2-maas';
const DEEPSEEK = 'deepseek-ai/deepseek-v4.1-flash-1017-maas';
const CODEX_KEY = 'client-key-codex-compat-1234567890ab';
const PLAIN_KEY = 'client-key-plain-compat-1234567890ab';
const OFF_KEY = 'client-key-off-compat-12345678901234';

const UPSTREAMS = {
  version: 1,
  upstreams: {
    'google-ai-platform': {
      vendor: 'google', protocol: 'ai-platform', auth: { type: 'api_key', secret_env: 'KEY_P' },
      project_id: 'proj-p', visibility: 'shared', billing: { mode: 'payg', pricing: 'gcp-global-standard' },
    },
  },
};
const routes = [{ models: [HYDROGEN, GLM, DEEPSEEK], upstream: 'google-ai-platform' }];
const ROUTES = {
  version: 1,
  clients: {
    codex: { key_env: 'CODEX_KEY', label: 'codex', allow_personal: false, search_model: HYDROGEN, compat: ['codex'], routes },
    plain: { key_env: 'PLAIN_KEY', label: 'plain', allow_personal: false, search_model: HYDROGEN, routes },
    off: { key_env: 'OFF_KEY', label: 'off', allow_personal: false, compat: [], routes },
  },
};
const CATALOG = { models: [{ slug: HYDROGEN }, { slug: GLM }] };
const ENV = { CODEX_KEY, PLAIN_KEY, OFF_KEY };

const PATCH = '*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch';
const patchTool = { type: 'custom', name: 'apply_patch', description: 'Apply a patch.', format: { type: 'grammar', syntax: 'lark', definition: 'start: "x"' } };

async function startFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gw-compat-codex-'));
  const socketPath = join(dir, 'app.sock');
  const calls = [];
  const auth = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const jsonBody = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    calls.push({ url: req.url, jsonBody });
    if (req.url.endsWith(':generateContent')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }] }));
      return;
    }
    if (req.url === '/v1/egress/google-ai-platform/chat/completions') {
      // A function-only MaaS upstream answering with the emulated apply_patch function.
      const args = JSON.stringify({ input: PATCH });
      if (jsonBody.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const delta of [
          { role: 'assistant', tool_calls: [{ index: 0, id: 'call_g1', type: 'function', function: { name: 'apply_patch', arguments: '' } }] },
          { tool_calls: [{ index: 0, function: { arguments: args.slice(0, 15) } }] },
          { tool_calls: [{ index: 0, function: { arguments: args.slice(15) } }] },
        ]) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
          tool_calls: [{ id: 'call_g1', type: 'function', function: { name: 'apply_patch', arguments: args } }] } }] }));
      }
      return;
    }
    res.writeHead(500).end('{}');
  });
  auth.listen(socketPath);
  await once(auth, 'listening');
  const usageStore = new UsageStore(':memory:');
  const cfg = loadConfig({ ...ENV, AUTH_SOCKET: socketPath }, { upstreams: UPSTREAMS, routes: ROUTES, codexModels: CATALOG });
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
  const request = (key, path, body, method = 'POST', headers = {}) => fetch(`http://127.0.0.1:${gw.address().port}${path}`, {
    method, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { calls, request, logs };
}

test('compat config accepts known distinct layers only', () => {
  const load = compat => loadConfig({ ...ENV, AUTH_SOCKET: '/tmp/x.sock' }, {
    upstreams: UPSTREAMS, codexModels: CATALOG,
    routes: { version: 1, clients: { plain: { ...ROUTES.clients.plain, compat } } },
  });
  assert.deepEqual(load(['codex']).clientsById.get('plain').compat, ['codex']);
  assert.deepEqual(load([]).clientsById.get('plain').compat, []);
  assert.equal(load(undefined).clientsById.get('plain').compat, null);
  assert.throws(() => load(['openwebui']), /compat must be a list of distinct layers: codex/);
  assert.throws(() => load(['codex', 'codex']), /compat must be a list/);
  assert.throws(() => load('codex'), /compat must be a list/);
});

test('Codex endpoints and client_metadata handling exist only for clients with the codex layer', async t => {
  const f = await startFixture(t);
  for (const [path, method] of [['/v1/codex/models?client_version=0.180.0', 'GET'], ['/v1/alpha/search', 'POST']]) {
    const r = await f.request(PLAIN_KEY, path, method === 'POST' ? { model: HYDROGEN, commands: { search_query: [{ q: 'x' }] } } : null, method);
    assert.equal(r.status, 404, path);
  }
  const catalog = await f.request(CODEX_KEY, '/v1/codex/models?client_version=0.180.0', null, 'GET');
  assert.equal(catalog.status, 200);
  assert.deepEqual((await catalog.json()).models.map(m => m.slug), [HYDROGEN, GLM]);

  const body = { model: HYDROGEN, input: 'hi', client_metadata: { thread_id: 't1', turn_id: 'u1' } };
  const plain = await f.request(PLAIN_KEY, '/v1/responses', body);
  assert.equal(plain.status, 400);
  assert.equal((await plain.json()).error.param, 'client_metadata');
  assert.equal(f.calls.length, 0);
  const codex = await f.request(CODEX_KEY, '/v1/responses', body);
  assert.equal(codex.status, 200);
  assert.equal((await codex.json()).output.find(i => i.type === 'message').content[0].text, 'ok');
  assert.ok(!JSON.stringify(f.calls.at(-1).jsonBody).includes('client_metadata'));
});

test('codex layer emulates custom tools with functions on GLM only, and restores custom_tool_call output', async t => {
  const f = await startFixture(t);
  const history = [
    { role: 'user', content: 'patch it' },
    { type: 'custom_tool_call', call_id: 'call_old', name: 'apply_patch', input: 'old patch' },
    { type: 'custom_tool_call_output', call_id: 'call_old', output: 'done' },
  ];
  const body = { model: GLM, input: history, tools: [patchTool], tool_choice: { type: 'custom', name: 'apply_patch' } };

  // Non-streamed: upstream sees a function tool; client sees custom_tool_call.
  let r = await f.request(CODEX_KEY, '/v1/responses', body);
  assert.equal(r.status, 200);
  const sent = f.calls.at(-1).jsonBody;
  assert.equal(sent.tools[0].type, 'function');
  assert.equal(sent.tools[0].function.name, 'apply_patch');
  assert.deepEqual(sent.tools[0].function.parameters.required, ['input']);
  assert.match(sent.tools[0].function.description, /lark grammar:\nstart: "x"/);
  assert.deepEqual(sent.tool_choice, { type: 'function', function: { name: 'apply_patch' } });
  assert.deepEqual(sent.messages[1].tool_calls, [{ id: 'call_old', type: 'function', function: { name: 'apply_patch', arguments: '{"input":"old patch"}' } }]);
  assert.deepEqual(sent.messages[2], { role: 'tool', tool_call_id: 'call_old', content: 'done' });
  const json = await r.json();
  const { id: _id, ...item } = json.output[0];
  assert.deepEqual(item, { type: 'custom_tool_call', status: 'completed', call_id: 'call_g1', name: 'apply_patch', input: PATCH });
  assert.deepEqual(json.tools, [patchTool]);
  assert.deepEqual(json.tool_choice, { type: 'custom', name: 'apply_patch' });

  // Streamed: no function events leak; input arrives as custom_tool_call_input events.
  r = await f.request(CODEX_KEY, '/v1/responses', { ...body, stream: true });
  const events = (await r.text()).split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
  assert.ok(!events.some(e => e.type.startsWith('response.function_call_arguments')));
  assert.deepEqual(events.filter(e => e.type === 'response.custom_tool_call_input.delta').map(e => e.delta), [PATCH]);
  assert.equal(events.find(e => e.type === 'response.custom_tool_call_input.done').input, PATCH);
  assert.deepEqual(events.filter(e => e.type === 'response.output_item.added').map(e => e.item.type), ['custom_tool_call']);
  assert.equal(events.find(e => e.type === 'response.output_item.done').item.input, PATCH);
  const completed = events.find(e => e.type === 'response.completed').response;
  assert.equal(completed.output[0].type, 'custom_tool_call');
  assert.deepEqual(completed.tools, [patchTool]);
  assert.deepEqual(events.map(e => e.sequence_number), events.map((_, i) => i));

  // DeepSeek accepts standard custom tools; a client without the layer gets the standard mapping.
  for (const [key, model] of [[CODEX_KEY, DEEPSEEK], [PLAIN_KEY, GLM]]) {
    await f.request(key, '/v1/responses', { ...body, model });
    const upstream = f.calls.at(-1).jsonBody;
    assert.equal(upstream.tools[0].type, 'custom', `${key === CODEX_KEY ? 'codex' : 'plain'} ${model}`);
    assert.equal(upstream.messages[1].tool_calls[0].type, 'custom');
  }
});

test('without explicit compat config, Codex requests are detected by originator or user-agent', async t => {
  const f = await startFixture(t);
  const body = { model: HYDROGEN, input: 'hi', client_metadata: { thread_id: 't1' } };
  const catalog = '/v1/codex/models?client_version=0.180.0';
  const tui = { 'user-agent': 'codex-tui/0.180.0 (Ubuntu 24.4.0; x86_64) tmux-256color' };
  for (const headers of [{ originator: 'codex_exec' }, { originator: 'codex_cli_rs' }, { originator: 'codex-tui' }, tui]) {
    const label = JSON.stringify(headers);
    assert.equal((await f.request(PLAIN_KEY, catalog, null, 'GET', headers)).status, 200, label);
    const r = await f.request(PLAIN_KEY, '/v1/responses', body, 'POST', headers);
    assert.equal(r.status, 200, label);
    assert.ok(!JSON.stringify(f.calls.at(-1).jsonBody).includes('client_metadata'), label);
  }
  assert.deepEqual(f.logs.filter(e => e.route === '/v1/responses').map(e => e.compat), [['codex'], ['codex'], ['codex'], ['codex']]);

  // Other clients stay strict: no Codex endpoints, client_metadata is rejected, nothing is logged.
  for (const headers of [{}, { originator: 'opencode' }, { originator: 'my-codex' }, { 'user-agent': 'codexy/1.0' }]) {
    const label = JSON.stringify(headers);
    assert.equal((await f.request(PLAIN_KEY, catalog, null, 'GET', headers)).status, 404, label);
    assert.equal((await f.request(PLAIN_KEY, '/v1/responses', body, 'POST', headers)).status, 400, label);
  }
  assert.equal(f.logs.filter(e => e.route === '/v1/responses' && e.status === 400).filter(e => e.compat).length, 0);

  // An explicit empty list turns detection off for that client.
  assert.equal((await f.request(OFF_KEY, catalog, null, 'GET', { originator: 'codex_exec' })).status, 404);
  assert.equal((await f.request(OFF_KEY, '/v1/responses', body, 'POST', { originator: 'codex_exec' })).status, 400);
});
