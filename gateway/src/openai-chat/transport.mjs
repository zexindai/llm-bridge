import { ResponsesError } from '../standard/errors.mjs';
import { sanitizeForwardHeaders } from '../shared/auth-transport.mjs';
import { studioSearchRequest } from '../gemini/studio-search.mjs';

const STUDIO_FALLBACK_MODELS = new Set(['google/gemini-4-hydrogen', 'google/gemini-4-neon', 'google/gemini-4-carbon']);

export function studioChatFallbackRequest(chat, search = false) {
  if (!STUDIO_FALLBACK_MODELS.has(chat?.model)) return null;
  const bare = chat.model.slice('google/'.length);
  if (search) return studioSearchRequest(chat, bare);
  // The OpenAI-compatible AI Studio endpoint rejects Vertex embedded web_search_options.
  if (chat.web_search_options != null) return null;
  return {
    path: '/openai/chat/completions',
    body: { ...chat, model: bare },
  };
}

export function primaryGoogleChatTarget(protocol, chat, search = false) {
  if (protocol === 'ai-platform') {
    return { path: '/chat/completions', rewrittenBody: null };
  }
  if (protocol === 'ai-studio') {
    const model = chat?.model;
    const bare = typeof model === 'string' && model.startsWith('google/') ? model.slice('google/'.length) : model;
    if (search) {
      return { path: `/models/${bare}:generateContent`, rewrittenBody: studioSearchRequest(chat, bare).body };
    }
    if (chat?.web_search_options != null) {
      throw new ResponsesError('Embedded web search is only supported on AI Platform chat.', 'tools', 'unsupported_parameter', 400);
    }
    return { path: '/openai/chat/completions', rewrittenBody: { ...chat, model: bare } };
  }
  throw new ResponsesError('Unsupported protocol for Google transport.', null, 'unsupported_protocol', 400);
}

/**
 * Per-request Google chat/responses/search transport routed over auth's app.sock
 * with single-attempt 401/403/429 fallback to an ai-studio slot when permitted.
 */
export function createGoogleChatTransport(authTransport, { routeMatch, requestId, mark, onFallback, onError }) {
  let activeHandle;
  let stopped = false;

  const stop = () => {
    stopped = true;
    activeHandle?.stop();
  };

  function send({ headers, write, rawBytes, chat, search = false }, onResponse) {
    const primary = routeMatch.upstream;
    const fallback = routeMatch.fallback;

    function dispatch(slot, upstreamPath, outgoingHeaders, upload, retry) {
      if (stopped) return;
      activeHandle = authTransport.openEgress(slot, upstreamPath, {
        headers: outgoingHeaders,
        write: upload,
        mark,
        onError: err => { if (!stopped) onError(err); },
        onResponse: res => {
          if (stopped) { res.destroy(); return; }
          const status = res.statusCode;
          if (!retry && fallback && fallback.protocol === 'ai-studio' && [401, 403, 429].includes(status)) {
            let next = null;
            if (primary.protocol === 'ai-platform') {
              next = studioChatFallbackRequest(chat, search);
            } else if (primary.protocol === 'ai-studio') {
              const target = primaryGoogleChatTarget('ai-studio', chat, search);
              next = { path: target.path, body: target.rewrittenBody };
            }
            if (next) {
              const bytes = Buffer.from(JSON.stringify(next.body));
              res.destroy();
              activeHandle?.stop();
              onFallback(status, search ? 'generateContent' : 'chat/completions', fallback.slot);
              dispatch(fallback.slot, next.path, {
                'content-type': 'application/json',
                'content-length': String(bytes.length),
                'accept-encoding': 'identity',
                accept: chat.stream ? 'text/event-stream' : 'application/json',
                ...(requestId ? { 'x-request-id': requestId } : {}),
              }, target => target.end(bytes), true);
              return;
            }
          }
          onResponse(res, retry);
        },
      });
    }

    const initial = primaryGoogleChatTarget(primary.protocol, chat, search);
    if (initial.rewrittenBody !== null) {
      const bytes = Buffer.from(JSON.stringify(initial.rewrittenBody));
      dispatch(primary.slot, initial.path, {
        'content-type': 'application/json',
        'content-length': String(bytes.length),
        'accept-encoding': 'identity',
        accept: chat?.stream ? 'text/event-stream' : 'application/json',
        ...(requestId ? { 'x-request-id': requestId } : {}),
      }, target => target.end(bytes), false);
    } else {
      const cleanHeaders = sanitizeForwardHeaders(headers);
      if (rawBytes !== undefined) cleanHeaders['content-length'] = String(rawBytes.length);
      if (requestId) cleanHeaders['x-request-id'] = requestId;
      dispatch(primary.slot, initial.path, cleanHeaders, write, false);
    }
  }

  return { send, stop };
}
