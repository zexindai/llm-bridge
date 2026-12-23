import { invalid, unsupported } from '../standard/errors.mjs';
import { openChatGPTReasoningId } from './state.mjs';

const UNSUPPORTED_CHAT_PARAMS = [
  'temperature', 'top_p', 'max_tokens', 'max_completion_tokens',
  'stop', 'seed', 'frequency_penalty', 'presence_penalty',
];
// 0 is the Chat default and means no penalty, so omitting it is exact.
const NO_OP_ZERO_PARAMS = new Set(['frequency_penalty', 'presence_penalty']);
const SIWC_IMAGE_DATA_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/i;

const isNonemptyText = value => typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
const runeLength = value => [...value].length;

function validateSiwcImageUrl(url, path) {
  if (typeof url !== 'string' || !url.length || url.includes('\0')) {
    invalid(path, 'ChatGPT Responses only supports HTTPS or base64 PNG/JPEG/WebP/GIF images.');
  }
  if (url.toLowerCase().startsWith('data:')) {
    const match = SIWC_IMAGE_DATA_RE.exec(url);
    if (!match || !match[1].length || Buffer.from(match[1], 'base64').length === 0) {
      invalid(path, 'ChatGPT Responses only supports HTTPS or base64 PNG/JPEG/WebP/GIF images.');
    }
    return url;
  }
  if (url.length > 4096 || /[\s\x00-\x1f\x7f]/.test(url)) {
    invalid(path, 'ChatGPT Responses only supports HTTPS or base64 PNG/JPEG/WebP/GIF images.');
  }
  let parsed;
  try { parsed = new URL(url); } catch {
    invalid(path, 'ChatGPT Responses only supports HTTPS or base64 PNG/JPEG/WebP/GIF images.');
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
    invalid(path, 'ChatGPT Responses only supports HTTPS or base64 PNG/JPEG/WebP/GIF images.');
  }
  return url;
}

function textOnly(content, path) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part, i) => {
    const p = `${path}[${i}]`;
    if (part.type === 'text') return part.text;
    if (part.type === 'refusal') return part.refusal;
    invalid(p, 'Images are not supported in this message.');
  }).join('\n');
}

function toInputParts(content, path) {
  if (typeof content === 'string') {
    if (!isNonemptyText(content)) invalid(path, 'Expected non-empty text.');
    return content;
  }
  if (!Array.isArray(content) || !content.length) invalid(path, 'Expected non-empty content.');
  return content.map((part, i) => {
    const p = `${path}[${i}]`;
    if (part.type === 'text') {
      if (!isNonemptyText(part.text)) invalid(p + '.text', 'Expected non-empty text.');
      return { type: 'input_text', text: part.text };
    }
    if (part.type === 'image_url') {
      const image_url = validateSiwcImageUrl(part.image_url.url, p + '.image_url.url');
      return { type: 'input_image', image_url, ...(part.image_url.detail ? { detail: part.image_url.detail } : {}) };
    }
    invalid(p + '.type', 'Unsupported content part type.');
  });
}

function toAssistantParts(msg, path) {
  const parts = [];
  if (typeof msg.content === 'string') {
    if (msg.content.length) parts.push({ type: 'output_text', text: msg.content });
  } else if (Array.isArray(msg.content)) {
    msg.content.forEach((part, i) => {
      const p = `${path}.content[${i}]`;
      if (part.type === 'text') parts.push({ type: 'output_text', text: part.text });
      else if (part.type === 'refusal' && isNonemptyText(part.refusal)) parts.push({ type: 'refusal', refusal: part.refusal });
      else invalid(p + '.type', 'Unsupported assistant content part type.');
    });
  }
  if (msg.refusal && isNonemptyText(msg.refusal)) {
    parts.push({ type: 'refusal', refusal: msg.refusal });
  }
  return parts;
}

// Convert a validateChat()-checked request into a payload accepted by auth's siwc_payload.go.
export function chatToChatGPTResponses(chat, { upstreamModel, canonicalModel, clientKey }) {
  for (const param of UNSUPPORTED_CHAT_PARAMS) {
    if (chat[param] != null && !(NO_OP_ZERO_PARAMS.has(param) && chat[param] === 0)) {
      unsupported(param, 'ChatGPT Responses upstream does not support this parameter.');
    }
  }

  const instructionsParts = [];
  let start = 0;
  while (start < chat.messages.length && chat.messages[start].role === 'system') {
    const text = textOnly(chat.messages[start].content, `messages[${start}].content`);
    if (isNonemptyText(text)) instructionsParts.push(text);
    start++;
  }

  const input = [];
  const callMeta = new Map();

  for (let i = start; i < chat.messages.length; i++) {
    const msg = chat.messages[i];
    const path = `messages[${i}]`;

    if (msg.role === 'system' || msg.role === 'developer') {
      const text = textOnly(msg.content, path + '.content');
      if (!isNonemptyText(text)) invalid(path + '.content', 'Expected non-empty text.');
      input.push({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] });
      continue;
    }

    if (msg.role === 'user') {
      input.push({ type: 'message', role: 'user', content: toInputParts(msg.content, path + '.content') });
      continue;
    }

    if (msg.role === 'assistant') {
      const unwrappedCalls = (msg.tool_calls ?? []).map((call, ci) => {
        const res = openChatGPTReasoningId(call.id, { key: clientKey, model: canonicalModel });
        if (!isNonemptyText(res.callId) || runeLength(res.callId) > 256) {
          invalid(`${path}.tool_calls[${ci}].id`, 'Tool call ID must be 1 to 256 characters.');
        }
        return { call, callId: res.callId, reasoning: res.reasoning };
      });
      for (const entry of unwrappedCalls) {
        if (entry.reasoning) input.push(...entry.reasoning);
      }
      const assistantParts = toAssistantParts(msg, path);
      if (assistantParts.length) {
        input.push({ type: 'message', role: 'assistant', content: assistantParts });
      }
      for (const { call, callId } of unwrappedCalls) {
        callMeta.set(call.id, { callId, type: call.type });
        if (call.type === 'custom') {
          input.push({ type: 'custom_tool_call', call_id: callId, name: call.custom.name, input: call.custom.input });
        } else {
          input.push({ type: 'function_call', call_id: callId, name: call.function.name, arguments: call.function.arguments });
        }
      }
      continue;
    }

    if (msg.role === 'tool') {
      const meta = callMeta.get(msg.tool_call_id);
      if (!meta) invalid(path + '.tool_call_id', 'Expected a matching unanswered tool call.');
      const output = typeof msg.content === 'string'
        ? msg.content
        : toInputParts(msg.content, path + '.content');
      input.push({
        type: meta.type === 'custom' ? 'custom_tool_call_output' : 'function_call_output',
        call_id: meta.callId,
        output,
      });
    }
  }

  if (!input.length) {
    invalid('messages', 'At least one non-system message is required.');
  }

  const tools = [];
  let hasCallable = false;
  for (const tool of chat.tools ?? []) {
    hasCallable = true;
    if (tool.type === 'custom') {
      const def = tool.custom;
      tools.push({
        type: 'custom',
        name: def.name,
        ...(def.description != null ? { description: def.description } : {}),
        ...(def.format != null ? { format: def.format } : {}),
      });
    } else {
      const def = tool.function;
      tools.push({
        type: 'function',
        name: def.name,
        ...(def.description != null ? { description: def.description } : {}),
        ...(def.parameters != null ? { parameters: def.parameters } : {}),
        ...(def.strict != null ? { strict: def.strict } : {}),
      });
    }
  }
  if (chat.web_search_options != null) {
    tools.push({
      type: 'web_search',
      ...(chat.web_search_options.search_context_size ? { search_context_size: chat.web_search_options.search_context_size } : {}),
      ...(chat.web_search_options.user_location ? { user_location: chat.web_search_options.user_location } : {}),
    });
  }

  let tool_choice;
  if (chat.tool_choice != null) {
    if (typeof chat.tool_choice === 'string') {
      tool_choice = chat.tool_choice;
    } else if (chat.tool_choice.type === 'allowed_tools') {
      tool_choice = {
        type: 'allowed_tools',
        mode: chat.tool_choice.allowed_tools.mode,
        tools: chat.tool_choice.allowed_tools.tools.map(t => ({ type: t.type, name: t[t.type].name })),
      };
    } else {
      tool_choice = { type: chat.tool_choice.type, name: chat.tool_choice[chat.tool_choice.type].name };
    }
  }

  const text = {};
  if (chat.verbosity != null) text.verbosity = chat.verbosity;
  if (chat.response_format != null) {
    if (chat.response_format.type === 'json_schema') {
      const s = chat.response_format.json_schema;
      text.format = {
        type: 'json_schema',
        name: s.name,
        schema: s.schema,
        ...(s.description != null ? { description: s.description } : {}),
        ...(s.strict != null ? { strict: s.strict } : {}),
      };
    } else {
      text.format = { type: chat.response_format.type };
    }
  }

  const outbound = {
    model: upstreamModel,
    store: false,
    stream: chat.stream === true,
    input,
  };
  if (instructionsParts.length) outbound.instructions = instructionsParts.join('\n\n');
  if (tools.length) outbound.tools = tools;
  if (tool_choice != null) outbound.tool_choice = tool_choice;
  if (chat.parallel_tool_calls != null) outbound.parallel_tool_calls = chat.parallel_tool_calls;
  if (chat.reasoning_effort != null) outbound.reasoning = { effort: chat.reasoning_effort };
  if (Object.keys(text).length) outbound.text = text;
  if (hasCallable) outbound.include = ['reasoning.encrypted_content'];
  if (chat.prompt_cache_key != null) {
    if (!isNonemptyText(chat.prompt_cache_key) || runeLength(chat.prompt_cache_key) > 128) {
      invalid('prompt_cache_key', 'Expected a non-empty string up to 128 characters.');
    }
    outbound.prompt_cache_key = chat.prompt_cache_key;
  }
  return outbound;
}
