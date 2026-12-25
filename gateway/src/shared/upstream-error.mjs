import { readBody } from './body.mjs';
import { normalizeUpstreamError } from '../standard/errors.mjs';
import { json, redact } from '../utils.mjs';

export function retryAfter(response, connectionNames) {
  if (!connectionNames.includes('retry-after')) return response.headers['retry-after'];
}

// Only a final error is allowed to set downstream headers.
export async function sendUpstreamError(response, res, connectionNames, keys, context, usageFromMetadata) {
  const { mark, signal, setUsage } = context;
  const bytes = await readBody(response, { upstream: true, onFirstChunk: () => mark('upstream_first_chunk') });
  if (signal.aborted) return;
  let parsed;
  try {
    parsed = JSON.parse(redact(bytes.toString('utf8'), ...keys));
  } catch { /* Do not forward arbitrary upstream error bodies. */ }
  setUsage(usageFromMetadata?.(parsed?.usageMetadata) ?? parsed?.usage);
  const retry = retryAfter(response, connectionNames);
  if (retry) res.setHeader('retry-after', retry);
  json(res, response.statusCode, { error: normalizeUpstreamError(parsed, response.statusCode) });
}
