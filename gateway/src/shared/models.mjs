export const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127})?$/;
export const QUALIFIED_MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export const embeddingModels = Object.freeze({
  'google/gemini-embedding-001': 3072,
  'google/gemini-embedding-2': 3072,
  'google/text-multilingual-embedding-002': 768,
  'google/text-embedding-005': 768,
});

export const geminiTokenLimits = new Map([
  ['google/gemini-embedding-001', 2048],
  ['google/gemini-embedding-2', 8192],
]);

export function supportsEmbedding(protocol, model) {
  if (protocol === 'ai-studio') return geminiTokenLimits.has(model);
  if (protocol === 'ai-platform') return Object.hasOwn(embeddingModels, model) && model !== 'google/gemini-embedding-2';
  return false;
}

// Config diagnostics, policy output and live routing must agree. For unrestricted
// prefixes the concrete model is checked again on every resolution.
export function routeCapabilities(model, primary, backup) {
  if (Object.hasOwn(embeddingModels, model)) {
    if (!supportsEmbedding(primary.protocol, model)) {
      return { fallback: null, warning: 'unsupported_embedding_primary' };
    }
    if (backup && (!supportsEmbedding(backup.protocol, model)
        || (primary.protocol === 'ai-studio' && backup.protocol !== 'ai-studio'))) {
      return { fallback: null, warning: 'unsupported_embedding_fallback' };
    }
  } else if (primary.protocol === 'ai-platform' && !model.startsWith('google/')) {
    return { fallback: null, warning: backup ? 'maas_fallback_ignored' : null };
  } else if (primary.protocol === 'ai-studio' && !model.startsWith('google/')) {
    return { fallback: null, warning: 'unsupported_studio_publisher' };
  }
  return { fallback: backup ?? null };
}
