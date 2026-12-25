import http from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createAuthTransport } from './shared/auth-transport.mjs';
import { relayEmbeddings } from './embeddings.mjs';
import { createPolicy } from './policy.mjs';
import { error } from './standard/errors.mjs';
import { relayChat, requestHeaders } from './chat-relay.mjs';
import { activeLayers, compatRoutes, layerActive, responsesHooks } from './compat/index.mjs';
import { relayResponses } from './responses-relay.mjs';
import { createRequestContext } from './shared/request-context.mjs';
import { usagePeriod } from './usage.mjs';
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
    const context = createRequestContext(req, res, {
      start, requestId, route, metered: meteredRoutes.has(path), usageStore, config, policy, authTransport, log,
    });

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
      if (timingSafeEqual(candidate.hash, providedAuth)) context.client = candidate;
    }
    const { client } = context;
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
    if (path === '/v1/responses' || compatRoute) context.setCompatLayers(activeLayers(client, req));
    if (compatRoute?.method === 'GET') {
      return compatRoute.handle({ req, res, config, policy, client, authTransport, log, requestId });
    }

    const nominated = (req.headers.connection ?? '').toLowerCase().split(',').map(s => s.trim());
    if (nominated.some(name => requestHeaders.includes(name))) return reject(400, 'invalid_connection_headers');

    const diagnostic = reasoningDiagnosticsEnabled();
    context.diagnosticLog = diagnostic ? (event, details) => {
      const serialized = redact(JSON.stringify({ event, request_id: requestId, ...details }), ...(config.bridgeApiKeys ?? []));
      log(JSON.parse(serialized));
    } : undefined;
    if (diagnostic) {
      context.diagnosticLog('incoming_request', {
        method: req.method,
        path: route,
        header_names: Object.keys(req.headers).slice(0, 64),
        authorization: 'Bearer [redacted]',
      });
    }

    if (path === '/v1/embedding' || path === '/v1/embeddings') {
      return relayEmbeddings(req, res, config, context);
    }
    if (compatRoute) {
      return compatRoute.handle({ req, res, config, policy, client, authTransport, log, requestId, relayResponses, responsesOptions: context });
    }
    if (path === '/v1/responses') {
      return relayResponses(req, res, config, { ...context, hooks: responsesHooks(client, req) });
    }
    return relayChat(req, res, config, context);
  });

  // Idle limit, not a total generation deadline. Incoming upload has a separate 5-minute limit.
  server.setTimeout(Math.min(config.idleTimeoutMs + 30_000, 2_147_483_647));
  return server;
}
