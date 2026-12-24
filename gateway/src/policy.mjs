
import { latestPerFamily } from './model-families.mjs';
import { ResponsesError } from './standard/errors.mjs';

const CATALOG_TTL_MS = 5 * 60_000;
const SAFE_REQUESTED_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127})?$/;

/**
 * Create the runtime routing and visibility policy engine from validated gateway config.
 */
export function createPolicy(config) {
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
        rule,
      });
    }
    return null;
  }

  // The error for a model this client cannot use, listing what the key can request instead.
  function deniedModelError(clientId, requestedModel) {
    const entry = clientIndex.get(clientId);
    const available = entry
      ? [...entry.staticModels.map(item => item.model), ...entry.prefixes.flatMap(({ rule, upstream }) => {
        if (rule.models) return rule.models;
        const catalog = rule.latestPerFamily ? cachedCatalog(upstream.slot) : null;
        return catalog ? catalogModelsFor(clientId, rule, upstream.slot, catalog) : [`${rule.modelPrefix}*`];
      })]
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

  // Upstream model catalogs (ChatGPT subscription), shared across requests for CATALOG_TTL_MS.
  const catalogs = new Map();

  function cachedCatalog(slot) {
    const entry = catalogs.get(slot);
    return entry?.models && Date.now() - entry.at < CATALOG_TTL_MS ? entry.models : null;
  }

  function catalogFor(slot, authTransport, { log, requestId, clientId } = {}) {
    const cached = cachedCatalog(slot);
    if (cached) return Promise.resolve(cached);
    const pending = catalogs.get(slot)?.pending;
    if (pending) return pending;
    const promise = authTransport.listModels(slot, { requestId })
      .then(catalog => {
        if (!Array.isArray(catalog)) throw Object.assign(new Error('invalid catalog'), { code: 'upstream_unavailable' });
        const models = catalog.filter(item => item && typeof item.slug === 'string' && item.slug).map(item => item.slug);
        catalogs.set(slot, { at: Date.now(), models });
        return models;
      })
      .catch(err => {
        catalogs.delete(slot);
        log?.({
          event: 'dynamic_models_unavailable',
          ...(requestId ? { request_id: requestId } : {}),
          ...(clientId ? { client_id: clientId } : {}),
          upstream: slot,
          code: err?.code ?? 'upstream_unavailable',
        });
        return null;
      });
    catalogs.set(slot, { pending: promise });
    return promise;
  }

  // Canonical IDs a catalog-backed prefix rule allows: catalog entries under the prefix,
  // narrowed by its models allowlist or reduced to the newest of each family.
  function catalogModelsFor(clientId, rule, slot, catalog) {
    const ids = [];
    for (const slug of catalog) {
      let canonical;
      if (rule.stripPrefix) canonical = `${rule.modelPrefix}${slug}`;
      else if (slug.startsWith(rule.modelPrefix) && slug.length > rule.modelPrefix.length) canonical = slug;
      else continue;
      const resolved = resolve(clientId, canonical);
      if (resolved && resolved.upstreamSlot === slot && !ids.includes(canonical)) ids.push(canonical);
    }
    return rule.latestPerFamily ? latestPerFamily(ids) : ids;
  }

  // Reject a resolved model that a latest_per_family rule leaves out. Without a catalog the
  // request passes; auth still checks the model against the subscription.
  async function authorizeModel(clientId, routeMatch, authTransport, opts = {}) {
    if (!routeMatch?.rule?.latestPerFamily || !authTransport) return;
    const catalog = await catalogFor(routeMatch.upstreamSlot, authTransport, { ...opts, clientId });
    if (!catalog) return;
    if (!catalogModelsFor(clientId, routeMatch.rule, routeMatch.upstreamSlot, catalog).includes(routeMatch.canonicalModel)) {
      throw deniedModelError(clientId, routeMatch.canonicalModel);
    }
  }

  async function listClientModels(clientId, authTransport, { log, requestId } = {}) {
    const entry = clientIndex.get(clientId);
    if (!entry) return [];

    const out = [];
    const seen = new Set();
    const add = (model, ownedBy) => {
      if (seen.has(model)) return;
      seen.add(model);
      out.push({ id: model, object: 'model', owned_by: ownedBy ?? (model.includes('/') ? model.split('/')[0] : 'llm-bridge') });
    };

    for (const rule of entry.client.routes) {
      const upstream = config.upstreams.get(rule.upstream);
      if (rule.kind === 'models') {
        for (const model of rule.models) add(model);
        continue;
      }
      // Catalog-backed prefixes list the catalog (narrowed per rule); others list their allowlist.
      if (upstream.protocol !== 'siwc-responses') {
        for (const model of rule.models ?? []) add(model);
        continue;
      }
      if (!authTransport) continue;
      const catalog = await catalogFor(upstream.slot, authTransport, { log, requestId, clientId });
      if (!catalog) continue;
      for (const model of catalogModelsFor(clientId, rule, upstream.slot, catalog)) add(model, upstream.vendor);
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
          : `${rule.models ? rule.models.join(', ') : `${rule.modelPrefix}*`}${rule.stripPrefix ? ' (strip prefix)' : ''}${rule.latestPerFamily ? ' (latest per family)' : ''}`;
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
    authorizeModel,
    deniedModelError,
    staticModelsForClient,
    listClientModels,
    policyMatrix,
  });
}
