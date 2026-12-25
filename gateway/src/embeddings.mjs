import { checkUpstreamHeaders } from './shared/upstream.mjs';
import { retryAfter } from './shared/upstream-error.mjs';
import { parseJSON, readBody } from './shared/body.mjs';
import { ResponsesError } from './standard/errors.mjs';
import { json, object, redact } from './utils.mjs';

export const embeddingModels = Object.freeze({
  'google/gemini-embedding-001': 3072,
  'google/gemini-embedding-2': 3072,
  'google/text-multilingual-embedding-002': 768,
  'google/text-embedding-005': 768,
});

const geminiTokenLimits = new Map([
  ['google/gemini-embedding-001', 2048],
  ['google/gemini-embedding-2', 8192],
]);

export function supportsModel(protocol, model) {
  if (protocol === 'ai-studio') return geminiTokenLimits.has(model);
  if (protocol === 'ai-platform') return Object.hasOwn(embeddingModels, model) && model !== 'google/gemini-embedding-2';
  return false;
}

export function toEmbeddingRequest(body, setModel = () => {}) {
  if (!object(body)) throw new ResponsesError('Request body must be an object.');
  if (typeof body.model !== 'string' || !body.model) throw new ResponsesError('model is required.', 'model');
  const model = body.model.includes('/') ? body.model : `google/${body.model}`;
  setModel(model);
  if (!Object.hasOwn(embeddingModels, model)) throw new ResponsesError('Unsupported embedding model.', 'model');
  for (const field of Object.keys(body)) {
    if (!['model', 'input', 'dimensions', 'encoding_format', 'user'].includes(field)) {
      throw new ResponsesError('Unsupported embedding request field.', field);
    }
  }
  const inputs = typeof body.input === 'string' ? [body.input] : body.input;
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 32
      || inputs.some(value => typeof value !== 'string' || !value.trim())) {
    throw new ResponsesError('input must be a nonempty string or an array of 1–32 nonempty strings; token arrays are not supported.', 'input');
  }
  if (body.dimensions !== undefined && (!Number.isInteger(body.dimensions) || body.dimensions < 1 || body.dimensions > embeddingModels[model])) {
    throw new ResponsesError(`dimensions must be an integer from 1 to ${embeddingModels[model]}.`, 'dimensions');
  }
  const encoding = body.encoding_format ?? 'float';
  if (!['float', 'base64'].includes(encoding)) throw new ResponsesError('encoding_format must be float or base64.', 'encoding_format');
  if (body.user !== undefined && typeof body.user !== 'string') throw new ResponsesError('user must be a string.', 'user');
  return { model, inputs, dimensions: body.dimensions, encoding };
}

export async function relayEmbeddings(req, res, config, context) {
  const { client, policy, signal, postJSON, setModel, setUsage, setFault, mark, onFallback } = context;
  let slotTokens = 0;
  let inputTokens = 0;
  try {
    const type = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (type && type !== 'application/json') {
      throw new ResponsesError('Content-Type must be application/json.', null, 'unsupported_media_type', 415);
    }
    if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') {
      throw new ResponsesError('The embedding endpoint requires an uncompressed JSON request.', null, 'unsupported_encoding', 415);
    }
    const { model, inputs, dimensions, encoding } = toEmbeddingRequest(parseJSON(await readBody(req)), setModel);
    if (signal.aborted) return;

    const routeMatch = policy.resolve(client.clientId, model);
    if (!routeMatch) throw policy.deniedModelError(client.clientId, model);
    if (!supportsModel(routeMatch.upstream.protocol, model)) {
      throw new ResponsesError('Embedding model unavailable on the assigned upstream.', 'model', 'model_not_allowed', 403);
    }

    let currentSlot = routeMatch.upstreamSlot;
    let currentProtocol = routeMatch.upstream.protocol;
    let fallback = routeMatch.fallback;
    const switchSlot = (status, action) => {
      onFallback({ from: currentSlot, to: fallback.slot, status, action });
      currentSlot = fallback.slot;
      currentProtocol = fallback.protocol;
      fallback = null;
      slotTokens = 0;
    };

    const bare = model.slice('google/'.length);

    const post = async (action, payload) => {
      if (signal.aborted) throw new Error('Client disconnected');
      const upstreamPath = currentProtocol === 'ai-studio'
        ? `/models/${bare}:${action}`
        : `/embeddings/models/${bare}:${action}`;
      const response = await postJSON(currentSlot, upstreamPath, payload);
      signal.throwIfAborted();
      const status = response.statusCode;
      const connection = checkUpstreamHeaders(response);
      const responseBytes = await readBody(response, { upstream: true, onFirstChunk: () => mark('upstream_first_chunk') });
      signal.throwIfAborted();
      if (fallback && currentProtocol === fallback.protocol && supportsModel(fallback.protocol, model)
          && [401, 403, 429].includes(status)) {
        switchSlot(status, action);
        return post(action, payload);
      }

      if (status >= 400) {
        let message = 'Upstream rejected the embedding request.';
        try {
          const parsedErr = parseJSON(responseBytes, true);
          const msg = parsedErr?.error?.message ?? parsedErr?.message;
          if (typeof msg === 'string') message = redact(msg, ...(config.bridgeApiKeys ?? [])).slice(0, 2048);
        } catch { /* Do not forward arbitrary upstream error bodies. */ }
        const err = new ResponsesError(message, null, 'upstream_error', status);
        err.retryAfter = retryAfter(response, connection);
        throw err;
      }

      return parseJSON(responseBytes, true);
    };

    const data = [];
    const output = dimensions === undefined ? {} : { outputDimensionality: dimensions };

    const postStudioPair = async text => {
      const content = { parts: [{ text }] };
      const count = (await post('countTokens', { contents: [content] }))?.totalTokens;
      if (!Number.isSafeInteger(count) || count < 0) {
        throw new ResponsesError('Invalid upstream token count.', null, 'upstream_protocol_error', 502);
      }
      if (count > geminiTokenLimits.get(model)) {
        throw new ResponsesError('Input exceeds the embedding model token limit.', 'input');
      }
      const parsed = await post('embedContent', { content, ...output });
      return {
        tokens: parsed?.usageMetadata?.promptTokenCount ?? (parsed?.embedding ? count : undefined),
        values: parsed?.embedding?.values,
      };
    };

    const postPlatformPredict = async text => {
      const parsed = await post('predict', { instances: [{ content: text }], parameters: { autoTruncate: false, ...output } });
      const prediction = parsed?.predictions?.[0]?.embeddings;
      return {
        tokens: prediction?.statistics?.token_count,
        values: (Array.isArray(parsed?.predictions) && parsed.predictions.length === 1 && prediction?.statistics?.truncated !== true)
          ? prediction?.values
          : undefined,
      };
    };

    for (const text of inputs) {
      let result;
      if (currentProtocol === 'ai-studio') {
        result = await postStudioPair(text);
      } else {
        try {
          result = await postPlatformPredict(text);
        } catch (err) {
          if (!signal.aborted && err instanceof ResponsesError && err.code === 'upstream_error'
              && [401, 403, 429].includes(err.status) && fallback && supportsModel(fallback.protocol, model)) {
            switchSlot(err.status, 'embedContent');
            result = await postStudioPair(text);
          } else {
            throw err;
          }
        }
      }

      const { tokens, values } = result;
      if (!Number.isSafeInteger(tokens) || tokens < 0) {
        throw new ResponsesError('Upstream omitted embedding token usage.', null, 'upstream_protocol_error', 502);
      }
      inputTokens += tokens;
      slotTokens += tokens;
      setUsage({ prompt_tokens: slotTokens, completion_tokens: 0, total_tokens: slotTokens });
      if (!Array.isArray(values) || values.length !== (dimensions ?? embeddingModels[model])
          || values.some(value => typeof value !== 'number' || !Number.isFinite(value) || !Number.isFinite(Math.fround(value)))) {
        throw new ResponsesError('Upstream returned an invalid embedding.', null, 'upstream_protocol_error', 502);
      }
      let embedding = values;
      if (encoding === 'base64') {
        const buffer = Buffer.alloc(values.length * 4);
        values.forEach((value, index) => buffer.writeFloatLE(value, index * 4));
        embedding = buffer.toString('base64');
      }
      data.push({ object: 'embedding', index: data.length, embedding });
    }

    if (signal.aborted) return;
    json(res, 200, { object: 'list', model, data, usage: { prompt_tokens: inputTokens, total_tokens: inputTokens } });
  } catch (err) {
    if (signal.aborted) return;
    const known = err instanceof ResponsesError;
    const status = known ? err.status : 502;
    const code = known ? err.code : 'upstream_network_error';
    setFault(code);
    if (known && err.retryAfter) res.setHeader('retry-after', err.retryAfter);
    req.resume();
    if (res.headersSent) res.destroy();
    else json(res, status, { error: { message: known ? err.message : 'Unable to reach upstream.',
      type: status >= 500 ? 'api_connection_error' : 'invalid_request_error', code, param: known ? err.param : null } });
  }
}
