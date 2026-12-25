// Upstream model catalogs (ChatGPT subscription, AI Studio), fetched through auth.
// Each catalog is kept for CATALOG_TTL_MS. After that the stale copy is served while one
// background refresh runs. A failed fetch keeps any previous copy and is not retried for
// CATALOG_RETRY_MS.
export const CATALOG_TTL_MS = 60 * 60_000;
export const CATALOG_RETRY_MS = 5 * 60_000;

export function createCatalogs({ now = Date.now } = {}) {
  const catalogs = new Map();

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

  // Items ({ slug, display_name }) for an upstream slot, or null when none could be fetched.
  async function catalogFor(slot, authTransport, opts = {}) {
    const entry = catalogs.get(slot);
    const backingOff = entry?.failedAt != null && now() - entry.failedAt < CATALOG_RETRY_MS;
    if (entry?.items) {
      if (now() - entry.at >= CATALOG_TTL_MS && !backingOff) void fetchCatalog(slot, authTransport, opts);
      return entry.items;
    }
    return backingOff ? null : fetchCatalog(slot, authTransport, opts);
  }

  return Object.freeze({ catalogFor });
}
