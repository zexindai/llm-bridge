import { embeddingModels } from '../../shared/models.mjs';

// GET /v1/codex/models mirrors Codex's own backend model catalog protocol (DESIGN §13).
export const catalogPath = '/v1/codex/models';

export function catalogQueryAllowed(url) {
  const params = new URL(url, 'http://bridge.invalid').searchParams;
  const versions = params.getAll('client_version');
  return [...params.keys()].every(name => name === 'client_version')
    && versions.length <= 1
    && versions.every(value => value.length <= 64 && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value));
}

// The configured catalog, filtered to models this client can route.
export async function catalogForClient({ policy, config, client, authTransport, log, requestId }) {
  const models = await policy.listClientModels(client.clientId, authTransport, { log, requestId });
  const visible = new Set(models.map(item => item.id));
  return {
    models: config.codexModels.models.filter(model => visible.has(model.slug)
      && !Object.hasOwn(embeddingModels, model.slug)
      && Boolean(policy.resolve(client.clientId, model.slug))),
  };
}
