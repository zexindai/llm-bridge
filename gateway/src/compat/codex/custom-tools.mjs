// Emulate Responses custom tools with function tools for upstreams that reject standard
// Chat custom tools (DESIGN §15 item 11). The core maps custom tools one-to-one; this
// rewrite runs before core validation and is undone on the core's output.
import { object } from '../../utils.mjs';

const keyOf = (name, namespace) => namespace ? `${namespace}.${name}` : name;

function asFunction(tool) {
  const format = tool.format;
  const rule = format?.type === 'grammar' && typeof format.definition === 'string'
    ? `The input must match this ${format.syntax ?? ''} grammar:\n${format.definition}`
    : 'The input is free-form text.';
  return {
    type: 'function',
    name: tool.name,
    description: [tool.description, `Put the tool's complete raw input in the "input" string argument. ${rule}`].filter(Boolean).join('\n\n'),
    parameters: {
      type: 'object',
      properties: { input: { type: 'string', description: 'The raw tool input.' } },
      required: ['input'],
      additionalProperties: false,
    },
  };
}

function inputOf(argumentsText) {
  try {
    const value = JSON.parse(argumentsText);
    return object(value) && typeof value.input === 'string' ? value.input : '';
  } catch {
    return '';
  }
}

export function customToolsAsFunctions() {
  const converted = new Set();
  const callIds = new Set();
  const itemIds = new Set();
  let original = null;
  let sequence = 0;

  const isConverted = (name, namespace) => converted.has(keyOf(name, namespace));

  function toCustomItem(item) {
    if (item?.type !== 'function_call' || !isConverted(item.name, item.namespace)) return item;
    const { arguments: args, ...rest } = item;
    return { ...rest, type: 'custom_tool_call', input: inputOf(args) };
  }

  function restoreResponse(response) {
    if (!object(response)) return response;
    response.tools = original.tools;
    response.tool_choice = original.tool_choice;
    if (Array.isArray(response.output)) response.output = response.output.map(toCustomItem);
    return response;
  }

  function convertTools(tools, namespace) {
    return tools.map(tool => {
      if (tool?.type === 'namespace' && Array.isArray(tool.tools)) {
        return { ...tool, tools: convertTools(tool.tools, tool.name) };
      }
      if (tool?.type !== 'custom') return tool;
      converted.add(keyOf(tool.name, namespace));
      return asFunction(tool);
    });
  }

  function convertSelector(selector) {
    return selector?.type === 'custom' && isConverted(selector.name, selector.namespace)
      ? { ...selector, type: 'function' } : selector;
  }

  return {
    rewrite(body) {
      if (!object(body) || !Array.isArray(body.tools)) return body;
      const tools = convertTools(body.tools);
      if (!converted.size) return body;
      original = { tools: body.tools, tool_choice: body.tool_choice ?? 'auto' };
      const next = { ...body, tools };
      if (Array.isArray(body.input)) {
        next.input = body.input.map(item => {
          if (item?.type === 'custom_tool_call' && isConverted(item.name, item.namespace)) {
            callIds.add(item.call_id);
            const { input, ...rest } = item;
            return { ...rest, type: 'function_call', arguments: JSON.stringify({ input }) };
          }
          if (item?.type === 'custom_tool_call_output' && callIds.has(item.call_id)) {
            return { ...item, type: 'function_call_output' };
          }
          return item;
        });
      }
      const choice = body.tool_choice;
      if (object(choice)) {
        next.tool_choice = choice.type === 'allowed_tools' && Array.isArray(choice.tools)
          ? { ...choice, tools: choice.tools.map(convertSelector) }
          : convertSelector(choice);
      }
      return next;
    },

    events(list) {
      if (!original) return list;
      const out = [];
      for (const event of list) {
        if (event.response) restoreResponse(event.response);
        if ((event.type === 'response.output_item.added' || event.type === 'response.output_item.done')
          && event.item?.type === 'function_call' && isConverted(event.item.name, event.item.namespace)) {
          itemIds.add(event.item.id);
          out.push({ ...event, item: toCustomItem(event.item) });
        } else if (event.type === 'response.function_call_arguments.delta' && itemIds.has(event.item_id)) {
          // The JSON wrapper cannot be streamed as raw input; the full input is sent at .done.
        } else if (event.type === 'response.function_call_arguments.done' && itemIds.has(event.item_id)) {
          const input = inputOf(event.arguments);
          const base = { item_id: event.item_id, output_index: event.output_index };
          if (input) out.push({ type: 'response.custom_tool_call_input.delta', ...base, delta: input });
          out.push({ type: 'response.custom_tool_call_input.done', ...base, input });
        } else {
          out.push(event);
        }
      }
      // Keep sequence numbers contiguous after dropping or adding events.
      return out.map(event => ({ ...event, sequence_number: sequence++ }));
    },

    result(response) {
      return original ? restoreResponse(response) : response;
    },
  };
}
