import { createHash } from 'node:crypto';
import { invalid, unsupported } from '../standard/errors.mjs';

const serialInstruction = 'Make at most one function call in each response. Wait for its result before deciding what to call next.';
const searchTypes = new Set(['web_search', 'web_search_preview', 'web_search_preview_2025_03_11']);
const qualified = tool => tool.namespace ? `${tool.namespace}.${tool.name}` : tool.name;

function flatten(tools) {
  return tools.flatMap(tool => {
    if (tool.type === 'namespace') return tool.tools.map(child => ({ ...child, namespace: tool.name }));
    if (tool.type === 'tool_search') return [{ ...tool, name: 'tool_search' }];
    if (tool.type === 'shell') return [{ ...tool, name: 'shell' }];
    if (tool.type === 'apply_patch') return [{ ...tool, name: 'apply_patch' }];
    return [tool];
  });
}

function matches(tool, selector) {
  if (selector.type === 'namespace') return tool.namespace === selector.name;
  if (searchTypes.has(selector.type)) return searchTypes.has(tool.type);
  return tool.type === selector.type && tool.namespace === selector.namespace &&
    (selector.name == null || tool.name === selector.name);
}

function select(tools, choice) {
  if (choice === 'none') return [];
  if (!choice || typeof choice === 'string') return tools;
  const selectors = choice.type === 'allowed_tools' ? choice.tools : [choice];
  if (!selectors.length || selectors.some(s => !tools.some(t => matches(t, s)))) {
    invalid('tool_choice', 'Tool selection must reference declared tools.');
  }
  return tools.filter(t => selectors.some(s => matches(t, s)));
}

function encodeWireName(raw, reserved, used) {
  let wire = raw.replace(/^[0-9-]/, '_$&');
  if (wire.length > 128 || (wire !== raw && reserved.has(wire)) || used.has(wire)) {
    let i = 0;
    do {
      const hash = createHash('sha256').update(JSON.stringify([raw, i++])).digest('hex').slice(0, 12);
      wire = raw.replace(/^[0-9-]/, '_$&').slice(0, 115) + '_' + hash;
    } while (reserved.has(wire) || used.has(wire));
  }
  return wire;
}

// Reserve unchanged names before assigning aliases, independent of declaration order.
function buildNames(functions) {
  const names = new Map();
  const reserved = new Set();
  const used = new Set();
  for (const fn of functions) {
    const name = qualified(fn);
    if (reserved.has(name)) invalid('tools', 'Tool names must be unique within a namespace.');
    reserved.add(name);
  }
  for (const raw of [...reserved].sort()) {
    const wire = encodeWireName(raw, reserved, used);
    used.add(wire);
    names.set(raw, wire);
  }
  const wireName = (name, namespace) => {
    const raw = namespace ? `${namespace}.${name}` : name;
    const existing = names.get(raw);
    if (existing !== undefined) return existing;
    const wire = encodeWireName(raw, reserved, used);
    used.add(wire);
    names.set(raw, wire);
    return wire;
  };
  return { names, wireName };
}

function declaration(tool, name) {
  const fn = { name };
  if (tool.description) fn.description = tool.description;
  if (tool.type === 'custom') {
    fn.description = [tool.description, 'Return raw tool input as the input string.',
      tool.format && JSON.stringify(tool.format)].filter(Boolean).join('\n');
    fn.parametersJsonSchema = { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] };
  } else if (tool.type === 'shell') {
    fn.description = 'Run shell commands on the local machine and return their stdout, stderr, and exit outcome.';
    fn.parametersJsonSchema = {
      type: 'object',
      properties: {
        commands: { type: 'array', items: { type: 'string' } },
        timeout_ms: { type: 'integer' },
        max_output_length: { type: 'integer' },
      },
      required: ['commands'],
    };
  } else if (tool.type === 'apply_patch') {
    fn.description = 'Create, update, or delete a file locally using a V4A diff.';
    fn.parametersJsonSchema = {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['create_file', 'update_file', 'delete_file'] },
        path: { type: 'string' },
        diff: { type: 'string' },
      },
      required: ['type', 'path'],
    };
  } else if (tool.parameters != null) {
    fn.parametersJsonSchema = tool.parameters;
  }
  return fn;
}

// Input is a validated Responses request with configuration updates already resolved.
export function geminiTools(body) {
  const all = flatten(body.tools ?? []);
  const choice = body.tool_choice ?? 'auto';
  const selected = select(all, choice);
  const builtin = selected.filter(t => searchTypes.has(t.type) || t.type === 'code_interpreter');
  if (body.max_tool_calls != null && builtin.length) {
    unsupported('max_tool_calls', 'The upstream executes built-in tools without a configurable call limit.');
  }
  const callable = t => ['custom', 'function', 'tool_search', 'shell', 'apply_patch'].includes(t.type);
  const { names, wireName } = buildNames(all.filter(callable));
  const declarations = [];
  const byName = new Map();
  for (const tool of selected.filter(callable)) {
    const name = names.get(qualified(tool));
    declarations.push(declaration(tool, name));
    byName.set(name, tool);
  }
  const tools = [];
  if (builtin.some(t => searchTypes.has(t.type))) tools.push({ googleSearch: {} });
  if (builtin.some(t => t.type === 'code_interpreter')) tools.push({ codeExecution: {} });
  const required = choice === 'required' || choice.mode === 'required' ||
    (typeof choice === 'object' && choice.type !== 'allowed_tools');
  if (required && !selected.length) invalid('tool_choice', 'No tools are available.');
  // Gemini can force function calls (ANY) but not its built-in search or code execution.
  if (required && !declarations.length) unsupported('tool_choice', 'Gemini cannot be required to use a built-in tool.');
  const config = {};
  if (declarations.length) {
    tools.push({ functionDeclarations: declarations });
    if (builtin.length) config.includeServerSideToolInvocations = true;
    const calling = { mode: required ? 'ANY' : 'AUTO' };
    if (required && typeof choice === 'object') calling.allowedFunctionNames = [...byName.keys()];
    config.functionCallingConfig = calling;
  }
  const serial = body.parallel_tool_calls === false && declarations.length > 0;
  return {
    request: { ...(tools.length && { tools }), ...(declarations.length && { toolConfig: config }) },
    byName, names, wireName, serial, instruction: serial ? serialInstruction : undefined,
  };
}

export function geminiChatTools(chat) {
  const convertTool = tool => ({ type: tool.type, ...tool[tool.type] });
  const tools = (chat.tools ?? []).map(convertTool);
  if (chat.web_search_options != null) tools.push({ type: 'web_search' });
  let tool_choice = chat.tool_choice;
  if (tool_choice && typeof tool_choice === 'object') {
    if (tool_choice.type === 'allowed_tools') {
      tool_choice = {
        type: 'allowed_tools',
        mode: tool_choice.allowed_tools.mode,
        tools: tool_choice.allowed_tools.tools.map(t => ({ type: t.type, name: t[t.type].name })),
      };
    } else {
      tool_choice = { type: tool_choice.type, name: tool_choice[tool_choice.type].name };
    }
  }
  return geminiTools({
    tools,
    tool_choice,
    parallel_tool_calls: chat.parallel_tool_calls,
  });
}

// Instantiate once per response and apply before delivery and state capture.
// Feed complete function calls, not individual argument fragments.
export function selectParts(serial) {
  let delivered = false;
  return parts => {
    if (!serial) return parts;
    return parts.filter(part => {
      if (!part.functionCall) return true;
      if (delivered) return false;
      delivered = true;
      return true;
    });
  };
}
