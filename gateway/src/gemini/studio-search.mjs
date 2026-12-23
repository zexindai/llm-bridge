// Build AI Studio native :generateContent request (credentials injected in auth container).
export function studioSearchRequest(chat, bareModel) {
  const [system, user] = chat.messages;
  return {
    path: `/models/${bareModel}:generateContent`,
    body: {
      systemInstruction: { parts: [{ text: system.content }] },
      contents: [{ role: 'user', parts: [{ text: user.content }] }],
      tools: [{ googleSearch: {} }],
      generationConfig: { maxOutputTokens: chat.max_tokens, thinkingConfig: { thinkingLevel: 'LOW' } },
    },
  };
}

export function studioSearchCompletion(value) {
  const candidate = value?.candidates?.[0];
  const parts = candidate?.content?.parts;
  const content = Array.isArray(parts)
    ? parts.filter(part => !part?.thought && typeof part?.text === 'string').map(part => part.text).join('') : '';
  const metadata = candidate?.groundingMetadata;
  const chunks = metadata?.groundingChunks;
  const annotations = Array.isArray(chunks) ? chunks.filter(chunk => chunk?.web).map(({ web }) => ({
    type: 'url_citation', url: web.uri, title: web.title, start_index: 0, end_index: content.length,
  })) : [];
  const message = { content, annotations,
    extra_properties: { google: { web_search_queries: metadata?.webSearchQueries } } };
  const tokens = value?.usageMetadata;
  const usage = tokens && {
    prompt_tokens: tokens.promptTokenCount ?? 0,
    prompt_tokens_details: { cached_tokens: tokens.cachedContentTokenCount ?? 0 },
    completion_tokens: (tokens.candidatesTokenCount ?? 0) + (tokens.thoughtsTokenCount ?? 0),
    completion_tokens_details: { reasoning_tokens: tokens.thoughtsTokenCount ?? 0 },
    total_tokens: tokens.totalTokenCount,
  };
  const reason = candidate?.finishReason;
  const finish_reason = reason === 'STOP' ? 'stop' : reason === 'MAX_TOKENS' ? 'length' : null;
  return { choices: [{ index: 0, finish_reason, message }], usage };
}
