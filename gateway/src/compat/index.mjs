// Registry of client compatibility layers. Core code only sees these generic hooks;
// each layer keeps its client-specific behavior in its own directory.
import { codexLayer } from './codex/index.mjs';

const layers = new Map([[codexLayer.name, codexLayer]]);

export const compatNames = Object.freeze([...layers.keys()]);

// Extra endpoints owned by a layer: path -> { layer, method, metered, queryAllowed(url), handle(ctx) }.
export const compatRoutes = new Map();
for (const layer of layers.values()) {
  for (const [path, route] of Object.entries(layer.routes ?? {})) {
    if (compatRoutes.has(path)) throw new Error(`duplicate compat route ${path}`);
    compatRoutes.set(path, { layer: layer.name, ...route });
  }
}

export function clientHasLayer(client, name) {
  return (client?.compat ?? []).includes(name);
}

/**
 * Create one request's Responses hooks for every layer enabled for the client, or null.
 * Each layer's `responses()` returns fresh per-request hooks sharing request state:
 * - request(body): before routing and core validation.
 * - route(body, routeMatch): after routing, before core validation.
 * - events(list) / result(response): applied to core output.
 */
export function responsesHooks(client) {
  const active = (client?.compat ?? []).map(name => layers.get(name)?.responses?.()).filter(Boolean);
  return active.length ? composeHooks(active) : null;
}

export function composeHooks(active) {
  const chain = (name, value, ...args) => active.reduce((acc, hooks) => hooks[name] ? hooks[name](acc, ...args) : acc, value);
  return {
    request: body => chain('request', body),
    route: (body, routeMatch) => chain('route', body, routeMatch),
    events: list => chain('events', list),
    result: response => chain('result', response),
  };
}
