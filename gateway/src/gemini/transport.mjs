const isGoogleProtocol = protocol => protocol === 'ai-platform' || protocol === 'ai-studio';

export function isGeminiNativeRoute(routeMatch) {
  const protocol = routeMatch?.upstream?.protocol;
  if (protocol === 'ai-studio') return true;
  return protocol === 'ai-platform' && routeMatch.canonicalModel.startsWith('google/');
}

/**
 * Per-request Gemini native transport over auth's app.sock with single-attempt
 * bidirectional fallback (ai-platform <-> ai-studio, ai-studio <-> ai-studio,
 * ai-platform <-> ai-platform) on 401/403/429. Rebuilds the request body for
 * the fallback protocol so foreign thought signatures degrade cleanly.
 */
export function createGeminiTransport(authTransport, { routeMatch, requestId, mark, onFallback, onError }) {
  let activeHandle;
  let stopped = false;

  const bare = routeMatch.canonicalModel.startsWith('google/')
    ? routeMatch.canonicalModel.slice('google/'.length)
    : routeMatch.canonicalModel;

  const stop = () => {
    stopped = true;
    activeHandle?.stop();
  };

  function send({ stream = false, initialBuilt, buildBody }, onResponse) {
    const primary = routeMatch.upstream;
    const fallback = routeMatch.fallback;
    const action = stream ? 'streamGenerateContent' : 'generateContent';
    const upstreamPath = `/models/${bare}:${action}`;

    function dispatch(slot, protocol, built, retry) {
      if (stopped) return;
      const bytes = Buffer.from(JSON.stringify(built.request));
      const headers = {
        'content-type': 'application/json',
        'content-length': String(bytes.length),
        'accept-encoding': 'identity',
        accept: stream ? 'text/event-stream' : 'application/json',
        ...(requestId ? { 'x-request-id': requestId } : {}),
      };
      activeHandle = authTransport.openEgress(slot, upstreamPath, {
        headers,
        write: target => target.end(bytes),
        mark,
        onError: err => { if (!stopped) onError(err); },
        onResponse: res => {
          if (stopped) { res.destroy(); return; }
          const status = res.statusCode;
          if (!retry && fallback && isGoogleProtocol(fallback.protocol) && [401, 403, 429].includes(status)) {
            let nextBuilt;
            try { nextBuilt = buildBody(fallback.protocol); }
            catch (err) {
              res.destroy();
              activeHandle?.stop();
              onError(err);
              return;
            }
            res.destroy();
            activeHandle?.stop();
            onFallback?.(status, action, fallback.slot);
            dispatch(fallback.slot, fallback.protocol, nextBuilt, true);
            return;
          }
          onResponse({ response: res, retry, protocol, built });
        },
      });
    }

    const firstBuilt = initialBuilt ?? buildBody(primary.protocol);
    dispatch(primary.slot, primary.protocol, firstBuilt, false);
  }

  return { send, stop };
}
