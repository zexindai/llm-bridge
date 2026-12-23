// Legacy v1 call-id format (gcp_call_ wrapping sealed gcp1_ state). v2 only unwraps the
// original call id; seal and wrap remain to build legacy fixtures in tests.
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { ResponsesError } from '../standard/errors.mjs';

const prefix = 'gcp1_';
const limit = 64 * 1024;
let cachedSecret;
let cachedKey;
function keyFor(secret) {
  if (secret !== cachedSecret) {
    cachedKey = createHash('sha256').update('gcp-bridge-provider-state-v1\0').update(secret).digest();
    cachedSecret = secret;
  }
  return cachedKey;
}
const aad = ({ model, callId, name }) => Buffer.from(JSON.stringify([model, callId, name]));

// Keep only the provider extension in authenticated opaque state, without server storage.
export function sealProviderState(extra, context) {
  if (!context?.key || !extra) return undefined;
  const plaintext = Buffer.from(JSON.stringify(extra));
  if (plaintext.length > limit) throw new ResponsesError('Upstream provider state is too large.', null, 'upstream_protocol_error', 502);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFor(context.key), nonce);
  cipher.setAAD(aad(context));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return prefix + Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

const callPrefix = 'gcp_call_';
export function providerCallId(callId, encryptedContent) {
  return encryptedContent ? callPrefix + Buffer.from(JSON.stringify([callId, encryptedContent])).toString('base64url') : callId;
}

// Return the upstream call id carried inside a provider call id, or the value unchanged.
export function unwrapProviderCallId(value) {
  if (typeof value !== 'string' || !value.startsWith(callPrefix) || value.length > limit * 4) return value;
  try {
    const [callId] = JSON.parse(Buffer.from(value.slice(callPrefix.length), 'base64url').toString('utf8'));
    return typeof callId === 'string' && callId.length ? callId : value;
  } catch {
    return value;
  }
}
