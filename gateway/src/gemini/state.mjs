import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { unwrapProviderCallId } from '../shared/provider-state.mjs';
import { object } from '../utils.mjs';

export const SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';
export const STATE_PREFIX = 'llmb2_';
export const CHAT_CALL_PREFIX = 'llmb2c_';
export const MAX_TURN_STATE_BYTES = 256 * 1024;
const CHAT_CALL_LIMIT = 64 * 1024;

let cachedSecret;
let cachedKey;
function keyFor(secret) {
  if (secret !== cachedSecret) {
    cachedKey = createHash('sha256').update('llm-bridge-state-v2\0').update(secret).digest();
    cachedSecret = secret;
  }
  return cachedKey;
}

const aad = (model, protocol) => Buffer.from(JSON.stringify([model, protocol]));

function stripToolResponses(parts) {
  return parts.map(part => {
    if (!object(part) || !object(part.toolResponse)) return part;
    const { response: _dropped, ...restToolResponse } = part.toolResponse;
    return { ...part, toolResponse: restToolResponse };
  });
}

function isValidPayload(parsed) {
  if (!object(parsed) || parsed.v !== 2) return false;
  if (parsed.pos === 'before' && parsed.kind === 'function_call') {
    return typeof parsed.id === 'string' && parsed.id.length > 0
      && typeof parsed.name === 'string' && parsed.name.length > 0
      && typeof parsed.sig === 'string' && parsed.sig.length > 0
      && (parsed.uid === undefined || typeof parsed.uid === 'string');
  }
  if (parsed.pos === 'after' && parsed.kind === 'message') {
    return Array.isArray(parsed.segments) && parsed.segments.length > 0
      && parsed.segments.every(seg => object(seg)
        && Number.isSafeInteger(seg.len) && seg.len >= 0
        && (seg.sig === undefined || (typeof seg.sig === 'string' && seg.sig.length > 0)));
  }
  if (parsed.pos === 'after' && (parsed.kind === 'web_search_call' || parsed.kind === 'code_interpreter_call')) {
    return Array.isArray(parsed.parts)
      && (parsed.itemId === undefined || typeof parsed.itemId === 'string');
  }
  return false;
}

export function createStateSealer({ key, model, protocol, limit = MAX_TURN_STATE_BYTES }) {
  let usedBytes = 0;
  return payload => {
    if (!key || !model || !protocol || !object(payload)) return undefined;
    let buf = Buffer.from(JSON.stringify(payload), 'utf8');
    if (usedBytes + buf.length > limit && payload.kind === 'web_search_call' && Array.isArray(payload.parts)) {
      buf = Buffer.from(JSON.stringify({ ...payload, parts: stripToolResponses(payload.parts) }), 'utf8');
    }
    if (usedBytes + buf.length > limit) return undefined;
    usedBytes += buf.length;
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', keyFor(key), nonce);
    cipher.setAAD(aad(model, protocol));
    const ciphertext = Buffer.concat([cipher.update(buf), cipher.final()]);
    return STATE_PREFIX + Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64url');
  };
}

export function openTurnState(value, { key, model, protocol, limit = MAX_TURN_STATE_BYTES } = {}) {
  try {
    if (!key || !model || !protocol || typeof value !== 'string'
      || !value.startsWith(STATE_PREFIX) || value.length > (limit + 28) * 2) {
      return null;
    }
    const packed = Buffer.from(value.slice(STATE_PREFIX.length), 'base64url');
    if (packed.length < 29 || packed.length > limit + 28) return null;
    const decipher = createDecipheriv('aes-256-gcm', keyFor(key), packed.subarray(0, 12));
    decipher.setAuthTag(packed.subarray(12, 28));
    decipher.setAAD(aad(model, protocol));
    const plaintext = Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plaintext);
    return isValidPayload(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function unwrapLegacyCallId(callId) {
  return unwrapProviderCallId(callId);
}

function sealWithAAD(buf, key, model, protocol) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFor(key), nonce);
  cipher.setAAD(aad(model, protocol));
  const ciphertext = Buffer.concat([cipher.update(buf), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

function openWithAAD(token, key, model, protocol, limit) {
  const packed = Buffer.from(token, 'base64url');
  if (packed.length < 29 || packed.length > limit + 28) return null;
  const decipher = createDecipheriv('aes-256-gcm', keyFor(key), packed.subarray(0, 12));
  decipher.setAuthTag(packed.subarray(12, 28));
  decipher.setAAD(aad(model, protocol));
  const plaintext = Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString('utf8');
  return JSON.parse(plaintext);
}

export function sealChatToolId({ callId, upstreamId, name, sig }, { key, model, protocol, limit = CHAT_CALL_LIMIT } = {}) {
  if (!sig || !key || !model || !protocol
    || typeof callId !== 'string' || !callId.length
    || typeof name !== 'string' || !name.length) {
    return callId;
  }
  const buf = Buffer.from(JSON.stringify({
    v: 2,
    kind: 'chat_call',
    id: callId,
    ...(upstreamId !== undefined ? { uid: upstreamId } : {}),
    name,
    sig,
  }), 'utf8');
  if (buf.length > limit) return callId;
  const token = sealWithAAD(buf, key, model, protocol);
  const packed = CHAT_CALL_PREFIX + Buffer.from(JSON.stringify([callId, token]), 'utf8').toString('base64url');
  return packed.length > limit * 2 ? callId : packed;
}

export function openChatToolId(value, { key, model, protocol, name, limit = CHAT_CALL_LIMIT } = {}) {
  if (typeof value !== 'string') return { callId: value, matched: false };
  if (!value.startsWith(CHAT_CALL_PREFIX)) {
    return { callId: unwrapLegacyCallId(value), matched: false };
  }
  try {
    if (value.length > limit * 2) return { callId: value, matched: false };
    const decoded = JSON.parse(Buffer.from(value.slice(CHAT_CALL_PREFIX.length), 'base64url').toString('utf8'));
    if (!Array.isArray(decoded) || decoded.length !== 2) return { callId: value, matched: false };
    const [rawCallId, token] = decoded;
    if (typeof rawCallId !== 'string' || !rawCallId.length || typeof token !== 'string' || !token.length) {
      return { callId: value, matched: false };
    }
    if (!key || !model || !protocol) return { callId: rawCallId, matched: false };
    let parsed;
    try { parsed = openWithAAD(token, key, model, protocol, limit); }
    catch { return { callId: rawCallId, matched: false }; }
    if (object(parsed) && parsed.v === 2 && parsed.kind === 'chat_call'
      && parsed.id === rawCallId && parsed.name === name
      && typeof parsed.sig === 'string' && parsed.sig.length > 0
      && (parsed.uid === undefined || typeof parsed.uid === 'string')) {
      return { callId: parsed.uid, sig: parsed.sig, matched: true };
    }
    return { callId: rawCallId, matched: false };
  } catch {
    return { callId: value, matched: false };
  }
}
