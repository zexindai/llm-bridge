import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, parseStrictJSON } from '../src/config.mjs';
import { createPolicy } from '../src/policy.mjs';
import { runPolicyCLI } from '../src/policy-cli.mjs';

const TEST_UPSTREAMS = {
  version: 1,
  upstreams: {
    'google-ai-platform': {
      vendor: 'google',
      protocol: 'ai-platform',
      auth: { type: 'api_key', secret_env: 'UPSTREAM_GOOGLE_AI_PLATFORM_KEY' },
      project_id: 'test-project-123',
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
      max_concurrency: 4,
    },
  },
};

const TEST_ROUTES = {
  version: 1,
  clients: {
    selfuse: {
      key_env: 'CLIENT_KEY_SELFUSE',
      label: 'selfuse',
      allow_personal: true,
      search_model: 'google/gemini-4-hydrogen',
      routes: [
        {
          models: ['google/gemini-4-argon', 'google/gemini-4-hydrogen', 'deepseek-ai/deepseek-v4.1-flash-1017-maas'],
          upstream: 'google-ai-platform',
          fallback: 'google-ai-studio-1',
        },
        {
          models: ['google/gemini-embedding-001', 'google/gemini-embedding-2'],
          upstream: 'google-ai-studio-1',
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
      routes: [
        {
          models: ['google/gemini-4-argon'],
          upstream: 'google-ai-platform',
        },
      ],
    },
  },
};

const TEST_CODEX = {
  models: [
    { slug: 'google/gemini-4-argon', display_name: 'Gemini 4 Argon' },
    { slug: 'google/gemini-4-hydrogen', display_name: 'Gemini 4 Hydrogen' },
  ],
};

const validEnv = {
  CLIENT_KEY_SELFUSE: 'client-selfuse-secret-1234567890abcdef',
  CLIENT_KEY_SHARED: 'client-shared-secret-1234567890abcdef',
};

test('parseStrictJSON rejects duplicate keys including unicode escapes', () => {
  assert.deepEqual(parseStrictJSON('{"a":{"b":1},"c":[true]}'), { a: { b: 1 }, c: [true] });
  assert.throws(() => parseStrictJSON('{"a":1,"a":2}'), /duplicate JSON key "a"/);
  assert.throws(() => parseStrictJSON('{"a":1,"\\u0061":2}'), /duplicate JSON key "a"/);
  assert.throws(() => parseStrictJSON('{"x":{"k":1,"k":2}}'), /duplicate JSON key "k"/);
});

test('gateway loads cleanly with ZERO upstream secrets in env and rejects invalid client secrets', () => {
  // Note validEnv deliberately has NO UPSTREAM_* secrets.
  const cfg = loadConfig(validEnv, { upstreams: TEST_UPSTREAMS, routes: TEST_ROUTES, codexModels: TEST_CODEX });
  assert.equal(cfg.listenHost, '0.0.0.0');
  assert.equal(cfg.port, 4000);
  assert.deepEqual(cfg.bridgeApiKeys, [validEnv.CLIENT_KEY_SELFUSE, validEnv.CLIENT_KEY_SHARED]);
  assert.equal(cfg.clientsById.get('selfuse').searchModel, 'google/gemini-4-hydrogen');

  // BIND_IP from Compose should NOT override internal LISTEN_HOST
  const withBindIp = loadConfig({ ...validEnv, BIND_IP: '127.0.0.1' }, { upstreams: TEST_UPSTREAMS, routes: TEST_ROUTES, codexModels: TEST_CODEX });
  assert.equal(withBindIp.listenHost, '0.0.0.0');

  for (const badKey of ['', 'short-key', 'replace-me-with-24-chars-long', 'has space in secret 123456', 'bad\r\nheader123456789012']) {
    assert.throws(
      () => loadConfig({ ...validEnv, CLIENT_KEY_SHARED: badKey }, { upstreams: TEST_UPSTREAMS, routes: TEST_ROUTES, codexModels: TEST_CODEX }),
      /CLIENT_KEY_SHARED/
    );
  }
  assert.throws(
    () => loadConfig({ ...validEnv, CLIENT_KEY_SHARED: validEnv.CLIENT_KEY_SELFUSE }, { upstreams: TEST_UPSTREAMS, routes: TEST_ROUTES, codexModels: TEST_CODEX }),
    /duplicates another client's key/
  );
});

test('personal subscription hard guard rejects direct or fallback personal upstreams when allow_personal !== true', () => {
  const directPersonal = structuredClone(TEST_ROUTES);
  directPersonal.clients.shared.routes.push({ model_prefix: 'chatgpt/', strip_prefix: true, upstream: 'chatgpt-personal' });
  assert.throws(
    () => loadConfig(validEnv, { upstreams: TEST_UPSTREAMS, routes: directPersonal, codexModels: TEST_CODEX }),
    /cannot access personal upstream "chatgpt-personal" without allow_personal: true/
  );

  // Even a Google personal upstream could not be used as fallback without allow_personal
  const upstreamsPersonalStudio = structuredClone(TEST_UPSTREAMS);
  upstreamsPersonalStudio.upstreams['google-ai-studio-1'].visibility = 'personal';
  const fallbackPersonal = structuredClone(TEST_ROUTES);
  fallbackPersonal.clients.shared.routes = [{ models: ['google/gemini-4-argon'], upstream: 'google-ai-platform', fallback: 'google-ai-studio-1' }];
  assert.throws(
    () => loadConfig(validEnv, { upstreams: upstreamsPersonalStudio, routes: fallbackPersonal, codexModels: TEST_CODEX }),
    /cannot fallback to personal upstream "google-ai-studio-1"/
  );
});

test('routes and upstreams schema validations enforce compatibility and unambiguity', () => {
  // Fallback to siwc-responses is forbidden; Google bidirectional fallback is allowed.
  const badFallback = structuredClone(TEST_ROUTES);
  badFallback.clients.selfuse.routes[0].fallback = 'chatgpt-personal';
  assert.throws(() => loadConfig(validEnv, { upstreams: TEST_UPSTREAMS, routes: badFallback, codexModels: TEST_CODEX }), /can only fallback to a Google upstream/);

  const studioToPlatform = structuredClone(TEST_ROUTES);
  studioToPlatform.clients.selfuse.routes[1].fallback = 'google-ai-platform';
  assert.doesNotThrow(() => loadConfig(validEnv, { upstreams: TEST_UPSTREAMS, routes: studioToPlatform, codexModels: TEST_CODEX }));

  const selfFallback = structuredClone(TEST_ROUTES);
  selfFallback.clients.selfuse.routes[1].fallback = 'google-ai-studio-1';
  assert.throws(() => loadConfig(validEnv, { upstreams: TEST_UPSTREAMS, routes: selfFallback, codexModels: TEST_CODEX }), /cannot be the same as upstream/);

  // Duplicate model across routes in same client
  const dupModel = structuredClone(TEST_ROUTES);
  dupModel.clients.selfuse.routes[1].models.push('google/gemini-4-argon');
  assert.throws(() => loadConfig(validEnv, { upstreams: TEST_UPSTREAMS, routes: dupModel, codexModels: TEST_CODEX }), /duplicate model/);

  // Duplicate prefix across routes in same client
  const dupPrefix = structuredClone(TEST_ROUTES);
  dupPrefix.clients.selfuse.routes.push({ model_prefix: 'chatgpt/', upstream: 'chatgpt-personal' });
  assert.throws(() => loadConfig(validEnv, { upstreams: TEST_UPSTREAMS, routes: dupPrefix, codexModels: TEST_CODEX }), /duplicate model_prefix/);

  // billing.pricing only allowed with payg
  const badBilling = structuredClone(TEST_UPSTREAMS);
  badBilling.upstreams['chatgpt-personal'].billing = { mode: 'subscription', pricing: 'openai' };
  assert.throws(() => loadConfig(validEnv, { upstreams: badBilling, routes: TEST_ROUTES, codexModels: TEST_CODEX }), /only valid with billing.mode payg/);

  // Reserved upstream slot name
  const reservedUp = structuredClone(TEST_UPSTREAMS);
  reservedUp.upstreams.none = structuredClone(TEST_UPSTREAMS.upstreams['google-ai-studio-1']);
  assert.throws(() => loadConfig(validEnv, { upstreams: reservedUp, routes: TEST_ROUTES, codexModels: TEST_CODEX }), /invalid upstream slot name/);

  // search_model must be allowed by client's routes
  const badSearch = structuredClone(TEST_ROUTES);
  badSearch.clients.shared.search_model = 'google/gemini-4-hydrogen';
  assert.throws(() => loadConfig(validEnv, { upstreams: TEST_UPSTREAMS, routes: badSearch, codexModels: TEST_CODEX }), /not allowed by client routes/);
});

test('policy resolves exact matches over prefixes, strips prefixes, and rejects unsafe targets', () => {
  const mixedRoutes = structuredClone(TEST_ROUTES);
  mixedRoutes.clients.selfuse.routes = [
    { models: ['chatgpt/pinned-static'], upstream: 'google-ai-studio-1' },
    { model_prefix: 'chatgpt/', strip_prefix: true, upstream: 'chatgpt-personal' },
    { model_prefix: 'openai/', strip_prefix: false, upstream: 'chatgpt-personal' },
  ];
  const up = structuredClone(TEST_UPSTREAMS);
  delete up.upstreams['google-ai-platform'];
  const routesOnly = { version: 1, clients: { selfuse: { key_env: 'CLIENT_KEY_SELFUSE', allow_personal: true, routes: mixedRoutes.clients.selfuse.routes } } };
  const cfg = loadConfig(validEnv, { upstreams: up, routes: routesOnly, codexModels: TEST_CODEX });
  const policy = createPolicy(cfg);

  const exact = policy.resolve('selfuse', 'chatgpt/pinned-static');
  assert.equal(exact.upstreamSlot, 'google-ai-studio-1');
  assert.equal(exact.upstreamModel, 'chatgpt/pinned-static');

  const stripped = policy.resolve('selfuse', 'chatgpt/gpt-5.2-codex');
  assert.equal(stripped.upstreamSlot, 'chatgpt-personal');
  assert.equal(stripped.upstreamModel, 'gpt-5.2-codex');
  assert.equal(stripped.canonicalModel, 'chatgpt/gpt-5.2-codex');

  const kept = policy.resolve('selfuse', 'openai/gpt-5');
  assert.equal(kept.modelPrefix, 'openai/');
  assert.equal(kept.stripPrefix, false);
  assert.equal(kept.upstreamModel, 'openai/gpt-5');

  for (const unsafe of ['', 'chatgpt/', 'chatgpt/../admin', 'chatgpt/gpt?x=1', 'chatgpt/gpt%2f', 'chatgpt/gpt 5']) {
    assert.equal(policy.resolve('selfuse', unsafe), null);
  }
});

test('policy-cli.mjs and loadConfig handle unified config.json cleanly and reject malformed root schemas', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'policy-cli-'));
  try {
    const configFile = join(dir, 'config.json');
    const unifiedDoc = {
      version: 1,
      upstreams: TEST_UPSTREAMS.upstreams,
      clients: TEST_ROUTES.clients,
    };
    writeFileSync(configFile, JSON.stringify(unifiedDoc));

    assert.throws(
      () => loadConfig(validEnv, { config: { ...unifiedDoc, extra: true }, codexModels: TEST_CODEX }),
      /unknown field "extra"/
    );
    assert.throws(
      () => loadConfig(validEnv, { config: { version: 1, clients: TEST_ROUTES.clients }, codexModels: TEST_CODEX }),
      /define at least one upstream/
    );
    assert.throws(
      () => loadConfig(validEnv, { config: { version: 1, upstreams: TEST_UPSTREAMS.upstreams }, codexModels: TEST_CODEX }),
      /define at least one client/
    );

    const out = [];
    const err = [];
    const code = runPolicyCLI(['--json'], {
      env: { CONFIG_FILE: configFile },
      stdout: line => out.push(line),
      stderr: line => err.push(line),
    });
    assert.equal(code, 0, err.join('\n'));
    const doc = JSON.parse(out.join('\n'));
    assert.equal(doc.upstreams.length, 3);
    assert.equal(doc.routes.length, 4);
    assert.deepEqual(doc.warnings.map(w => w.warning), ['maas_fallback_ignored']);
    assert.equal(doc.routes[0].effective_fallbacks['deepseek-ai/deepseek-v4.1-flash-1017-maas'], null);
    assert.equal(doc.routes[0].effective_fallbacks['google/gemini-4-argon'], 'google-ai-studio-1');

    const tableOut = [];
    const code2 = runPolicyCLI(['--client', 'shared'], {
      env: { CONFIG_FILE: configFile },
      stdout: line => tableOut.push(line),
      stderr: line => err.push(line),
    });
    assert.equal(code2, 0);
    assert.deepEqual(err, []);
    assert.match(tableOut.join('\n'), /google-ai-platform/);
    assert.doesNotMatch(tableOut.join('\n'), /chatgpt-personal/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('denied models return model_not_found listing the models the key can request', () => {
  const cfg = loadConfig(validEnv, { upstreams: TEST_UPSTREAMS, routes: TEST_ROUTES, codexModels: TEST_CODEX });
  assert.throws(
    () => loadConfig(validEnv, { config: { ...TEST_UPSTREAMS, clients: TEST_ROUTES.clients, retired_models: {} }, codexModels: TEST_CODEX }),
    /retired_models/
  );
  const policy = createPolicy(cfg);

  const selfuse = policy.deniedModelError('selfuse', 'google/gemini-4-carbon');
  assert.deepEqual([selfuse.status, selfuse.code, selfuse.param], [404, 'model_not_found', 'model']);
  assert.equal(selfuse.message, 'The model google/gemini-4-carbon is not available for this key. Available models: '
    + 'google/gemini-4-argon, google/gemini-4-hydrogen, deepseek-ai/deepseek-v4.1-flash-1017-maas, '
    + 'google/gemini-embedding-001, google/gemini-embedding-2, chatgpt/*.');

  assert.equal(policy.deniedModelError('shared', 'google/gemini-4-hydrogen').message,
    'The model google/gemini-4-hydrogen is not available for this key. Available models: google/gemini-4-argon.');
  assert.equal(policy.deniedModelError('shared', 'x'.repeat(500)).message,
    'The requested model is not available for this key. Available models: google/gemini-4-argon.');
});

test('model_prefix routes accept an optional models allowlist under the prefix', () => {
  const withRoute = route => {
    const routes = structuredClone(TEST_ROUTES);
    routes.clients.selfuse.routes[2] = route;
    return loadConfig(validEnv, { upstreams: TEST_UPSTREAMS, routes, codexModels: TEST_CODEX });
  };
  const base = { model_prefix: 'chatgpt/', strip_prefix: true, upstream: 'chatgpt-personal' };
  const policy = createPolicy(withRoute({ ...base, models: ['chatgpt/gpt-a', 'chatgpt/gpt-b'] }));
  assert.equal(policy.resolve('selfuse', 'chatgpt/gpt-a').upstreamModel, 'gpt-a');
  assert.equal(policy.resolve('selfuse', 'chatgpt/gpt-c'), null);
  assert.match(policy.deniedModelError('selfuse', 'chatgpt/gpt-c').message, /Available models: .*chatgpt\/gpt-a, chatgpt\/gpt-b\.$/);
  assert.equal(policy.policyMatrix('selfuse').at(-1).match, 'chatgpt/gpt-a, chatgpt/gpt-b (strip prefix)');

  assert.throws(() => withRoute({ ...base, models: [] }), /models must be a non-empty array/);
  assert.throws(() => withRoute({ ...base, models: ['gpt-a'] }), /must be a model ID starting with "chatgpt\/"/);
  assert.throws(() => withRoute({ ...base, models: ['chatgpt/'] }), /must be a model ID starting with "chatgpt\/"/);
  assert.throws(() => withRoute({ ...base, models: ['chatgpt/a', 'chatgpt/a'] }), /duplicate model "chatgpt\/a"/);
  assert.throws(() => withRoute({ models: ['chatgpt/a'], strip_prefix: true, upstream: 'chatgpt-personal' }), /strip_prefix is only valid with model_prefix/);
});

test('/v1/models names models from upstream catalogs and caches catalogs for an hour', async () => {
  const cfg = loadConfig(validEnv, { upstreams: TEST_UPSTREAMS, routes: TEST_ROUTES, codexModels: TEST_CODEX });
  let clock = 0;
  const policy = createPolicy(cfg, { now: () => clock });
  const calls = [];
  let studioDown = false;
  const catalogs = {
    'google-ai-studio-1': [{ slug: 'gemini-4-hydrogen', display_name: 'Gemini 4 Hydrogen' }],
    'chatgpt-personal': [{ slug: 'gpt-a', display_name: 'GPT-A' }, { slug: 'gpt-b' }],
  };
  const authTransport = { listModels: async slot => {
    calls.push(slot);
    if (slot === 'google-ai-studio-1' && studioDown) throw Object.assign(new Error('down'), { code: 'model_catalog_unavailable' });
    return structuredClone(catalogs[slot]);
  } };
  const list = async () => Object.fromEntries((await policy.listClientModels('selfuse', authTransport)).map(m => [m.id, m]));

  const first = await list();
  assert.equal(first['google/gemini-4-hydrogen'].name, 'Gemini 4 Hydrogen');
  assert.equal('name' in first['google/gemini-4-argon'], false);
  assert.equal('name' in first['deepseek-ai/deepseek-v4.1-flash-1017-maas'], false);
  assert.equal(first['chatgpt/gpt-a'].name, 'GPT-A');
  assert.equal('name' in first['chatgpt/gpt-b'], false);
  assert.deepEqual(Object.keys(first['chatgpt/gpt-a']).sort(), ['id', 'name', 'object', 'owned_by']);
  assert.deepEqual(calls.sort(), ['chatgpt-personal', 'google-ai-studio-1']);

  // Within the hour: served from cache.
  clock = 59 * 60_000;
  await list();
  assert.equal(calls.length, 2);

  // After the hour: the stale copy is served at once and one background refresh runs.
  catalogs['google-ai-studio-1'][0].display_name = 'Gemini 4 Hydrogen (renamed)';
  clock = 61 * 60_000;
  assert.equal((await list())['google/gemini-4-hydrogen'].name, 'Gemini 4 Hydrogen');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 4);
  assert.equal((await list())['google/gemini-4-hydrogen'].name, 'Gemini 4 Hydrogen (renamed)');

  // A failed refresh keeps the previous catalog and is not retried for five minutes.
  studioDown = true;
  clock = 200 * 60_000;
  await list();
  await new Promise(resolve => setImmediate(resolve));
  const afterFailure = calls.length;
  assert.equal((await list())['google/gemini-4-hydrogen'].name, 'Gemini 4 Hydrogen (renamed)');
  clock = 204 * 60_000;
  await list();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(c => c === 'google-ai-studio-1').length, calls.slice(0, afterFailure).filter(c => c === 'google-ai-studio-1').length);
  clock = 206 * 60_000;
  await list();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(calls.length > afterFailure, 'retries after the back-off');

  // A cold catalog that fails is not refetched on every listing.
  const cold = createPolicy(cfg, { now: () => clock });
  const coldCalls = [];
  const failing = { listModels: async slot => { coldCalls.push(slot); throw new Error('down'); } };
  await cold.listClientModels('selfuse', failing);
  await cold.listClientModels('selfuse', failing);
  assert.equal(coldCalls.length, 2, 'one attempt per catalog, then back off');
});

test('model_groups expand "@name" references in route models', () => {
  const load = (groups, mutate = () => {}) => {
    const routes = structuredClone(TEST_ROUTES);
    routes.model_groups = groups;
    mutate(routes.clients);
    return loadConfig(validEnv, { upstreams: TEST_UPSTREAMS, routes, codexModels: TEST_CODEX });
  };
  const groups = { gemini: ['google/gemini-4-argon', 'google/gemini-4-hydrogen'], gpt: ['chatgpt/gpt-a'] };
  const cfg = load(groups, clients => {
    clients.selfuse.routes[0].models = ['@gemini', 'deepseek-ai/deepseek-v4.1-flash-1017-maas'];
    clients.selfuse.routes[2].models = ['@gpt', 'chatgpt/gpt-b'];
    clients.shared.routes[0].models = ['@gemini'];
  });
  assert.deepEqual(cfg.clientsById.get('selfuse').routes[0].models, ['google/gemini-4-argon', 'google/gemini-4-hydrogen', 'deepseek-ai/deepseek-v4.1-flash-1017-maas']);
  assert.deepEqual(cfg.clientsById.get('selfuse').routes[2].models, ['chatgpt/gpt-a', 'chatgpt/gpt-b']);
  const policy = createPolicy(cfg);
  assert.equal(policy.resolve('shared', 'google/gemini-4-hydrogen').upstreamSlot, 'google-ai-platform');
  assert.equal(policy.resolve('selfuse', 'chatgpt/gpt-a').upstreamModel, 'gpt-a');
  assert.equal(policy.policyMatrix('shared')[0].match, 'google/gemini-4-argon, google/gemini-4-hydrogen');

  assert.throws(() => load(groups, c => { c.shared.routes[0].models = ['@missing']; }), /unknown model group "@missing"/);
  assert.throws(() => load({ a: ['@b'], b: ['google/x'] }), /groups cannot reference groups/);
  assert.throws(() => load({ 'Bad Name': ['google/x'] }), /model_groups name "Bad Name"/);
  assert.throws(() => load({ empty: [] }), /non-empty array/);
  assert.throws(() => load({ dup: ['google/x', 'google/x'] }), /repeats a model/);
  assert.throws(() => load([]), /model_groups must be an object/);
  assert.throws(() => load(groups, c => { c.selfuse.routes[0].models = ['@gemini', 'google/gemini-4-argon']; }), /duplicate model "google\/gemini-4-argon"/);
  assert.throws(() => load({ bare: ['gemini-4-argon'] }, c => { c.shared.routes[0].models = ['@bare']; }), /must use publisher\/model format/);
  assert.throws(() => load({ other: ['openai/gpt-a'] }, c => { c.selfuse.routes[2].models = ['@other']; }), /must be a model ID starting with "chatgpt\/"/);
});

test('model capability warnings and effective fallback match runtime routing', () => {
  const routes = structuredClone(TEST_ROUTES);
  const primary = 'google-ai-platform';
  const studio = 'google-ai-studio-1';
  const maas = 'deepseek-ai/deepseek-v4.1-flash-1017-maas';
  const embedding = 'google/gemini-embedding-001';
  const studioOnly = 'google/gemini-embedding-2';
  routes.clients.selfuse.routes[1].models = [embedding];
  routes.clients.selfuse.routes[1].fallback = primary;
  routes.clients.selfuse.routes[0].models.push(studioOnly);
  routes.clients.shared.routes = [{ model_prefix: 'google/', upstream: primary, fallback: studio }];
  const cfg = loadConfig(validEnv, { upstreams: TEST_UPSTREAMS, routes, codexModels: TEST_CODEX });
  assert.deepEqual(cfg.warnings.map(w => [w.model, w.warning]), [
    [maas, 'maas_fallback_ignored'], [studioOnly, 'unsupported_embedding_primary'],
    [embedding, 'unsupported_embedding_fallback'],
  ]);
  const policy = createPolicy(cfg);
  for (const row of policy.policyMatrix('selfuse')) {
    for (const id of row.models ?? []) {
      assert.equal(row.effective_fallbacks[id], policy.resolve('selfuse', id).fallbackSlot);
    }
  }
  for (const id of [maas, embedding, studioOnly]) assert.equal(policy.resolve('selfuse', id).fallback, null);
  assert.equal(policy.resolve('selfuse', 'google/gemini-4-argon').fallbackSlot, studio);
  assert.equal(policy.resolve('shared', embedding).fallbackSlot, studio);
  assert.equal(policy.resolve('shared', studioOnly).fallback, null);
});

test('only SIWC accepts a bounded optional catalog TTL and the default keeps live checks', () => {
  const load = (seconds, slot = 'chatgpt-personal') => {
    const upstreams = structuredClone(TEST_UPSTREAMS);
    if (seconds !== undefined) upstreams.upstreams[slot].catalog_ttl_seconds = seconds;
    return loadConfig(validEnv, { upstreams, routes: TEST_ROUTES, codexModels: TEST_CODEX }).upstreams.get(slot);
  };
  assert.equal(load().catalogTTLSeconds, 0);
  for (const n of [0, 10, 60]) assert.equal(load(n).catalogTTLSeconds, n);
  for (const n of [-1, 0.1, 61, '1']) assert.throws(() => load(n), /catalog_ttl_seconds/);
  assert.throws(() => load(5, 'google-ai-studio-1'), /siwc limits/);
});
