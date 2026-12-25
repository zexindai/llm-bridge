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
export async function sendGemini({ postJSON, onFallback }, routeMatch, stream, initialBuilt, buildBody) {
  const { canonicalModel, upstream, fallback } = routeMatch;
  const bare = canonicalModel.replace(/^google\//, '');
  const action = stream ? 'streamGenerateContent' : 'generateContent';
  const path = `/models/${bare}:${action}`;
  const response = await postJSON(upstream.slot, path, initialBuilt.request, stream);
  const status = response.statusCode;
  if (!fallback || !isGoogleProtocol(fallback.protocol) || ![401, 403, 429].includes(status)) {
    return { response, protocol: upstream.protocol, built: initialBuilt };
  }
  response.destroy();
  const built = buildBody(fallback.protocol);
  onFallback({ from: upstream.slot, to: fallback.slot, status, action });
  return {
    response: await postJSON(fallback.slot, path, built.request, stream),
    protocol: fallback.protocol,
    built,
  };
}
