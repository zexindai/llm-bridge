import { createHash } from 'node:crypto';
import { validateSearchOptions } from './search.mjs';
import { ResponsesError } from '../standard/errors.mjs';
import { unwrapProviderCallId } from '../shared/provider-state.mjs';
import { clientCallArguments, clientCallTypes, clientOutputResult, clientOutputTypes, clientToolFunction, clientTools } from '../shared/client-tools.mjs';
import { object } from '../utils.mjs';

// Stable, bounded OpenAI Chat function names for Responses namespace tools.
function functionName(name, namespace) {
  return namespace ? `ns_${createHash('sha256').update(`${namespace}\0${name}`).digest('hex').slice(0, 40)}` : name;
}

function requireValue(condition, message, param) {
  if (!condition) throw new ResponsesError(message, param);
}

function string(value, param) {
  requireValue(typeof value === 'string', 'Expected a string.', param);
  return value;
}

function content(value, param, images = true) {
  if (typeof value === 'string') return value;
  requireValue(Array.isArray(value), 'Expected a string or a list of content parts.', param);
  return value.map((part, index) => {
    const path = `${param}[${index}]`;
    requireValue(object(part), 'Expected a content part.', path);
    if (['input_text', 'output_text'].includes(part.type)) return { type: 'text', text: string(part.text, `${path}.text`) };
    if (part.type === 'refusal') return { type: 'text', text: string(part.refusal, `${path}.refusal`) };
    if (part.type === 'input_image') {
      requireValue(images, 'Images are not supported in assistant messages.', path);
      requireValue(!part.file_id && typeof part.image_url === 'string' && /^(https?:\/\/|data:image\/)/.test(part.image_url),
        'Images require an http(s) or data image_url; uploaded file IDs are not supported.', path);
      if (part.detail !== undefined) requireValue(['auto', 'low', 'high', 'original'].includes(part.detail), 'Invalid image detail.', `${path}.detail`);
      return { type: 'image_url', image_url: { url: part.image_url, ...(part.detail ? { detail: part.detail } : {}) } };
    }
    throw new ResponsesError('Unsupported content part type.', `${path}.type`, 'unsupported_parameter');
  });
}

const parts = value => typeof value === 'string' ? [{ type: 'text', text: value }] : value ?? [];
function appendContent(message, value) {
  if (message.content == null) message.content = value;
  else if (typeof message.content === 'string' && typeof value === 'string') message.content += value;
  else message.content = [...parts(message.content), ...parts(value)];
}

const unsupported = (message, param) => { throw new ResponsesError(message, param, 'unsupported_parameter'); };
const webSearchTypes = ['web_search', 'web_search_preview', 'web_search_preview_2025_03_11'];
// Upstream-executed tools with no OpenAI Chat equivalent on a MaaS upstream.
const unmappableTools = new Set(['code_interpreter']);
// Upstream-executed history (reasoning, hosted tool calls) has no Chat form; the following messages carry the result.
const ignoredItems = new Set(['reasoning', 'web_search_call', 'code_interpreter_call']);

// Input must come from validateResponses(body); only standard fields are read.
export function toChatRequest(body) {
  requireValue(object(body), 'Expected a JSON object.', null);
  requireValue(typeof body.model === 'string' && body.model.length > 0, 'model is required.', 'model');
  requireValue(body.input !== undefined || typeof body.instructions === 'string', 'input or instructions is required.', 'input');
  for (const name of ['previous_response_id', 'conversation']) {
    if (body[name] != null) throw new ResponsesError('This endpoint is stateless; send the full history in input.', name, 'unsupported_parameter');
  }
  if (body.background === true) throw new ResponsesError('Background responses are not supported.', 'background', 'unsupported_parameter');
  if (body.stream !== undefined) requireValue(typeof body.stream === 'boolean', 'stream must be a boolean.', 'stream');
  if (body.parallel_tool_calls !== undefined) requireValue(typeof body.parallel_tool_calls === 'boolean', 'parallel_tool_calls must be a boolean.', 'parallel_tool_calls');
  if (body.max_output_tokens !== undefined) requireValue(Number.isSafeInteger(body.max_output_tokens) && body.max_output_tokens > 0, 'Expected a positive integer.', 'max_output_tokens');

  const messages = [];
  if (body.instructions != null) messages.push({ role: 'system', content: string(body.instructions, 'instructions') });
  const assistant = () => {
    if (messages.at(-1)?.role !== 'assistant') messages.push({ role: 'assistant', content: null });
    return messages.at(-1);
  };
  const pending = new Map();
  const callIds = new Set();
  const items = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input ?? [];
  requireValue(Array.isArray(items), 'input must be a string or a list of items.', 'input');
  for (const [index, item] of items.entries()) {
    const path = `input[${index}]`;
    requireValue(object(item), 'Expected an input item.', path);
    const type = item.type ?? 'message';
    if (type === 'message') {
      requireValue(['user', 'assistant', 'system', 'developer'].includes(item.role), 'Invalid message role.', `${path}.role`);
      const value = content(item.content, `${path}.content`, item.role !== 'assistant');
      const message = item.role === 'assistant' ? assistant() : { role: item.role === 'developer' ? 'system' : item.role, content: null };
      appendContent(message, value);
      if (item.role !== 'assistant') messages.push(message);
    } else if (ignoredItems.has(type)) {
      continue;
    } else if (clientCallTypes.has(type)) {
      // Client-executed standard tools travel as Chat function calls with fixed names (DESIGN §7).
      const callId = string(item.call_id, `${path}.call_id`);
      requireValue(callId.length > 0 && !callIds.has(callId), 'Tool call IDs must be nonempty and unique.', `${path}.call_id`);
      const call = { id: unwrapProviderCallId(callId), type: 'function',
        function: { name: clientCallTypes.get(type), arguments: JSON.stringify(clientCallArguments(item)) } };
      (assistant().tool_calls ??= []).push(call);
      callIds.add(callId);
      pending.set(callId, { type, upstreamId: call.id });
    } else if (clientOutputTypes.has(type)) {
      const callId = string(item.call_id, `${path}.call_id`);
      requireValue(pending.get(callId)?.type === clientTools[clientOutputTypes.get(type)].call, 'Tool output requires a matching, unanswered call_id.', `${path}.call_id`);
      messages.push({ role: 'tool', tool_call_id: pending.get(callId).upstreamId, content: JSON.stringify(clientOutputResult(item)) });
      pending.delete(callId);
    } else if (type === 'function_call' || type === 'custom_tool_call') {
      const callId = string(item.call_id, `${path}.call_id`);
      requireValue(callId.length > 0 && !callIds.has(callId), 'Tool call IDs must be nonempty and unique.', `${path}.call_id`);
      const name = string(item.name, `${path}.name`);
      if (item.namespace != null) requireValue(typeof item.namespace === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(item.namespace), 'Invalid tool namespace.', `${path}.namespace`);
      const wireName = functionName(name, item.namespace);
      // Call ids are opaque; a legacy gcp_call_ id carries Gemini state that a MaaS upstream cannot use.
      const call = type === 'custom_tool_call'
        ? { id: unwrapProviderCallId(callId), type: 'custom', custom: { name: wireName, input: string(item.input, `${path}.input`) } }
        : { id: unwrapProviderCallId(callId), type: 'function', function: { name: wireName, arguments: string(item.arguments, `${path}.arguments`) } };
      (assistant().tool_calls ??= []).push(call);
      callIds.add(callId);
      pending.set(callId, { type, upstreamId: call.id });
    } else if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      const callId = string(item.call_id, `${path}.call_id`);
      requireValue(pending.get(callId)?.type === type.replace('_output', ''), 'Tool output requires a matching, unanswered call_id.', `${path}.call_id`);
      messages.push({ role: 'tool', tool_call_id: pending.get(callId).upstreamId, content: content(item.output, `${path}.output`) });
      pending.delete(callId);
    } else {
      unsupported('This item type has no equivalent on this model\'s upstream.', `${path}.type`);
    }
  }
  requireValue(pending.size === 0, 'Every input tool call must have a matching tool output.', 'input');
  requireValue(messages.length > 0, 'At least one message is required.', 'input');

  const customTools = new Set();
  const toolNames = new Map();
  const tools = [];
  const searchTools = [];
  const names = new Set();
  if (body.tools !== undefined) {
    requireValue(Array.isArray(body.tools), 'tools must be a list.', 'tools');
    const flattened = body.tools.flatMap((tool, index) => {
      if (tool?.type !== 'namespace') return [{ tool, path: `tools[${index}]` }];
      const namespace = string(tool.name, `tools[${index}].name`);
      requireValue(/^[a-zA-Z0-9_-]{1,64}$/.test(namespace) && Array.isArray(tool.tools), 'Invalid tool namespace.', `tools[${index}]`);
      return tool.tools.map((child, childIndex) => ({ tool: child, namespace, path: `tools[${index}].tools[${childIndex}]` }));
    });
    for (const { tool, namespace, path } of flattened) {
      requireValue(object(tool), 'Expected a tool definition.', path);
      if (webSearchTypes.includes(tool.type)) {
        requireValue(!namespace, 'Hosted web search cannot be nested in a namespace.', path);
        validateSearchOptions(tool, path);
        searchTools.push(tool);
        continue;
      }
      if (unmappableTools.has(tool.type)) unsupported('This tool type has no equivalent on this model\'s upstream.', `${path}.type`);
      if (Object.hasOwn(clientTools, tool.type)) {
        const { name, description, parameters } = clientToolFunction(tool);
        requireValue(!names.has(name), 'Tool names must be valid and unique.', `${path}.type`);
        names.add(name);
        toolNames.set(name, { kind: tool.type });
        tools.push({ type: 'function', function: { name, ...(description ? { description } : {}), ...(parameters ? { parameters } : {}) } });
        continue;
      }
      if (!['function', 'custom'].includes(tool.type)) unsupported('Unsupported tool type.', `${path}.type`);
      const originalName = string(tool.name, `${path}.name`);
      const name = functionName(originalName, namespace);
      requireValue(/^[a-zA-Z0-9_-]{1,64}$/.test(originalName) && !names.has(name), 'Tool names must be valid and unique.', `${path}.name`);
      names.add(name);
      if (namespace) toolNames.set(name, { name: originalName, namespace });
      if (tool.type === 'custom') {
        customTools.add(name);
        const custom = { name };
        for (const field of ['description', 'format']) if (tool[field] !== undefined) custom[field] = tool[field];
        tools.push({ type: 'custom', custom });
      } else {
        const fn = { name };
        for (const field of ['description', 'parameters', 'strict']) if (tool[field] !== undefined) fn[field] = tool[field];
        tools.push({ type: 'function', function: fn });
      }
    }
  }
  const chat = { model: body.model, messages, stream: body.stream ?? false };
  const allowed = body.tool_choice?.type === 'allowed_tools' ? body.tool_choice.tools : null;
  const searchEnabled = searchTools.length > 0 && body.tool_choice !== 'none'
    && !(object(body.tool_choice) && ['function', 'custom'].includes(body.tool_choice.type))
    && !(allowed && !allowed.some(selector => webSearchTypes.includes(selector.type)));
  if (searchEnabled) chat.web_search_options = {};
  if (tools.length) chat.tools = tools;
  for (const [name, max] of [['temperature', 2], ['top_p', 1]]) {
    if (body[name] != null) requireValue(typeof body[name] === 'number' && Number.isFinite(body[name]) && body[name] >= 0 && body[name] <= max,
      `Expected a number between 0 and ${max}.`, name);
  }
  if (body.top_logprobs != null) requireValue(Number.isSafeInteger(body.top_logprobs) && body.top_logprobs >= 0 && body.top_logprobs <= 20, 'Expected an integer between 0 and 20.', 'top_logprobs');
  if (body.user != null) string(body.user, 'user');
  for (const name of ['temperature', 'top_p', 'top_logprobs', 'user', 'parallel_tool_calls']) if (body[name] != null) chat[name] = body[name];
  if (body.top_logprobs != null) chat.logprobs = true;
  if (body.max_output_tokens !== undefined) chat.max_tokens = body.max_output_tokens;
  if (body.reasoning?.effort != null) chat.reasoning_effort = string(body.reasoning.effort, 'reasoning.effort');
  if (body.text != null) {
    requireValue(object(body.text), 'text must be an object.', 'text');
    if (body.text.verbosity != null) chat.verbosity = body.text.verbosity;
    if (body.text.format !== undefined) {
      const format = body.text.format;
      requireValue(object(format) && ['text', 'json_object', 'json_schema'].includes(format.type), 'Invalid text format.', 'text.format');
      if (format.type === 'json_schema') {
        requireValue(typeof format.name === 'string' && object(format.schema), 'JSON schema requires name and schema.', 'text.format');
        const schema = {};
        for (const field of ['name', 'description', 'schema', 'strict']) if (format[field] !== undefined) schema[field] = format[field];
        chat.response_format = { type: 'json_schema', json_schema: schema };
      } else chat.response_format = { type: format.type };
    }
  }
  if (body.tool_choice !== undefined) {
    const choice = body.tool_choice;
    if (typeof choice === 'string') {
      requireValue(['none', 'auto', 'required'].includes(choice), 'Invalid tool_choice.', 'tool_choice');
      requireValue(choice !== 'required' || tools.length > 0 || searchEnabled, 'No supported tools are available.', 'tool_choice');
      if (choice === 'required' && !tools.length) unsupported('The upstream cannot be required to use a built-in tool.', 'tool_choice');
      if (tools.length || choice === 'none') chat.tool_choice = choice;
    } else {
      if (object(choice) && webSearchTypes.includes(choice.type)) {
        unsupported('The upstream cannot be required to use a built-in tool.', 'tool_choice');
      } else if (object(choice) && Object.hasOwn(clientTools, choice.type)) {
        requireValue(names.has(choice.type), 'tool_choice must name a supported tool.', 'tool_choice');
        chat.tool_choice = { type: 'function', function: { name: choice.type } };
      } else if (allowed) {
        // Chat allowed_tools can only list function and custom tools.
        const selectors = allowed.filter(selector => !webSearchTypes.includes(selector.type));
        if (selectors.some(selector => !['function', 'custom'].includes(selector.type) && !Object.hasOwn(clientTools, selector.type))) {
          unsupported('Only client-executed tools can be listed on this upstream.', 'tool_choice.tools');
        }
        if (choice.mode === 'required' && !selectors.length) unsupported('The upstream cannot be required to use a built-in tool.', 'tool_choice');
        const listed = selectors.map(selector => {
          if (Object.hasOwn(clientTools, selector.type)) {
            requireValue(names.has(selector.type), 'tool_choice must name a declared tool.', 'tool_choice.tools');
            return { type: 'function', function: { name: selector.type } };
          }
          const name = functionName(selector.name, selector.namespace);
          requireValue(names.has(name) && (selector.type === 'custom') === customTools.has(name), 'tool_choice must name a declared tool.', 'tool_choice.tools');
          return { type: selector.type, [selector.type]: { name } };
        });
        if (listed.length) chat.tool_choice = { type: 'allowed_tools', allowed_tools: { mode: choice.mode, tools: listed } };
        else if (tools.length) chat.tool_choice = 'none'; // only web search is allowed; it is not a Chat tool call
      } else {
        requireValue(object(choice) && ['function', 'custom'].includes(choice.type)
          && typeof choice.name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(choice.name)
          && (choice.namespace == null || typeof choice.namespace === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(choice.namespace)),
        'tool_choice must name a supported tool.', 'tool_choice');
        const name = functionName(choice.name, choice.namespace);
        requireValue(names.has(name), 'tool_choice must name a supported tool.', 'tool_choice');
        requireValue((choice.type === 'custom') === customTools.has(name), 'tool_choice type does not match the tool.', 'tool_choice');
        chat.tool_choice = { type: choice.type, [choice.type]: { name } };
      }
    }
  }
  if (body.max_tool_calls != null && searchEnabled) {
    unsupported('The upstream executes built-in tools without a configurable call limit.', 'max_tool_calls');
  }
  if (chat.stream) chat.stream_options = { include_usage: true };
  return { chat, toolNames };
}
