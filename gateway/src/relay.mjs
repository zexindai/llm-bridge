import http from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createAuthTransport } from './shared/auth-transport.mjs';
import { relayEmbeddings } from './embeddings.mjs';
import { createPolicy } from './policy.mjs';
import { error } from './standard/errors.mjs';
import { relayChat, requestHeaders } from './chat-relay.mjs';
import { activeLayers, compatRoutes, layerActive, responsesHooks } from './compat/index.mjs';
import { relayResponses } from './responses-relay.mjs';
import { normalizeUsage, usagePeriod } from './usage.mjs';
import { json, redact } from './utils.mjs';

const routes = new Map([
  ['/healthz', 'GET'],
  ['/v1/models', 'GET'],
  ['/v1/usage', 'GET'],
  ['/v1/chat/completions', 'POST'],
  ['/v1/responses', 'POST'],
  ['/v1/embeddings', 'POST'],
  ['/v1/embedding', 'POST'],
  // Endpoints owned by compat layers; only clients with that layer enabled may use them.
  ...[...compatRoutes].map(([path, route]) => [path, route.method]),
]);
const meteredRoutes = new Set(['/v1/chat/completions', '/v1/responses', '/v1/embeddings', '/v1/embedding',
  ...[...compatRoutes].filter(([, route]) => route.metered).map(([path]) => path)]);
const digest = value => createHash('sha256').update(value).digest();

/**
 * Create the zero-upstream-secret Node.js gateway HTTP server.
 */
export function createBridgeServer(config, {
  request = http.request,
  log = entry => process.stdout.write(`${JSON.stringify(entry)}\n`),
  reasoningDiagnosticsEnabled = () => false,
  usageStore,
} = {}) {
  const policy = createPolicy(config);
  const authTransport = createAuthTransport(config, { request });
  const expectedAuth = config.clients.map(client => ({
    ...client,
    hash: digest(`Bearer ${client.key}`),
  }));

  const server = http.createServer({ headersTimeout: 30_000, requestTimeout: 300_000 }, async (req, res) => {
    const start = performance.now();
    const requestId = randomUUID();
    const path = req.url.split('?')[0];
    const route = routes.has(path) ? path : 'unmatched';
    let fault;
    let faultParam;
    let model;
    let searchModel;
    let compatLayers;
    let fallback;
    let client;
    let actualUpstream = null;
    let upstreamRequestId = null;
    let tokenUsage = null;
    const setUsage = value => { tokenUsage = normalizeUsage(value) ?? tokenUsage; };
    const setModel = name => {
      if (typeof name === 'string' && client && policy.resolve(client.clientId, name)) {
        model = name;
      }
    };
    const setUpstream = slot => {
      if (typeof slot === 'string' && config.upstreams.has(slot)) actualUpstream = slot;
    };

    let logged = false;
    let diagnosticLog;
    const timings = {};
    const mark = stage => {
      if (timings[stage] !== undefined) return timings[stage];
      const elapsed_ms = Math.round((performance.now() - start) * 1000) / 1000;
      timings[stage] = elapsed_ms;
      diagnosticLog?.('stage_timing', { stage, elapsed_ms });
      return elapsed_ms;
    };
    req.once('end', () => mark('request_body'));
    res.setHeader('x-request-id', requestId);

    const record = () => {
      if (logged) return;
      logged = true;
      const upstreamCalled = timings.upstream_request !== undefined;
      log({
        request_id: requestId,
        route,
        ...(model ? { model } : {}),
        status: res.headersSent ? res.statusCode : 499,
        ...(client ? { client_id: client.clientId, key_label: client.label } : {}),
        ...(upstreamCalled && actualUpstream ? { upstream: actualUpstream } : {}),
        ...(upstreamRequestId ? { upstream_request_id: upstreamRequestId } : {}),
        ...(fallback ? { fallback_from: fallback.from, fallback_to: fallback.to, fallback_status: fallback.status, fallback_action: fallback.action } : {}),
        ...(searchModel ? { search_model: searchModel } : {}),
        ...(compatLayers?.length ? { compat: compatLayers } : {}),
        duration_ms: Math.round(performance.now() - start),
        timings_ms: { ...timings },
        ...(fault ? { fault } : {}),
        ...(faultParam ? { fault_param: faultParam } : {}),
        ...(!res.writableFinished ? { interrupted: true } : {}),
      });
      if (client && meteredRoutes.has(path) && usageStore) {
        try {
          usageStore.record({
            clientId: client.clientId,
            upstream: upstreamCalled ? (actualUpstream ?? 'none') : 'none',
            route: path,
            model: searchModel ?? model ?? 'unknown',
            success: res.statusCode >= 200 && res.statusCode < 300 && res.writableFinished && !fault,
            interrupted: !res.writableFinished,
            upstreamCalled,
            usage: tokenUsage,
          });
        } catch {
          log({ event: 'usage_write_failed', request_id: requestId, client_id: client.clientId });
        }
      }
    };
    res.once('finish', record);
    res.once('close', () => queueMicrotask(record));

    const reject = (status, code, param = null) => { req.resume(); error(res, status, code, param); };
    if (!routes.has(path)) return reject(404, 'not_found');
    if (req.method !== routes.get(path)) {
      res.setHeader('allow', routes.get(path));
      return reject(405, 'method_not_allowed');
    }
    if (req.url !== path && !(compatRoutes.get(path)?.queryAllowed?.(req.url))
        && !(path === '/v1/usage' && usagePeriod(req.url))) {
      return reject(400, 'query_not_allowed');
    }

    if (path === '/healthz') {
      req.resume();
      if (usageStore) {
        try { usageStore.checkReadable(); }
        catch { return json(res, 503, { status: 'error', code: 'usage_unavailable' }); }
      }
      return json(res, 200, { status: 'ok' });
    }

    const providedAuth = digest(req.headers.authorization ?? '');
    // Compare every digest, including after a match, so key position does not affect the scan.
    for (const candidate of expectedAuth) {
      if (timingSafeEqual(candidate.hash, providedAuth)) client = candidate;
    }
    if (!client) {
      res.setHeader('www-authenticate', 'Bearer realm="llm-bridge"');
      return reject(401, 'invalid_api_key');
    }

    if (path === '/v1/usage') {
      req.resume();
      if (!usageStore) return error(res, 503, 'usage_unavailable');
      try {
        return json(res, 200, {
          client_id: client.clientId,
          label: client.label,
          ...usageStore.summary(client.clientId, usagePeriod(req.url)),
        });
      } catch {
        return error(res, 503, 'usage_unavailable');
      }
    }

    if (path === '/v1/models') {
      req.resume();
      const data = await policy.listClientModels(client.clientId, authTransport, { log, requestId });
      return json(res, 200, { object: 'list', data });
    }

    const compatRoute = compatRoutes.get(path);
    if (compatRoute && !layerActive(client, req, compatRoute.layer)) return reject(404, 'not_found');
    if (path === '/v1/responses' || compatRoute) compatLayers = activeLayers(client, req);
    if (compatRoute?.method === 'GET') {
      return compatRoute.handle({ req, res, config, policy, client, authTransport, log, requestId });
    }

    const nominated = (req.headers.connection ?? '').toLowerCase().split(',').map(s => s.trim());
    if (nominated.some(name => requestHeaders.includes(name))) return reject(400, 'invalid_connection_headers');

    const diagnostic = reasoningDiagnosticsEnabled();
    diagnosticLog = diagnostic ? (event, details) => {
      const serialized = redact(JSON.stringify({ event, request_id: requestId, ...details }), ...(config.bridgeApiKeys ?? []));
      log(JSON.parse(serialized));
    } : undefined;
    if (diagnostic) {
      diagnosticLog('incoming_request', {
        method: req.method,
        path: route,
        header_names: Object.keys(req.headers).slice(0, 64),
        authorization: 'Bearer [redacted]',
      });
    }

    const onFallback = (fromSlot) => (status, action, toSlot) => {
      actualUpstream = toSlot;
      fallback = { from: fromSlot, to: toSlot, status, action };
    };

    if (path === '/v1/embedding' || path === '/v1/embeddings') {
      void relayEmbeddings(req, res, config, {
        client,
        policy,
        authTransport,
        requestId,
        setModel,
        setUpstream,
        setUsage,
        onFallback: (status, action, toSlot) => {
          const fromSlot = fallback?.to ?? actualUpstream;
          onFallback(fromSlot)(status, action, toSlot);
        },
        setFault: code => { fault ??= code; },
        mark,
      });
      return;
    }

    if (path === '/v1/responses' || compatRoute) {
      const responsesOptions = {
        client,
        policy,
        authTransport,
        requestId,
        setUpstream,
        setUpstreamRequestId: id => { upstreamRequestId = id; },
        onFallback: (status, action, toSlot) => {
          const fromSlot = fallback?.to ?? actualUpstream;
          onFallback(fromSlot)(status, action, toSlot);
        },
        setFault: (code, param) => {
          fault ??= code;
          if (typeof param === 'string' && param.length <= 160 && /^[a-z_][a-z0-9_]*(\[\d+\]|\.[a-z_][a-z0-9_]*)*$/i.test(param)) {
            faultParam = param;
          }
        },
        diagnosticLog,
        mark,
        setModel,
        setUsage,
        setSearchModel: name => { searchModel = name; },
      };
      if (compatRoute) {
        void compatRoute.handle({ req, res, config, policy, client, authTransport, log, requestId, relayResponses, responsesOptions });
      } else {
        void relayResponses(req, res, config, { ...responsesOptions, hooks: responsesHooks(client, req) });
      }
      return;
    }

    await relayChat(req, res, config, {
      client, policy, authTransport, requestId, onFallback, mark, diagnosticLog,
      setModel, setUpstream, setUpstreamRequestId: id => { upstreamRequestId = id; }, setUsage, metered: Boolean(usageStore),
      setFault: (code, param) => {
        if (param === undefined) fault ??= code;
        else {
          fault = code;
          if (typeof param === 'string' && param.length <= 160 && /^[a-z_][a-z0-9_]*(\[\d+\]|\.[a-z_][a-z0-9_]*)*$/i.test(param)) {
            faultParam = param;
          }
        }
      },
    });
  });

  // Idle limit, not a total generation deadline. Incoming upload has a separate 5-minute limit.
  server.setTimeout(Math.min(config.idleTimeoutMs + 30_000, 2_147_483_647));
  return server;
}
