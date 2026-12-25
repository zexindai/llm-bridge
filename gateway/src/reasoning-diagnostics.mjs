import { QUALIFIED_MODEL_ID_RE } from './shared/models.mjs';

const LIMIT = 1024 * 1024;
const levels = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto', 'default']);
const own = (value, key) => value !== null && typeof value === 'object' && Object.hasOwn(value, key);
const level = value => typeof value === 'string' && levels.has(value.toLowerCase()) ? value.toLowerCase() : '[invalid]';
const keys = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? Object.keys(value).slice(0, 64).map(key => /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(key) ? key : '[nonstandard_field]') : [];

export function requestShape(body) {
  const shape = { top_level_keys: keys(body) };
  if (own(body, 'model')) shape.model = typeof body.model === 'string' && QUALIFIED_MODEL_ID_RE.test(body.model) ? body.model : '[redacted_or_invalid]';
  if (own(body, 'stream')) shape.stream = typeof body.stream === 'boolean' ? body.stream : '[invalid]';
  for (const name of ['max_tokens', 'max_completion_tokens']) {
    if (own(body, name)) shape[name] = Number.isSafeInteger(body[name]) ? body[name] : '[invalid]';
  }
  if (Array.isArray(body?.messages)) {
    shape.message_count = body.messages.length;
    shape.message_roles = {};
    for (const message of body.messages) {
      const role = ['system', 'developer', 'user', 'assistant', 'tool', 'function'].includes(message?.role) ? message.role : 'other';
      shape.message_roles[role] = (shape.message_roles[role] ?? 0) + 1;
    }
  }
  if (Array.isArray(body?.tools)) shape.tool_count = body.tools.length;
  shape.nested_keys = {};
  for (const path of ['reasoning', 'thinking', 'extra_body', 'google', 'extra_body.google', 'extra_body.google.thinking_config', 'google.thinking_config', 'thinking_config', 'thinkingConfig', 'generationConfig', 'generationConfig.thinkingConfig']) {
    const value = path.split('.').reduce((object, key) => object?.[key], body);
    if (value !== undefined) shape.nested_keys[path] = keys(value);
  }
  return shape;
}

// Never return arbitrary strings, prompt content, tools, signatures, or credentials.
export function reasoningFields(body) {
  const result = {};
  if (own(body, 'reasoning_effort')) result.reasoning_effort = level(body.reasoning_effort);
  if (own(body?.reasoning, 'effort')) result['reasoning.effort'] = level(body.reasoning.effort);
  if (own(body, 'enable_thinking')) result.enable_thinking = typeof body.enable_thinking === 'boolean' ? body.enable_thinking : '[invalid]';
  for (const [path, config] of [
    ['extra_body.google.thinking_config', body?.extra_body?.google?.thinking_config],
    ['google.thinking_config', body?.google?.thinking_config],
    ['thinking_config', body?.thinking_config],
    ['thinkingConfig', body?.thinkingConfig],
    ['generationConfig.thinkingConfig', body?.generationConfig?.thinkingConfig],
  ]) {
    for (const key of ['thinking_level', 'thinkingLevel']) {
      if (own(config, key)) result[`${path}.${key}`] = level(config[key]);
    }
    for (const key of ['thinking_budget', 'thinkingBudget']) {
      if (own(config, key)) {
        const value = config[key];
        result[`${path}.${key}`] = Number.isInteger(value) && value >= -1 && value <= 2_147_483_647 ? value : '[invalid]';
      }
    }
    for (const key of ['include_thoughts', 'includeThoughts']) {
      if (own(config, key)) result[`${path}.${key}`] = typeof config[key] === 'boolean' ? config[key] : '[invalid]';
    }
  }
  return result;
}

// The request has already been validated. Avoid buffering and parsing a second copy.
export function logReasoning(log, body, rawSize = 0, encoding) {
  if (!log) return;
  const inspection = encoding && encoding !== 'identity' ? 'skipped_encoded' : rawSize > LIMIT ? 'skipped_too_large' : 'ok';
  if (inspection !== 'ok') return log('reasoning_diagnostic', { inspection, fields: {} });
  const fields = reasoningFields(body);
  log('reasoning_diagnostic', { inspection, fields, request_shape: requestShape(body), present: Object.keys(fields).length > 0 });
}
