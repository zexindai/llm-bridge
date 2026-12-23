import { invalid, unknown, unsupported } from './errors.mjs';
import {
  CallPairs, effort, flag, format, image, list, oneOf, positive, range, record,
  string, toolDefinition, toolName, validateFields,
} from './schema.mjs';

function chatPart(part, path) {
  record(part, path);
  switch (part.type) {
    case 'text': return string(part.text, path + '.text');
    case 'refusal': return string(part.refusal, path + '.refusal');
    case 'image_url':
      record(part.image_url, path + '.image_url');
      if (part.image_url.detail != null) oneOf(part.image_url.detail, path + '.image_url.detail', ['auto', 'low', 'high', 'original']);
      return image(part.image_url.url, path + '.image_url.url');
    case 'file': case 'input_audio': return unsupported(path + '.type');
    default: unknown(path + '.type');
  }
}

function messages(value, path) {
  const calls = new CallPairs();
  list(value, path, (msg, p) => {
    record(msg, p);
    if (msg.role === 'function') unsupported(p + '.role');
    oneOf(msg.role, p + '.role', ['developer', 'system', 'assistant', 'user', 'tool']);
    if (msg.role === 'tool') calls.answer(msg.tool_call_id, p + '.tool_call_id', 'tool');
    else calls.complete(p);
    if (msg.tool_calls != null) {
      if (msg.role !== 'assistant') invalid(p + '.tool_calls', 'Only assistants can call tools.');
      list(msg.tool_calls, p + '.tool_calls', (call, q) => {
        record(call, q);
        calls.call(call.id, q + '.id', 'tool');
        if (call.type === 'custom') {
          record(call.custom, q + '.custom');
          toolName(call.custom.name, q + '.custom.name');
          string(call.custom.input, q + '.custom.input');
        } else if (call.type === 'function') {
          record(call.function, q + '.function');
          toolName(call.function.name, q + '.function.name');
          string(call.function.arguments, q + '.function.arguments');
        } else unknown(q + '.type');
      });
    }
    if (msg.refusal != null) string(msg.refusal, p + '.refusal');
    if (msg.content == null && msg.role === 'assistant' && (msg.tool_calls?.length || msg.refusal)) return;
    if (typeof msg.content !== 'string') list(msg.content, p + '.content', chatPart);
  });
  if (!value.length) invalid(path, 'Expected at least one message.');
  calls.complete(path);
}

function tools(value, path) {
  list(value, path, (tool, p) => {
    record(tool, p);
    if (!['function', 'custom'].includes(tool.type)) unknown(p + '.type');
    toolDefinition(tool[tool.type], p + '.' + tool.type);
    if (tool.type === 'custom' && tool.custom.format != null) {
      record(tool.custom.format, p + '.custom.format');
      oneOf(tool.custom.format.type, p + '.custom.format.type', ['text', 'grammar']);
      if (tool.custom.format.type === 'grammar') {
        oneOf(tool.custom.format.syntax, p + '.custom.format.syntax', ['lark', 'regex']);
        string(tool.custom.format.definition, p + '.custom.format.definition', true);
      }
    }
  });
}

function choice(value, path) {
  if (typeof value === 'string') return oneOf(value, path, ['none', 'auto', 'required']);
  record(value, path);
  if (value.type === 'allowed_tools') {
    record(value.allowed_tools, path + '.allowed_tools');
    oneOf(value.allowed_tools.mode, path + '.allowed_tools.mode', ['auto', 'required']);
    return tools(value.allowed_tools.tools, path + '.allowed_tools.tools');
  }
  oneOf(value.type, path + '.type', ['function', 'custom']);
  toolName(value[value.type]?.name, path + '.' + value.type + '.name');
}

const fields = {
  messages, tools, tool_choice: choice, reasoning_effort: effort,
  response_format: (v, p) => format(v, p, true),
  max_completion_tokens: positive, max_tokens: positive,
  stream_options(v, p) {
    record(v, p);
    if (v.include_usage != null) flag(v.include_usage, p + '.include_usage');
  },
  frequency_penalty: (v, p) => range(v, p, -2, 2),
  presence_penalty: (v, p) => range(v, p, -2, 2),
  stop(v, p) {
    if (typeof v === 'string') return;
    list(v, p, string);
    if (!v.length || v.length > 4) invalid(p, 'Expected one to four stop sequences.');
  },
  n(v, p) { positive(v, p); if (v > 1) unsupported(p); },
  seed(v, p) { if (!Number.isSafeInteger(v)) invalid(p, 'Expected an integer.'); },
  logprobs(v, p) { flag(v, p); if (v) unsupported(p); },
  web_search_options(v, p) {
    record(v, p);
    if (v.search_context_size != null) oneOf(v.search_context_size, p + '.search_context_size', ['low', 'medium', 'high']);
    if (v.user_location != null) record(v.user_location, p + '.user_location');
  },
  verbosity: (v, p) => oneOf(v, p, ['low', 'medium', 'high']),
};
for (const name of ['top_logprobs', 'logit_bias', 'audio', 'modalities', 'prediction', 'functions', 'function_call']) {
  fields[name] = (_, path) => unsupported(path);
}

export function validateChat(body) {
  validateFields(body, fields);
  if (body.messages == null) invalid('messages', 'messages is required.');
  return body;
}
