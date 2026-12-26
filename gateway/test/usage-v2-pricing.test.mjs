import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { buildCostReport, formatMoney, stripInternalBigInts } from '../src/pricing.mjs';
import { createBridgeServer } from '../src/relay.mjs';
import { normalizeUsage, UsageStore } from '../src/usage.mjs';

const testDir = dirname(fileURLToPath(import.meta.url));
const pricingDir = resolve(testDir, '../../config/pricing');
const codexModelsFile = resolve(testDir, '../../config/codex/models.json');

const UPSTREAMS = {
  version: 1,
  upstreams: {
    'google-ai-platform': {
      vendor: 'google',
      protocol: 'ai-platform',
      auth: { type: 'api_key', secret_env: 'UPSTREAM_GOOGLE_AI_PLATFORM_KEY' },
      project_id: 'proj-usage',
      visibility: 'shared',
      billing: { mode: 'payg', pricing: 'gcp-global-standard' },
    },
    'google-ai-studio-unpriced': {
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
    'free-tier-studio': {
      vendor: 'google',
      protocol: 'ai-studio',
      auth: { type: 'api_key', secret_env: 'UPSTREAM_GOOGLE_AI_STUDIO_KEY_2' },
      visibility: 'shared',
      billing: { mode: 'free' },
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
      routes: [
        { models: ['google/gemini-4-argon', 'google/gemini-4-neon'], upstream: 'google-ai-platform' },
        { models: ['google/gemini-embedding-001'], upstream: 'google-ai-studio-unpriced' },
        { models: ['google/gemini-4-hydrogen'], upstream: 'free-tier-studio' },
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

test('Usage v2 preserves history across client key rotation and hides internal upstream in GET /v1/usage', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-usage-v2-'));
  const dbPath = join(dir, 'usage.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const oldSecret = 'client-selfuse-old-secret-1234567890';
  const newSecret = 'client-selfuse-new-secret-0987654321';
  const sharedSecret = 'client-shared-secret-1234567890abcdef';

  const s1 = new UsageStore(dbPath, { timezone: 'UTC' });
  s1.record({
    clientId: 'selfuse',
    upstream: 'google-ai-platform',
    route: '/v1/chat/completions',
    model: 'google/gemini-4-argon',
    success: true,
    interrupted: false,
    upstreamCalled: true,
    usage: normalizeUsage({ prompt_tokens: 1000, completion_tokens: 250, prompt_tokens_details: { cached_tokens: 200 }, cache_creation_input_tokens: 50, total_tokens: 1250 }),
    at: new Date('2026-12-05T10:15:00Z'),
  });
  s1.close();

  // Reopen after rotating CLIENT_KEY_SELFUSE -> continuity preserved under client_id='selfuse'
  const s2 = new UsageStore(dbPath, { timezone: 'UTC' });
  t.after(() => s2.close());
  s2.record({
    clientId: 'selfuse',
    upstream: 'chatgpt-personal',
    route: '/v1/responses',
    model: 'chatgpt/gpt-5.2-codex',
    success: true,
    interrupted: false,
    upstreamCalled: true,
    usage: normalizeUsage({ input_tokens: 400, output_tokens: 100, total_tokens: 500 }),
    at: new Date('2026-12-05T10:45:00Z'),
  });

  const cfg = loadConfig(
    { CLIENT_KEY_SELFUSE: newSecret, CLIENT_KEY_SHARED: sharedSecret, AUTH_SOCKET: join(dir, 'unused.sock') },
    { upstreams: UPSTREAMS, routes: ROUTES, codexModels: { models: [] } }
  );
  const gw = createBridgeServer(cfg, { log: () => {}, usageStore: s2 });
  gw.listen(0, '127.0.0.1');
  await once(gw, 'listening');
  t.after(() => new Promise(r => { gw.close(r); gw.closeAllConnections(); }));

  // Old secret must be 401
  const oldAuth = await fetch(`http://127.0.0.1:${gw.address().port}/v1/usage`, {
    headers: { authorization: `Bearer ${oldSecret}` },
  });
  assert.equal(oldAuth.status, 401);

  // New secret sees full cumulative totals AND zero exposure of internal upstream names
  const usageRes = await fetch(`http://127.0.0.1:${gw.address().port}/v1/usage?date=2026-12-05`, {
    headers: { authorization: `Bearer ${newSecret}` },
  });
  assert.equal(usageRes.status, 200);
  const bodyText = await usageRes.text();
  for (const secretSlot of ['google-ai-platform', 'google-ai-studio-unpriced', 'chatgpt-personal', 'free-tier-studio']) {
    assert.ok(!bodyText.includes(secretSlot), `GET /v1/usage leaked internal upstream ${secretSlot}`);
  }
  assert.ok(!bodyText.includes('"upstream":'), 'GET /v1/usage leaked upstream field');

  const body = JSON.parse(bodyText);
  assert.equal(body.client_id, 'selfuse');
  assert.equal(body.totals.requests, 2);
  assert.equal(body.totals.token_breakdown.input_tokens, 1200); // 1000-200 + 400
  assert.equal(body.totals.token_breakdown.cached_input_tokens, 200);
  assert.equal(body.totals.token_breakdown.cache_write_input_tokens, 50);
  assert.equal(body.totals.token_breakdown.output_tokens, 350);

  // Timezone mismatch rejected
  assert.throws(() => new UsageStore(dbPath, { timezone: 'Europe/Berlin', readOnly: true }), /USAGE_TIMEZONE differs/);
});

test('BigInt pricing computes exact USD across date transitions and keeps subscription/free separate from PAYG', () => {
  const store = new UsageStore(':memory:', { timezone: 'UTC' });
  try {
    // 2026-11-30 (promo rate for argon: input=2, cache_hit=0.1, output=10 per 1M)
    store.record({
      clientId: 'selfuse',
      upstream: 'google-ai-platform',
      route: '/v1/responses',
      model: 'google/gemini-4-argon',
      success: true,
      interrupted: false,
      upstreamCalled: true,
      usage: normalizeUsage({ prompt_tokens: 1_000_000, completion_tokens: 100_000, prompt_tokens_details: { cached_tokens: 100 } }),
      at: new Date('2026-11-30T12:00:00Z'),
    });
    // 2026-12-01 (standard rate for argon: input=4, cache_hit=0.2, output=20 per 1M)
    store.record({
      clientId: 'selfuse',
      upstream: 'google-ai-platform',
      route: '/v1/responses',
      model: 'google/gemini-4-argon',
      success: true,
      interrupted: false,
      upstreamCalled: true,
      usage: normalizeUsage({ prompt_tokens: 500_000, completion_tokens: 100_000 }),
      at: new Date('2026-12-01T12:00:00Z'),
    });
    // Subscription usage on chatgpt-personal: must NOT pollute PAYG cost or completeness
    store.record({
      clientId: 'selfuse',
      upstream: 'chatgpt-personal',
      route: '/v1/responses',
      model: 'chatgpt/gpt-5.2-codex',
      success: true,
      interrupted: false,
      upstreamCalled: true,
      usage: normalizeUsage({ input_tokens: 250_000, output_tokens: 50_000 }),
      at: new Date('2026-12-01T12:00:00Z'),
    });
    // Free tier usage
    store.record({
      clientId: 'selfuse',
      upstream: 'free-tier-studio',
      route: '/v1/chat/completions',
      model: 'google/gemini-4-hydrogen',
      success: true,
      interrupted: false,
      upstreamCalled: true,
      usage: normalizeUsage({ prompt_tokens: 50_000, completion_tokens: 10_000 }),
      at: new Date('2026-12-01T12:00:00Z'),
    });

    const cfg = loadConfig(
      { CLIENT_KEY_SELFUSE: 'x'.repeat(24), CLIENT_KEY_SHARED: 'y'.repeat(24) },
      { upstreams: UPSTREAMS, routes: ROUTES, codexModels: { models: [] } }
    );
    const snapshot = store.queryDetailed({ clientIds: ['selfuse', 'shared'] });
    const report = stripInternalBigInts(buildCostReport({
      snapshot,
      clients: cfg.clients,
      upstreams: cfg.upstreams,
      pricingDir,
      nonzero: true,
    }));

    const argonRow = report.rows.find(r => r.model === 'google/gemini-4-argon');
    // Nov: (999,900*2 + 100*0.1 + 100,000*10)/1e6 = 1.9998 + 0.00001 + 1 = 2.99981
    // Dec: (500,000*4 + 100,000*20)/1e6 = 2 + 2 = 4
    // Total = 6.99981 exactly
    assert.equal(argonRow.estimated_cost_usd, '6.99981');
    assert.equal(argonRow.known_cost_usd.cache_hit, '0.00001');
    assert.equal(argonRow.pricing_complete, true);

    const subRow = report.rows.find(r => r.upstream === 'chatgpt-personal');
    assert.equal(subRow.billing_mode, 'subscription');
    assert.equal(subRow.status, 'subscription');
    assert.equal(subRow.estimated_cost_usd, null);
    assert.equal(subRow.tokens.input, 250_000);

    const selfuseSummary = report.clients.find(c => c.client_id === 'selfuse');
    assert.equal(selfuseSummary.payg.pricing_complete, true);
    assert.equal(selfuseSummary.payg.estimated_cost_usd, '6.99981');
    assert.equal(selfuseSummary.subscription.tokens.input, 250_000);
    assert.equal(selfuseSummary.free.tokens.input, 50_000);

    // Now add tokens to unpriced PAYG upstream -> triggers unpriced_payg (NOT $0)
    store.record({
      clientId: 'selfuse',
      upstream: 'google-ai-studio-unpriced',
      route: '/v1/embeddings',
      model: 'google/gemini-embedding-001',
      success: true,
      interrupted: false,
      upstreamCalled: true,
      usage: normalizeUsage({ prompt_tokens: 10_000, completion_tokens: 0 }),
      at: new Date('2026-12-01T12:00:00Z'),
    });
    const unpricedSnapshot = store.queryDetailed({ clientIds: ['selfuse'] });
    const unpricedReport = stripInternalBigInts(buildCostReport({
      snapshot: unpricedSnapshot,
      clients: cfg.clients,
      upstreams: cfg.upstreams,
      pricingDir,
      nonzero: true,
    }));
    const embedRow = unpricedReport.rows.find(r => r.upstream === 'google-ai-studio-unpriced');
    assert.equal(embedRow.status, 'unpriced_payg');
    assert.equal(embedRow.estimated_cost_usd, null);
    assert.equal(unpricedReport.totals.payg.pricing_complete, false);
    assert.equal(unpricedReport.totals.payg.estimated_cost_usd, null);
    assert.equal(unpricedReport.totals.payg.known_cost_usd.total, '6.99981');

    // Verify sub-microdollar formatting
    assert.equal(formatMoney(500_000n), '<$0.000001');
    assert.equal(formatMoney(null), '未定价');
  } finally {
    store.close();
  }
});

test('billable output includes thinking tokens reported separately or only via total_tokens', () => {
  const store = new UsageStore(':memory:', { timezone: 'UTC' });
  try {
    const record = (upstream, usage) => store.record({
      clientId: 'selfuse', upstream, route: '/v1/chat/completions', model: 'google/gemini-4-hydrogen',
      success: true, interrupted: false, upstreamCalled: true, usage: normalizeUsage(usage), at: new Date('2026-12-23T08:00:00Z'),
    });
    // Measured shapes: AI Platform reports reasoning_tokens; AI Studio only reflects thinking in total_tokens.
    record('google-ai-platform', { prompt_tokens: 91, completion_tokens: 6, total_tokens: 436, completion_tokens_details: { reasoning_tokens: 339 } });
    record('google-ai-studio-1', { prompt_tokens: 91, completion_tokens: 6, total_tokens: 416 });
    // OpenAI convention: reasoning already inside completion_tokens.
    record('chatgpt-personal', { prompt_tokens: 50, completion_tokens: 120, total_tokens: 170, completion_tokens_details: { reasoning_tokens: 100 } });
    // No thinking at all.
    record('google-ai-studio-2', { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 });
    const out = Object.fromEntries(store.queryDetailed({ clientIds: ['selfuse'] }).rows
      .map(row => [row.upstream, row.output_tokens_with_reasoning]));
    assert.deepEqual(out, { 'google-ai-platform': 345, 'google-ai-studio-1': 325, 'chatgpt-personal': 120, 'google-ai-studio-2': 4 });
  } finally {
    store.close();
  }
});

test('v1 legacy_daily_usage rows are folded into hourly buckets once and the table is dropped', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'usage-legacy-'));
  const path = join(dir, 'usage.sqlite');
  try {
    new UsageStore(path, { timezone: 'Europe/Paris' }).close();
    const raw = new DatabaseSync(path);
    raw.exec(`CREATE TABLE legacy_daily_usage (client_id TEXT NOT NULL, day TEXT NOT NULL, upstream TEXT NOT NULL, route TEXT NOT NULL,
      model TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0, successes INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
      interrupted INTEGER NOT NULL DEFAULT 0, upstream_requests INTEGER NOT NULL DEFAULT 0, usage_reports INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0, cached_input_tokens INTEGER NOT NULL DEFAULT 0, cache_write_input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0, reasoning_output_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
      first_request_at TEXT NOT NULL, last_request_at TEXT NOT NULL, PRIMARY KEY (client_id, day, upstream, route, model))`);
    raw.prepare(`INSERT INTO legacy_daily_usage VALUES (?,?,?,?,?, ?,?,?,?,?,?, ?,?,?,?,?,?, ?,?)`).run(
      'selfuse', '2026-11-24', 'legacy-gcp', '/v1/responses', 'google/gemini-4-neon',
      62, 59, 3, 3, 62, 59, 6178875, 4996662, 0, 38578, 29377, 6246830, '2026-11-24T14:29:55.161Z', '2026-11-24T22:01:29.743Z');
    raw.close();

    const store = new UsageStore(path, { timezone: 'Europe/Paris' });
    const summary = store.summary('selfuse', { date: '2026-11-24' });
    assert.equal(summary.totals.requests, 62);
    assert.equal(summary.totals.input_tokens, 6178875);
    assert.equal('hourly_legacy_requests' in summary, false);
    assert.deepEqual(summary.hourly.map(h => [h.local_hour, h.requests]), [['2026-11-24T15+01:00', 62]]);
    const rows = store.queryDetailed({ period: { date: '2026-11-24' } }).rows;
    assert.deepEqual(rows.map(r => [r.client_id, r.upstream, r.model, r.requests]), [['selfuse', 'legacy-gcp', 'google/gemini-4-neon', 62]]);
    store.close();

    const check = new DatabaseSync(path, { readOnly: true });
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'legacy_daily_usage'").get().n, 0);
    check.close();
    const again = new UsageStore(path, { timezone: 'Europe/Paris' });
    assert.equal(again.summary('selfuse', { date: '2026-11-24' }).totals.requests, 62, 'migration runs once');
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mixed-slot batches price only paid tokens and roll back all buckets on a write failure', t => {
  const store = new UsageStore(':memory:');
  t.after(() => store.close());
  const paid = 'google-ai-platform';
  const free = 'free-tier-studio';
  const model = 'google/gemini-embedding-001';
  const cfg = loadConfig({}, { upstreams: UPSTREAMS, routes: ROUTES, codexModels: { models: [] }, requireClientKeys: false });
  const batch = {
    clientId: 'selfuse', upstream: free, route: '/v1/embeddings', model,
    success: true, upstreamCalled: true, at: new Date('2026-12-01T10:00:00Z'),
    usageBySlot: new Map([
      [paid, normalizeUsage({ input_tokens: 1000 })],
      [free, normalizeUsage({ input_tokens: 500 })],
    ]),
  };
  store.record(batch);
  const snapshot = store.queryDetailed();
  const report = stripInternalBigInts(buildCostReport({
    snapshot, clients: cfg.clients, upstreams: cfg.upstreams, pricingDir, nonzero: true,
  }));
  const paidRow = report.rows.find(r => r.upstream === paid && r.model === model);
  const freeRow = report.rows.find(r => r.upstream === free && r.model === model);
  assert.deepEqual([paidRow.requests, paidRow.tokens.input, paidRow.estimated_cost_usd], [0, 1000, '0.00015']);
  assert.deepEqual([freeRow.requests, freeRow.tokens.input, freeRow.estimated_cost_usd], [1, 500, null]);
  store.db.exec(`CREATE TRIGGER reject_paid BEFORE INSERT ON usage_buckets
    WHEN NEW.upstream = 'google-ai-platform' BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
  assert.throws(() => store.record(batch), /write failed/);
  assert.deepEqual(store.queryDetailed().rows, snapshot.rows);
});

test('date ranges filter inclusively and day grouping splits rows without changing totals', t => {
  const store = new UsageStore(':memory:');
  t.after(() => store.close());
  const cfg = loadConfig({}, { upstreams: UPSTREAMS, routes: ROUTES, codexModels: { models: [] }, requireClientKeys: false });
  const model = 'google/gemini-4-neon';
  for (const [day, input] of [['2026-12-01', 1000], ['2026-12-02', 2000], ['2026-12-02', 3000], ['2026-12-03', 4000]]) {
    store.record({
      clientId: 'selfuse', upstream: 'google-ai-platform', route: '/v1/responses', model,
      success: true, upstreamCalled: true, at: new Date(`${day}T10:00:00Z`),
      usage: normalizeUsage({ input_tokens: input, output_tokens: 10 }),
    });
  }
  const report = (period, groupBy = null) => stripInternalBigInts(buildCostReport({
    snapshot: store.queryDetailed({ period }), clients: cfg.clients, upstreams: cfg.upstreams,
    pricingDir, period, groupBy,
  }));

  const daily = report({ from: '2026-12-02', to: '2026-12-03' }, 'day');
  assert.equal(daily.group_by, 'day');
  assert.deepEqual(daily.rows.map(r => [r.day, r.model, r.requests, r.tokens.input]),
    [['2026-12-02', model, 2, 5000], ['2026-12-03', model, 1, 4000]],
    'only days with usage appear; configured but unused models are not padded per day');

  const flat = report({ from: '2026-12-02', to: '2026-12-03' });
  assert.equal(flat.group_by, null);
  assert.equal('day' in flat.rows[0], false);
  assert.deepEqual(daily.totals, flat.totals);
  assert.equal(flat.rows.find(r => r.model === model).tokens.input, 9000);

  assert.equal(report({ from: '2026-12-03' }).totals.tokens.input, 4000);
  assert.equal(report({ to: '2026-12-01' }).totals.tokens.input, 1000);
  assert.throws(() => report({}, 'week'), /Unsupported grouping/);
});

test('usage CLI rejects conflicting periods, invalid dates and unknown groupings', async () => {
  const { runUsageCLI } = await import('../src/usage-cli.mjs');
  for (const argv of [
    ['--from', '2026-12-24', '--to', '2026-12-23'],
    ['--from', '2026-02-30'],
    ['--date', '2026-12-01', '--from', '2026-12-01'],
    ['--month', '2026-12', '--to', '2026-12-03'],
    ['--by', 'week'],
  ]) {
    const errors = [];
    assert.equal(runUsageCLI(argv, { env: {}, stdout: () => {}, stderr: s => errors.push(s) }), 1, argv.join(' '));
    assert.match(errors[0], /^Usage: .*--by day/);
  }
});
