import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { object } from '../utils.mjs';

export const CHATGPT_CALL_PREFIX = 'llmb2r_';
const MAX_STATE_BYTES = 256 * 1024;

let cachedSecret;
let cachedKey;
function keyFor(secret) {
  if (secret !== cachedSecret) {
    cachedKey = createHash('sha256').update('llm-bridge-state-v2\0').update(secret).digest();
    cachedSecret = secret;
  }
  return cachedKey;
}

const aad = model => Buffer.from(JSON.stringify([model, 'siwc-responses']));

function sanitizeReasoning(item) {
  if (!object(item) || typeof item.encrypted_content !== 'string' || !item.encrypted_content.length) return null;
  return {
    type: 'reasoning',
    ...(typeof item.id === 'string' && item.id.length ? { id: item.id } : {}),
    ...(Array.isArray(item.summary) ? { summary: item.summary } : {}),
    encrypted_content: item.encrypted_content,
  };
}

export function sealChatGPTReasoningId({ callId, reasoning }, { key, model } = {}) {
  if (!key || !model || typeof callId !== 'string' || !callId.length || !Array.isArray(reasoning) || !reasoning.length) {
    return callId;
  }
  const items = reasoning.map(sanitizeReasoning).filter(Boolean);
  if (!items.length) return callId;
  const plaintext = Buffer.from(JSON.stringify({ v: 2, kind: 'siwc_reasoning', id: callId, reasoning: items }), 'utf8');
  if (plaintext.length > MAX_STATE_BYTES) return callId;

  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFor(key), nonce);
  cipher.setAAD(aad(model));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const token = Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64url');
  return CHATGPT_CALL_PREFIX + Buffer.from(JSON.stringify([callId, token]), 'utf8').toString('base64url');
}

export function openChatGPTReasoningId(value, { key, model } = {}) {
  if (typeof value !== 'string' || !value.startsWith(CHATGPT_CALL_PREFIX)) {
    return { callId: value, reasoning: null };
  }
  try {
    if (value.length > MAX_STATE_BYTES * 2) return { callId: value, reasoning: null };
    const decoded = JSON.parse(Buffer.from(value.slice(CHATGPT_CALL_PREFIX.length), 'base64url').toString('utf8'));
    if (!Array.isArray(decoded) || decoded.length !== 2) return { callId: value, reasoning: null };
    const [rawCallId, token] = decoded;
    if (typeof rawCallId !== 'string' || !rawCallId.length || typeof token !== 'string' || !token.length) {
      return { callId: value, reasoning: null };
    }
    if (!key || !model) return { callId: rawCallId, reasoning: null };
    let parsed;
    try {
      const packed = Buffer.from(token, 'base64url');
      if (packed.length < 29 || packed.length > MAX_STATE_BYTES + 28) return { callId: rawCallId, reasoning: null };
      const decipher = createDecipheriv('aes-256-gcm', keyFor(key), packed.subarray(0, 12));
      decipher.setAuthTag(packed.subarray(12, 28));
      decipher.setAAD(aad(model));
      const plaintext = Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString('utf8');
      parsed = JSON.parse(plaintext);
    } catch {
      return { callId: rawCallId, reasoning: null };
    }
    if (object(parsed) && parsed.v === 2 && parsed.kind === 'siwc_reasoning'
      && parsed.id === rawCallId && Array.isArray(parsed.reasoning)) {
      const items = parsed.reasoning.map(sanitizeReasoning).filter(Boolean);
      return { callId: rawCallId, reasoning: items.length ? items : null };
    }
    return { callId: rawCallId, reasoning: null };
  } catch {
    return { callId: value, reasoning: null };
  }
}
