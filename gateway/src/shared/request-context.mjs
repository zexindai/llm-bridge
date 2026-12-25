import { normalizeUsage } from '../usage.mjs';
import { jsonEgressHeaders } from './upstream.mjs';

export function createRequestContext(req, res, {
  start, requestId, route, metered, usageStore, config, policy, authTransport, log,
}) {
  let fault;
  let faultParam;
  let model;
  let searchModel;
  let compatLayers;
  let fallback;
  let actualUpstream = null;
  let upstreamRequestId = null;
  let catalogSource;
  // Each upstream reports cumulative usage. A later report replaces only its own slot.
  const usageBySlot = new Map();
  const setUsage = value => {
    const usage = normalizeUsage(value);
    if (usage && actualUpstream) usageBySlot.set(actualUpstream, usage);
  };
  const setModel = name => {
    if (typeof name === 'string' && context.client && policy.resolve(context.client.clientId, name)) {
      model = name;
    }
  };
  const setUpstream = slot => {
    if (typeof slot === 'string' && config.upstreams.has(slot)) actualUpstream = slot;
  };

  let logged = false;

  const timings = {};
  const mark = stage => {
    if (timings[stage] !== undefined) return timings[stage];
    const elapsed_ms = Math.round((performance.now() - start) * 1000) / 1000;
    timings[stage] = elapsed_ms;
    context.diagnosticLog?.('stage_timing', { stage, elapsed_ms });
    return elapsed_ms;
  };
  req.once('end', () => mark('request_body'));
  res.setHeader('x-request-id', requestId);

  const record = () => {
    if (logged) return;
    logged = true;
    const { client } = context;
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
      ...(catalogSource ? { catalog_source: catalogSource } : {}),
      ...(fault ? { fault } : {}),
      ...(faultParam ? { fault_param: faultParam } : {}),
      ...(!res.writableFinished ? { interrupted: true } : {}),
    });
    if (client && metered && usageStore) {
      try {
        usageStore.record({
          clientId: client.clientId,
          upstream: upstreamCalled ? (actualUpstream ?? 'none') : 'none',
          route,
          model: searchModel ?? model ?? 'unknown',
          success: res.statusCode >= 200 && res.statusCode < 300 && res.writableFinished && !fault,
          interrupted: !res.writableFinished,
          upstreamCalled,
          usageBySlot,
        });
      } catch {
        log({ event: 'usage_write_failed', request_id: requestId, client_id: client.clientId });
      }
    }
  };
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  const setFault = (code, param) => {
    if (fault) return;
    fault = code;
    if (typeof param === 'string' && param.length <= 160 && /^[a-z_][a-z0-9_]*(\[\d+\]|\.[a-z_][a-z0-9_]*)*$/i.test(param)) {
      faultParam = param;
    }
  };
  const cancel = () => {
    if (signal.aborted || res.writableFinished) return;
    setFault('client_disconnected');
    stop();
  };
  req.once('aborted', cancel);
  req.once('error', cancel);
  res.once('error', cancel);
  res.once('finish', () => { stop(); record(); });
  res.once('close', () => { cancel(); queueMicrotask(record); });

  async function open(slot, path, headers, bytes) {
    signal.throwIfAborted();
    setUpstream(slot);
    const response = await authTransport.openEgress(slot, path, { signal, mark, headers, bytes });
    if (path === '/v1/responses') {
      // Only accept auth's internal duration fields. Never pass these headers to clients.
      for (const stage of ['token', 'catalog', 'generation-headers']) {
        const value = response.headers[`x-bridge-${stage}-ms`];
        if (/^\d{1,9}$/.test(value)) timings[`auth_${stage.replace('-', '_')}`] = Number(value);
      }
      const source = response.headers['x-bridge-catalog'];
      if (['miss', 'shared', 'hit'].includes(source)) catalogSource = source;
    }
    return response;
  }
  function postJSON(slot, path, body, stream = false) {
    const bytes = Buffer.from(JSON.stringify(body));
    return open(slot, path, jsonEgressHeaders(bytes, { stream, requestId }), bytes);
  }

  const context = {
    requestId, policy, signal, stop, mark, setUsage, setModel, setFault, open, postJSON,
    metered: Boolean(metered && usageStore),
    client: null,
    setCompatLayers: layers => { compatLayers = layers; },
    setSearchModel: name => { searchModel = name; },
    setUpstreamRequestId: id => { upstreamRequestId = id; },
    onFallback: event => { fallback = event; },
  };
  return context;
}
