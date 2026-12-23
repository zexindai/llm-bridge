// Standard client-executed Responses tools that upstreams without them receive as function
// tools (DESIGN §7). Gemini and OpenAI-compatible Chat upstreams share these definitions.
import { ResponsesError } from '../standard/errors.mjs';
import { object } from '../utils.mjs';

// Tool type -> fixed function name, Responses call item type, and output item type.
export const clientTools = Object.freeze({
  tool_search: Object.freeze({ call: 'tool_search_call', output: 'tool_search_output' }),
  shell: Object.freeze({ call: 'shell_call', output: 'shell_call_output' }),
  apply_patch: Object.freeze({ call: 'apply_patch_call', output: 'apply_patch_call_output' }),
});
export const clientCallTypes = new Map(Object.entries(clientTools).map(([kind, types]) => [types.call, kind]));
export const clientOutputTypes = new Map(Object.entries(clientTools).map(([kind, types]) => [types.output, kind]));

// Function declaration { name, description, parameters } for a client tool definition.
export function clientToolFunction(tool) {
  if (tool.type === 'shell') {
    return {
      name: 'shell',
      description: 'Run shell commands on the local machine and return their stdout, stderr, and exit outcome.',
      parameters: {
        type: 'object',
        properties: {
          commands: { type: 'array', items: { type: 'string' } },
          timeout_ms: { type: 'integer' },
          max_output_length: { type: 'integer' },
        },
        required: ['commands'],
      },
    };
  }
  if (tool.type === 'apply_patch') {
    return {
      name: 'apply_patch',
      description: 'Create, update, or delete a file locally using a V4A diff.',
      parameters: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['create_file', 'update_file', 'delete_file'] },
          path: { type: 'string' },
          diff: { type: 'string' },
        },
        required: ['type', 'path'],
      },
    };
  }
  // tool_search (execution: client) declares its own parameters.
  return {
    name: 'tool_search',
    ...(tool.description ? { description: tool.description } : {}),
    ...(tool.parameters != null ? { parameters: tool.parameters } : {}),
  };
}

// Function arguments for a history call item.
export function clientCallArguments(item) {
  if (item.type === 'tool_search_call') return item.arguments;
  if (item.type === 'shell_call') return item.action;
  return item.operation;
}

// Function result object for a history output item.
export function clientOutputResult(item) {
  if (item.type === 'tool_search_output') return { tools: item.tools };
  if (item.type === 'shell_call_output') return { output: item.output };
  return { status: item.status, ...(item.output != null ? { output: item.output } : {}) };
}

/**
 * Standard call item fields (type plus payload; no id, status or call_id) for an upstream
 * function call to a client tool. `lenient` accepts truncated arguments when the upstream
 * stopped early (token limit or filter); otherwise invalid arguments are a protocol error.
 */
export function clientCallFields(kind, args, lenient) {
  const argsObj = object(args) ? args : {};
  if (kind === 'tool_search') {
    return { type: 'tool_search_call', execution: 'client', arguments: argsObj };
  }
  if (kind === 'shell') {
    let commands;
    if (Array.isArray(argsObj.commands) && argsObj.commands.every(cmd => typeof cmd === 'string')) commands = argsObj.commands;
    else if (lenient) commands = [];
    else throw new ResponsesError('Upstream returned invalid shell tool arguments.', null, 'upstream_protocol_error', 502);
    return {
      type: 'shell_call',
      action: {
        commands,
        ...(Number.isSafeInteger(argsObj.timeout_ms) && argsObj.timeout_ms > 0 ? { timeout_ms: argsObj.timeout_ms } : {}),
        ...(Number.isSafeInteger(argsObj.max_output_length) && argsObj.max_output_length > 0 ? { max_output_length: argsObj.max_output_length } : {}),
      },
    };
  }
  const validOp = ['create_file', 'update_file', 'delete_file'].includes(argsObj.type)
    && typeof argsObj.path === 'string' && argsObj.path.length > 0
    && (argsObj.type === 'delete_file' || typeof argsObj.diff === 'string');
  if (!validOp && !lenient) {
    throw new ResponsesError('Upstream returned invalid apply_patch tool arguments.', null, 'upstream_protocol_error', 502);
  }
  return {
    type: 'apply_patch_call',
    operation: validOp
      ? { type: argsObj.type, path: argsObj.path, ...(argsObj.type !== 'delete_file' ? { diff: argsObj.diff } : {}) }
      : { type: 'update_file', path: typeof argsObj.path === 'string' ? argsObj.path : '', diff: '' },
  };
}
