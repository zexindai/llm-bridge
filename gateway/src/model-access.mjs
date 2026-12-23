import { promisify } from 'node:util';
import { gunzip, inflate, brotliDecompress } from 'node:zlib';
import { BODY_LIMIT, readBody, parseJSON } from './shared/body.mjs';
import { ResponsesError } from './standard/errors.mjs';

const decoders = new Map([
  ['gzip', promisify(gunzip)], ['deflate', promisify(inflate)], ['br', promisify(brotliDecompress)],
]);

export function assertModelAllowed(model, allowedModels) {
  if (!allowedModels) return;
  if (typeof model !== 'string' || !model.length) throw new ResponsesError('model is required.', 'model');
  if (!allowedModels.has(model)) throw new ResponsesError('This Bridge key cannot access the requested model.', 'model', 'model_not_allowed', 403);
}

/**
 * Return true when a JSON text that already parsed as an object repeats a top-level key.
 * JSON.parse keeps the last duplicate, but the original bytes are forwarded unchanged,
 * so an upstream that keeps the first one could see a different `model` than the one authorized.
 */
export function hasDuplicateTopLevelKey(text) {
  const seen = new Set();
  let depth = 0;
  let expectKey = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x22) { // "
      let end = i + 1;
      for (;;) {
        end = text.indexOf('"', end);
        let slashes = 0;
        while (text.charCodeAt(end - 1 - slashes) === 0x5c) slashes++;
        if (slashes % 2 === 0) break;
        end++;
      }
      if (depth === 1 && expectKey) {
        const key = JSON.parse(text.slice(i, end + 1));
        if (seen.has(key)) return true;
        seen.add(key);
        expectKey = false;
      }
      i = end;
    } else if (c === 0x7b || c === 0x5b) { // { [
      depth++;
      if (depth === 1) expectKey = c === 0x7b;
    } else if (c === 0x7d || c === 0x5d) { // } ]
      depth--;
    } else if (c === 0x2c && depth === 1) { // ,
      expectKey = true;
    }
  }
  return false;
}

// Restricted Chat requests must be checked before any bytes reach Google.
// Inspect a bounded decoded copy, then forward the original bytes and headers.
export async function readAuthorizedChatBody(req, allowedModels, onModel = () => {}) {
  const type = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (type && type !== 'application/json') throw new ResponsesError('Content-Type must be application/json.', null, 'unsupported_media_type', 415);
  const encoding = (req.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
  const decode = decoders.get(encoding);
  if (encoding !== 'identity' && !decode) throw new ResponsesError('Unsupported request encoding.', null, 'unsupported_encoding', 415);
  const bytes = await readBody(req);
  let decoded = bytes;
  if (decode) {
    try { decoded = await decode(bytes, { maxOutputLength: BODY_LIMIT }); }
    catch (err) {
      if (err.code === 'ERR_BUFFER_TOO_LARGE') throw new ResponsesError('Request JSON body exceeds the 64 MiB limit.', null, 'body_too_large', 413);
      throw new ResponsesError('Invalid compressed JSON request.', null, 'invalid_json');
    }
  }
  const text = decoded.toString('utf8');
  const chat = parseJSON(text);
  if (chat !== null && typeof chat === 'object' && !Array.isArray(chat) && hasDuplicateTopLevelKey(text)) {
    throw new ResponsesError('Request JSON must not repeat top-level keys.', null, 'duplicate_json_key');
  }
  onModel(chat?.model);
  assertModelAllowed(chat?.model, allowedModels);
  return { bytes, chat };
}
