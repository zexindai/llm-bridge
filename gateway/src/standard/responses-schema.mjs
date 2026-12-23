import { ToolUpdates } from './tool-updates.mjs';
import { invalid, unknown, unsupported } from './errors.mjs';
import {
  CallPairs, effort, flag, format, image, list, oneOf, positive, record, string,
  toolDefinition, toolName, validateFields,
} from './schema.mjs';

const webSearch = ['web_search', 'web_search_preview', 'web_search_preview_2025_03_11'];
const unavailable = new Set([
  'file_search', 'computer', 'computer_use_preview', 'image_generation', 'mcp',
  'local_shell', 'video_read', 'clock', 'programmatic_tool_calling',
]);

function tool(value, path, nested = false) {
  record(value, path);
  const type = value.type;
  if (unavailable.has(type)) unsupported(path + '.type');
  if (nested && !['function', 'custom'].includes(type)) invalid(path + '.type', 'Invalid namespace member.');
  if (type === 'namespace') {
    toolName(value.name, path + '.name');
    list(value.tools, path + '.tools', (child, p) => tool(child, p, true));
  } else if (type === 'function' || type === 'custom') {
    toolDefinition(value, path);
    if (type === 'custom' && value.format != null) {
      oneOf(value.format.type, path + '.format.type', ['text', 'grammar']);
      if (value.format.type === 'grammar') {
        oneOf(value.format.syntax, path + '.format.syntax', ['lark', 'regex']);
        string(value.format.definition, path + '.format.definition', true);
      }
    }
  } else if (type === 'tool_search') {
    if (nested) invalid(path + '.type', 'Invalid namespace member.');
    if (value.execution == null || value.execution === 'server') unsupported(path + '.execution');
    oneOf(value.execution, path + '.execution', ['client']);
    if (value.parameters != null) record(value.parameters, path + '.parameters');
  } else if (type === 'shell') {
    if (nested) invalid(path + '.type', 'Invalid namespace member.');
    if (value.environment != null) {
      record(value.environment, path + '.environment');
      string(value.environment.type, path + '.environment.type', true);
      if (value.environment.type !== 'local') {
        unsupported(path + '.environment.type', 'Only local shell execution is supported.');
      }
    }
  } else if (type === 'apply_patch') {
    if (nested) invalid(path + '.type', 'Invalid namespace member.');
  } else if (!webSearch.includes(type) && type !== 'code_interpreter') {
    unknown(path + '.type');
  }
}

function tools(value, path) {
  list(value, path, tool);
}

function selector(value, path) {
  record(value, path);
  if (unavailable.has(value.type)) unsupported(path + '.type');
  if (value.type === 'function' || value.type === 'custom') {
    toolName(value.name, path + '.name');
    if (value.namespace != null) toolName(value.namespace, path + '.namespace');
  } else if (value.type === 'namespace') {
    toolName(value.name, path + '.name');
  } else if (![...webSearch, 'code_interpreter', 'tool_search', 'shell', 'apply_patch'].includes(value.type)) {
    unknown(path + '.type');
  }
}

function choice(value, path) {
  if (typeof value === 'string') return oneOf(value, path, ['none', 'auto', 'required']);
  if (value?.type !== 'allowed_tools') return selector(value, path);
  oneOf(value.mode, path + '.mode', ['auto', 'required']);
  list(value.tools, path + '.tools', selector);
}

function content(value, path) {
  if (typeof value === 'string') return;
  list(value, path, (part, p) => {
    record(part, p);
    switch (part.type) {
      case 'input_text': case 'output_text': return string(part.text, p + '.text');
      case 'input_image':
        if (part.file_id != null) unsupported(p + '.file_id');
        if (part.detail != null) oneOf(part.detail, p + '.detail', ['auto', 'low', 'high', 'original']);
        return image(part.image_url, p + '.image_url');
      case 'refusal': return string(part.refusal, p + '.refusal');
      case 'input_file': case 'input_audio': return unsupported(p + '.type');
      default: unknown(p + '.type');
    }
  });
}

function reasoning(value, path) {
  record(value, path);
  if (value.effort != null) effort(value.effort, path + '.effort');
  if (value.summary != null) oneOf(value.summary, path + '.summary', ['auto', 'concise', 'detailed', 'none']);
}

function text(value, path) {
  record(value, path);
  if (value.format != null) format(value.format, path + '.format');
  if (value.verbosity != null) oneOf(value.verbosity, path + '.verbosity', ['low', 'medium', 'high']);
}

const settings = { reasoning, text };
const fields = {
  ...settings, tools, instructions: string, tool_choice: choice, max_tool_calls: positive, max_output_tokens: positive,
  input(v, p) { if (typeof v !== 'string' && !Array.isArray(v)) invalid(p, 'Expected text or an array of input items.'); },
  background(v, p) { flag(v, p); if (v) unsupported(p); },
  truncation: (v, p) => oneOf(v, p, ['auto', 'disabled']),
  include(v, p) {
    list(v, p, (field, q) => {
      string(field, q);
      if (field !== 'reasoning.encrypted_content' && !field.startsWith('web_search_call.')) unsupported(q);
    });
  },
};
for (const name of ['previous_response_id', 'conversation', 'prompt', 'top_logprobs', 'context_management']) {
  fields[name] = (_, path) => unsupported(path);
}

function updateSettings(config, item, path, catalog) {
  let updated = false;
  if (item.tools != null) {
    catalog.apply(item.tools, path + '.tools', tool, selector);
    updated = true;
  }
  for (const [key, validate] of Object.entries(settings)) {
    if (item[key] == null) continue;
    validate(item[key], path + '.' + key);
    config[key] = { ...config[key], ...item[key] };
    updated = true;
  }
  if (!updated) invalid(path, 'Expected a configuration change.');
}

function historyItem(item, p, calls) {
  switch (item.type ?? 'message') {
    case 'message':
      if (item.role !== 'assistant') calls.complete(p);
      oneOf(item.role, p + '.role', ['user', 'assistant', 'developer', 'system']);
      if (item.phase != null) {
        if (item.role !== 'assistant') invalid(p + '.phase', 'Only assistant messages have a phase.');
        oneOf(item.phase, p + '.phase', ['commentary', 'final_answer']);
      }
      return content(item.content, p + '.content');
    case 'reasoning':
      if (item.encrypted_content != null) string(item.encrypted_content, p + '.encrypted_content');
      if (item.summary != null) list(item.summary, p + '.summary', (part, q) => {
        if (part?.type !== 'summary_text') unknown(q + '.type');
        string(part.text, q + '.text');
      });
      return;
    case 'function_call': case 'custom_tool_call':
      calls.call(item.call_id, p + '.call_id', item.type + '_output');
      toolName(item.name, p + '.name');
      if (item.namespace != null) toolName(item.namespace, p + '.namespace');
      if (item.type === 'function_call') string(item.arguments, p + '.arguments');
      else string(item.input, p + '.input');
      return;
    case 'function_call_output': case 'custom_tool_call_output':
      calls.answer(item.call_id, p + '.call_id', item.type);
      return content(item.output, p + '.output');
    case 'tool_search_call': case 'tool_search_output':
      if (item.execution === 'server') unsupported(p + '.execution');
      if (item.type === 'tool_search_call') {
        calls.call(item.call_id, p + '.call_id', 'tool_search_output');
        record(item.arguments, p + '.arguments');
      } else {
        calls.answer(item.call_id, p + '.call_id', item.type);
        tools(item.tools, p + '.tools');
      }
      return;
    case 'shell_call':
      calls.call(item.call_id, p + '.call_id', 'shell_call_output');
      record(item.action, p + '.action');
      list(item.action.commands, p + '.action.commands', (cmd, q) => string(cmd, q));
      if (item.action.timeout_ms != null) positive(item.action.timeout_ms, p + '.action.timeout_ms');
      if (item.action.max_output_length != null) positive(item.action.max_output_length, p + '.action.max_output_length');
      return;
    case 'shell_call_output':
      calls.answer(item.call_id, p + '.call_id', 'shell_call_output');
      list(item.output, p + '.output', (entry, q) => {
        record(entry, q);
        string(entry.stdout, q + '.stdout');
        string(entry.stderr, q + '.stderr');
        record(entry.outcome, q + '.outcome');
        oneOf(entry.outcome.type, q + '.outcome.type', ['exit', 'timeout']);
        if (entry.outcome.type === 'exit' && !Number.isSafeInteger(entry.outcome.exit_code)) {
          invalid(q + '.outcome.exit_code', 'Expected an integer.');
        }
      });
      return;
    case 'apply_patch_call':
      calls.call(item.call_id, p + '.call_id', 'apply_patch_call_output');
      record(item.operation, p + '.operation');
      oneOf(item.operation.type, p + '.operation.type', ['create_file', 'update_file', 'delete_file']);
      string(item.operation.path, p + '.operation.path', true);
      if (item.operation.type !== 'delete_file') string(item.operation.diff, p + '.operation.diff');
      return;
    case 'apply_patch_call_output':
      calls.answer(item.call_id, p + '.call_id', 'apply_patch_call_output');
      oneOf(item.status, p + '.status', ['completed', 'failed']);
      if (item.output != null) string(item.output, p + '.output');
      return;
    case 'web_search_call': case 'code_interpreter_call': return;
    case 'compaction': case 'compaction_trigger': case 'item_reference':
    case 'file_search_call': case 'image_generation_call': case 'computer_call': case 'computer_call_output':
    case 'mcp_call': case 'mcp_list_tools': case 'mcp_approval_request': case 'mcp_approval_response':
    case 'local_shell_call': case 'local_shell_call_output':
      unsupported(p + '.type');
      break;
    default: unknown(p + '.type');
  }
}

// Resolve settings in history order. Do not mutate the body used for diagnostics or fallback.
export function validateResponses(body) {
  validateFields(body, fields);
  if (body.input == null && body.instructions == null) invalid('input', 'Expected input or instructions.');
  if (!Array.isArray(body.input)) return body;
  const effective = { ...body, input: [] };
  const calls = new CallPairs();
  const catalog = new ToolUpdates(body.tools ?? []);
  let toolsChanged = false;
  list(body.input, 'input', (item, p) => {
    record(item, p);
    if (item.type === 'configuration_update') {
      updateSettings(effective, item, p, catalog);
      toolsChanged ||= item.tools != null;
    } else if (item.type === 'additional_tools') {
      tools(item.tools, p + '.tools');
      if (item.role != null) oneOf(item.role, p + '.role', ['developer']);
      for (const definition of item.tools) catalog.declare(definition);
      toolsChanged = true;
    } else {
      historyItem(item, p, calls);
      effective.input.push(item);
    }
  });
  calls.complete('input');
  if (toolsChanged) effective.tools = catalog.values();
  return effective;
}
