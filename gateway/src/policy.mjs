
import { ResponsesError } from './standard/errors.mjs';

const CATALOG_TTL_MS = 60 * 60_000;
const CATALOG_RETRY_MS = 5 * 60_000;
const SAFE_REQUESTED_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127})?$/;

/**
 * Create the runtime routing and visibility policy engine from validated gateway config.
 */
export function createPolicy(config, { now = Date.now } = {}) {
  const clientIndex = new Map();

  for (const client of config.clients) {
    const exact = new Map();
    const prefixes = [];
    const staticModels = [];
    const dynamicRules = [];

    for (const rule of client.routes) {
      const upstream = config.upstreams.get(rule.upstream);
      const fallback = rule.fallback ? config.upstreams.get(rule.fallback) : null;

      if (rule.kind === 'models') {
        for (const model of rule.models) {
          const match = Object.freeze({
            clientId: client.clientId,
            canonicalModel: model,
            upstreamSlot: upstream.slot,
            upstream,
            fallbackSlot: fallback?.slot ?? null,
            fallback,
            upstreamModel: model,
            ruleType: 'models',
            modelPrefix: null,
            stripPrefix: false,
          });
          exact.set(model, match);
          staticModels.push({ model, upstreamSlot: upstream.slot, protocol: upstream.protocol });
        }
      } else {
        const compiled = {
          rule,
          upstream,
          fallback,
        };
        prefixes.push(compiled);
        if (upstream.protocol === 'siwc-responses') {
          dynamicRules.push(compiled);
        }
      }
    }

    prefixes.sort((a, b) => b.rule.modelPrefix.length - a.rule.modelPrefix.length);
    clientIndex.set(client.clientId, { client, exact, prefixes, staticModels, dynamicRules });
  }

  function resolve(clientId, requestedModel) {
    const entry = clientIndex.get(clientId);
    if (!entry || typeof requestedModel !== 'string' || !SAFE_REQUESTED_MODEL_RE.test(requestedModel)) {
      return null;
    }
    const exactMatch = entry.exact.get(requestedModel);
    if (exactMatch) return exactMatch;

    for (const { rule, upstream, fallback } of entry.prefixes) {
      if (!requestedModel.startsWith(rule.modelPrefix)) continue;
      if (requestedModel.length <= rule.modelPrefix.length) continue;
      if (rule.models && !rule.models.includes(requestedModel)) continue;
      const upstreamModel = rule.stripPrefix ? requestedModel.slice(rule.modelPrefix.length) : requestedModel;
      if (!upstreamModel || !SAFE_REQUESTED_MODEL_RE.test(upstreamModel)) return null;
      return Object.freeze({
        clientId,
        canonicalModel: requestedModel,
        upstreamSlot: upstream.slot,
        upstream,
        fallbackSlot: fallback?.slot ?? null,
        fallback,
        upstreamModel,
        ruleType: 'prefix',
        modelPrefix: rule.modelPrefix,
        stripPrefix: rule.stripPrefix,
      });
    }
    return null;
  }

  // The error for a model this client cannot use, listing what the key can request instead.
  function deniedModelError(clientId, requestedModel) {
    const entry = clientIndex.get(clientId);
    const available = entry
      ? [...entry.staticModels.map(item => item.model), ...entry.prefixes.flatMap(({ rule }) => rule.models ?? [`${rule.modelPrefix}*`])]
      : [];
    const name = typeof requestedModel === 'string' && SAFE_REQUESTED_MODEL_RE.test(requestedModel)
      ? `The model ${requestedModel}`
      : 'The requested model';
    const list = available.length ? ` Available models: ${available.join(', ')}.` : '';
    return new ResponsesError(`${name} is not available for this key.${list}`, 'model', 'model_not_found', 404);
  }

  function staticModelsForClient(clientId) {
    const entry = clientIndex.get(clientId);
    if (!entry) return [];
    return entry.staticModels.map(item => item.model);
  }

  // Upstream model catalogs (ChatGPT subscription, AI Studio). Each is kept for CATALOG_TTL_MS;
  // after that the stale copy is served while one background refresh runs. A failed fetch keeps
  // any previous copy and is not retried for CATALOG_RETRY_MS.
  const catalogs = new Map();
  const aiStudioSlot = config.upstreamOrder?.find(slot => config.upstreams.get(slot)?.protocol === 'ai-studio') ?? null;

  function fetchCatalog(slot, authTransport, { log, requestId, clientId }) {
    const entry = catalogs.get(slot) ?? {};
    if (entry.pending) return entry.pending;
    entry.pending = authTransport.listModels(slot, { requestId })
      .then(items => {
        if (!Array.isArray(items)) throw Object.assign(new Error('invalid catalog'), { code: 'upstream_unavailable' });
        entry.items = items.filter(item => item && typeof item.slug === 'string' && item.slug);
        entry.at = now();
        entry.failedAt = null;
        return entry.items;
      })
      .catch(err => {
        entry.failedAt = now();
        log?.({
          event: 'dynamic_models_unavailable',
          ...(requestId ? { request_id: requestId } : {}),
          ...(clientId ? { client_id: clientId } : {}),
          upstream: slot,
          code: err?.code ?? 'upstream_unavailable',
        });
        return entry.items ?? null;
      })
      .finally(() => { entry.pending = null; });
    catalogs.set(slot, entry);
    return entry.pending;
  }

  async function catalogFor(slot, authTransport, opts = {}) {
    const entry = catalogs.get(slot);
    const backingOff = entry?.failedAt != null && now() - entry.failedAt < CATALOG_RETRY_MS;
    if (entry?.items) {
      if (now() - entry.at >= CATALOG_TTL_MS && !backingOff) void fetchCatalog(slot, authTransport, opts);
      return entry.items;
    }
    return backingOff ? null : fetchCatalog(slot, authTransport, opts);
  }

  async function listClientModels(clientId, authTransport, { log, requestId } = {}) {
    const entry = clientIndex.get(clientId);
    if (!entry) return [];

    const out = [];
    const seen = new Set();
    const opts = { log, requestId, clientId };

    // Display names (non-standard `name`) for google/ models come from the AI Studio catalog.
    let googleNames = null;
    if (authTransport && aiStudioSlot && entry.staticModels.some(item => item.model.startsWith('google/'))) {
      const catalog = await catalogFor(aiStudioSlot, authTransport, opts);
      googleNames = new Map((catalog ?? []).map(item => [`google/${item.slug}`, item.display_name]));
    }
    const add = (model, ownedBy, name) => {
      if (seen.has(model)) return;
      seen.add(model);
      out.push({
        id: model,
        object: 'model',
        owned_by: ownedBy ?? (model.includes('/') ? model.split('/')[0] : 'llm-bridge'),
        ...(typeof name === 'string' && name.trim() ? { name } : {}),
      });
    };

    for (const rule of entry.client.routes) {
      const upstream = config.upstreams.get(rule.upstream);
      if (rule.kind === 'models') {
        for (const model of rule.models) add(model, undefined, googleNames?.get(model));
        continue;
      }
      // Catalog-backed prefixes list the catalog filtered by the allowlist; others list the allowlist.
      if (upstream.protocol !== 'siwc-responses') {
        for (const model of rule.models ?? []) add(model, undefined, googleNames?.get(model));
        continue;
      }
      if (!authTransport) continue;
      const catalog = await catalogFor(upstream.slot, authTransport, opts);
      if (!catalog) continue;

      for (const item of catalog) {
        let canonical;
        if (rule.stripPrefix) {
          canonical = `${rule.modelPrefix}${item.slug}`;
        } else if (item.slug.startsWith(rule.modelPrefix) && item.slug.length > rule.modelPrefix.length) {
          canonical = item.slug;
        } else {
          continue;
        }
        const resolved = resolve(clientId, canonical);
        if (!resolved || resolved.upstreamSlot !== upstream.slot) continue;
        add(canonical, upstream.vendor, item.display_name);
      }
    }

    return out;
  }

  function policyMatrix(clientFilter = null) {
    const rows = [];
    for (const client of config.clients) {
      if (clientFilter && client.clientId !== clientFilter && client.label !== clientFilter) continue;
      for (const rule of client.routes) {
        const primary = config.upstreams.get(rule.upstream);
        const fb = rule.fallback ? config.upstreams.get(rule.fallback) : null;
        const match = rule.kind === 'models'
          ? rule.models.join(', ')
          : `${rule.models ? rule.models.join(', ') : `${rule.modelPrefix}*`}${rule.stripPrefix ? ' (strip prefix)' : ''}`;
        rows.push({
          client_id: client.clientId,
          label: client.label,
          key_env: client.keyEnv,
          allow_personal: client.allowPersonal,
          search_model: client.searchModel,
          match_type: rule.kind,
          match,
          models: rule.models ? [...rule.models] : null,
          model_prefix: rule.modelPrefix ?? null,
          strip_prefix: rule.stripPrefix === true,
          upstream: primary.slot,
          protocol: primary.protocol,
          visibility: primary.visibility,
          billing_mode: primary.billing.mode,
          pricing: primary.billing.pricing,
          fallback: fb?.slot ?? null,
          fallback_visibility: fb?.visibility ?? null,
        });
      }
    }
    return rows;
  }

  return Object.freeze({
    resolve,
    deniedModelError,
    staticModelsForClient,
    listClientModels,
    policyMatrix,
  });
}
