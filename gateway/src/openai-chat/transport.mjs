import { sanitizeForwardHeaders } from '../shared/auth-transport.mjs';

/**
 * Transport for MaaS models on AI Platform's OpenAI-compatible Chat endpoint, over auth's
 * app.sock. Gemini models use gemini/transport.mjs; MaaS routes have no cross-backend fallback.
 */
export function createMaasChatTransport(authTransport, { routeMatch, requestId, mark, onError }) {
  let activeHandle;
  let stopped = false;

  const stop = () => {
    stopped = true;
    activeHandle?.stop();
  };

  function send({ headers, rawBytes, write }, onResponse) {
    if (stopped) return;
    const cleanHeaders = sanitizeForwardHeaders(headers);
    if (rawBytes !== undefined) cleanHeaders['content-length'] = String(rawBytes.length);
    if (requestId) cleanHeaders['x-request-id'] = requestId;
    activeHandle = authTransport.openEgress(routeMatch.upstreamSlot, '/chat/completions', {
      headers: cleanHeaders,
      write,
      mark,
      onError: err => { if (!stopped) onError(err); },
      onResponse: res => {
        if (stopped) { res.destroy(); return; }
        onResponse(res);
      },
    });
  }

  return { send, stop };
}
