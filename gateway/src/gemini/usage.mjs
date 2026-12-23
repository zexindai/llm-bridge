import { object } from '../utils.mjs';

const isCount = value => Number.isSafeInteger(value) && value >= 0;
const count = value => isCount(value) ? value : 0;

// Normalize Gemini usageMetadata into standard OpenAI Responses usage fields (§10.4).
// output_tokens already includes reasoning_tokens so UsageStore's gap stays 0 (no double-count).
export function geminiUsage(meta) {
  if (!object(meta)) return null;
  const reported = [
    meta.promptTokenCount,
    meta.toolUsePromptTokenCount,
    meta.candidatesTokenCount,
    meta.thoughtsTokenCount,
    meta.totalTokenCount,
  ];
  if (!reported.some(isCount)) return null;
  const input_tokens = count(meta.promptTokenCount) + count(meta.toolUsePromptTokenCount);
  const cached_tokens = count(meta.cachedContentTokenCount);
  const reasoning_tokens = count(meta.thoughtsTokenCount);
  const output_tokens = count(meta.candidatesTokenCount) + reasoning_tokens;
  const total_tokens = isCount(meta.totalTokenCount)
    ? Math.max(meta.totalTokenCount, input_tokens + output_tokens)
    : input_tokens + output_tokens;
  return {
    input_tokens,
    input_tokens_details: { cached_tokens },
    output_tokens,
    output_tokens_details: { reasoning_tokens },
    total_tokens,
  };
}

export function geminiChatUsage(meta) {
  const u = geminiUsage(meta);
  if (!u) return null;
  return {
    prompt_tokens: u.input_tokens,
    completion_tokens: u.output_tokens,
    total_tokens: u.total_tokens,
    prompt_tokens_details: { cached_tokens: u.input_tokens_details.cached_tokens },
    completion_tokens_details: { reasoning_tokens: u.output_tokens_details.reasoning_tokens },
  };
}
