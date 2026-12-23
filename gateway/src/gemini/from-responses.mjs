import { invalid, unsupported } from '../standard/errors.mjs';
import { object } from '../utils.mjs';
import { developerParts, functionResponsePart, pushTurn, responsesContentParts } from './content.mjs';
import { SKIP_THOUGHT_SIGNATURE, openTurnState, unwrapLegacyCallId } from './state.mjs';
import { geminiThinking } from './thinking.mjs';
import { geminiTools } from './tools.mjs';

const CALL_TYPES = new Set(['function_call', 'custom_tool_call', 'tool_search_call', 'shell_call', 'apply_patch_call']);
const SERVER_TOOL_TYPES = new Set(['web_search_call', 'code_interpreter_call']);

function isModelItem(item) {
  const type = item.type ?? 'message';
  return (type === 'message' && item.role === 'assistant')
    || type === 'reasoning'
    || CALL_TYPES.has(type)
    || SERVER_TOOL_TYPES.has(type);
}

function pureTextOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  let out = '';
  for (const part of content) {
    if (part.type === 'output_text' || part.type === 'input_text') out += part.text;
    else if (part.type === 'refusal') out += part.refusal;
    else return null;
  }
  return out;
}

function parseCallArgs(item, path) {
  if (item.type === 'custom_tool_call') return { input: item.input };
  if (item.type === 'tool_search_call') return item.arguments;
  if (item.type === 'shell_call') return item.action;
  if (item.type === 'apply_patch_call') return item.operation;
  let parsed;
  try { parsed = JSON.parse(item.arguments); }
  catch { invalid(path + '.arguments', 'Expected a JSON object string.'); }
  if (!object(parsed)) invalid(path + '.arguments', 'Expected a JSON object string.');
  return parsed;
}

function restoreModelTurn(turnEntries, { contents, toolPlan, callMeta, usedWireIds, context }) {
  const entries = turnEntries.map(entry => {
    const type = entry.item.type ?? 'message';
    if (type === 'reasoning') {
      return {
        ...entry,
        type,
        state: entry.item.encrypted_content != null ? openTurnState(entry.item.encrypted_content, context) : null,
      };
    }
    if (CALL_TYPES.has(type)) {
      const wireName = type === 'tool_search_call'
        ? toolPlan.wireName('tool_search')
        : type === 'shell_call'
          ? toolPlan.wireName('shell')
          : type === 'apply_patch_call'
            ? toolPlan.wireName('apply_patch')
            : toolPlan.wireName(entry.item.name, entry.item.namespace);
      return { ...entry, type, wireName };
    }
    return { ...entry, type };
  });

  const beforeStates = new Map();
  const afterStates = new Map();
  const standaloneParts = new Map();

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.type !== 'reasoning' || !entry.state) continue;
    const state = entry.state;

    if (state.pos === 'before' && state.kind === 'function_call') {
      let nextIdx = i + 1;
      while (nextIdx < entries.length && entries[nextIdx].type === 'reasoning') nextIdx++;
      const next = entries[nextIdx];
      if (next && CALL_TYPES.has(next.type) && !beforeStates.has(nextIdx)
        && state.id === next.item.call_id && state.name === next.wireName) {
        beforeStates.set(nextIdx, state);
      }
      continue;
    }

    if (state.pos === 'after') {
      let prevIdx = i - 1;
      while (prevIdx >= 0 && entries[prevIdx].type === 'reasoning') prevIdx--;
      const prev = entries[prevIdx];
      if (state.kind === 'message') {
        if (prev && prev.type === 'message' && !afterStates.has(prevIdx)) {
          const text = pureTextOf(prev.item.content);
          const totalLen = state.segments.reduce((sum, seg) => sum + seg.len, 0);
          if (text !== null && totalLen === text.length) {
            afterStates.set(prevIdx, { state, text });
            continue;
          }
        }
        if ((!prev || prev.type !== 'message')
          && state.segments.length === 1 && state.segments[0].len === 0 && state.segments[0].sig) {
          standaloneParts.set(i, { text: '', thoughtSignature: state.segments[0].sig });
        }
      } else if (prev && prev.type === state.kind && !afterStates.has(prevIdx)
        && (!prev.item.id || !state.itemId || prev.item.id === state.itemId)) {
        afterStates.set(prevIdx, state);
      }
    }
  }

  const hasRealCallSig = beforeStates.size > 0;
  const modelParts = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.type === 'reasoning') {
      const standalone = standaloneParts.get(i);
      if (standalone) modelParts.push(standalone);
      continue;
    }

    if (entry.type === 'message') {
      const bound = afterStates.get(i);
      if (bound) {
        let offset = 0;
        for (const seg of bound.state.segments) {
          const text = bound.text.slice(offset, offset + seg.len);
          offset += seg.len;
          modelParts.push({ text, ...(seg.sig ? { thoughtSignature: seg.sig } : {}) });
        }
      } else {
        modelParts.push(...responsesContentParts(entry.item.content, entry.path + '.content', { allowImages: false }));
      }
      continue;
    }

    if (CALL_TYPES.has(entry.type)) {
      const args = parseCallArgs(entry.item, entry.path);
      const bound = beforeStates.get(i);
      let wireId;
      let sig;
      if (bound) {
        wireId = bound.uid;
        sig = bound.sig;
      } else {
        const unwrapped = unwrapLegacyCallId(entry.item.call_id);
        wireId = unwrapped !== entry.item.call_id && usedWireIds.has(unwrapped)
          ? entry.item.call_id
          : unwrapped;
        if (!hasRealCallSig) sig = SKIP_THOUGHT_SIGNATURE;
      }
      if (wireId !== undefined) usedWireIds.add(wireId);
      callMeta.set(entry.item.call_id, { wireName: entry.wireName, wireId });
      modelParts.push({
        functionCall: {
          ...(wireId !== undefined ? { id: wireId } : {}),
          name: entry.wireName,
          args,
        },
        ...(sig ? { thoughtSignature: sig } : {}),
      });
      continue;
    }

    if (SERVER_TOOL_TYPES.has(entry.type)) {
      const bound = afterStates.get(i);
      if (bound) modelParts.push(...structuredClone(bound.parts));
    }
  }

  pushTurn(contents, 'model', modelParts);
}

// Input `effective` must come from validateResponses(body).
export function responsesToGemini(effective, { canonicalModel, protocol, clientKey }) {
  const toolPlan = geminiTools(effective);
  const systemParts = [];
  if (typeof effective.instructions === 'string' && effective.instructions.length) {
    systemParts.push({ text: effective.instructions });
  }

  let items = [];
  if (typeof effective.input === 'string') {
    items = [{ item: { type: 'message', role: 'user', content: effective.input }, path: 'input' }];
  } else if (Array.isArray(effective.input)) {
    let start = 0;
    while (start < effective.input.length) {
      const item = effective.input[start];
      const type = item.type ?? 'message';
      if (type !== 'message' || (item.role !== 'system' && item.role !== 'developer')) break;
      systemParts.push(...responsesContentParts(item.content, `input[${start}].content`, { allowImages: false }));
      start++;
    }
    items = effective.input.slice(start).map((item, offset) => ({ item, path: `input[${start + offset}]` }));
  }

  if (toolPlan.instruction) {
    systemParts.push({ text: toolPlan.instruction });
  }

  const contents = [];
  const callMeta = new Map();
  const usedWireIds = new Set();
  const context = { key: clientKey, model: canonicalModel, protocol };
  let turnEntries = [];

  const flushModelTurn = () => {
    if (!turnEntries.length) return;
    restoreModelTurn(turnEntries, { contents, toolPlan, callMeta, usedWireIds, context });
    turnEntries = [];
  };

  for (const entry of items) {
    const { item, path } = entry;
    const type = item.type ?? 'message';

    if (isModelItem(item)) {
      turnEntries.push(entry);
      continue;
    }

    flushModelTurn();

    if (type === 'message') {
      if (item.role === 'user') {
        pushTurn(contents, 'user', responsesContentParts(item.content, path + '.content', { allowImages: true }));
      } else {
        pushTurn(contents, 'user', developerParts(responsesContentParts(item.content, path + '.content', { allowImages: false })));
      }
    } else if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      const meta = callMeta.get(item.call_id);
      if (!meta) invalid(path + '.call_id', 'Expected a matching unanswered tool call.');
      pushTurn(contents, 'user', [functionResponsePart(item.output, {
        id: meta.wireId,
        name: meta.wireName,
        path: path + '.output',
      })]);
    } else if (type === 'tool_search_output') {
      const meta = callMeta.get(item.call_id);
      if (!meta) invalid(path + '.call_id', 'Expected a matching unanswered tool call.');
      pushTurn(contents, 'user', [{
        functionResponse: {
          ...(meta.wireId !== undefined ? { id: meta.wireId } : {}),
          name: meta.wireName,
          response: { tools: item.tools },
        },
      }]);
    } else if (type === 'shell_call_output') {
      const meta = callMeta.get(item.call_id);
      if (!meta) invalid(path + '.call_id', 'Expected a matching unanswered tool call.');
      pushTurn(contents, 'user', [{
        functionResponse: {
          ...(meta.wireId !== undefined ? { id: meta.wireId } : {}),
          name: meta.wireName,
          response: { output: item.output },
        },
      }]);
    } else if (type === 'apply_patch_call_output') {
      const meta = callMeta.get(item.call_id);
      if (!meta) invalid(path + '.call_id', 'Expected a matching unanswered tool call.');
      pushTurn(contents, 'user', [{
        functionResponse: {
          ...(meta.wireId !== undefined ? { id: meta.wireId } : {}),
          name: meta.wireName,
          response: {
            status: item.status,
            ...(item.output != null ? { output: item.output } : {}),
          },
        },
      }]);
    }
  }
  flushModelTurn();

  if (!contents.length) {
    invalid('input', 'At least one conversation item is required.');
  }

  const generationConfig = {};
  if (effective.max_output_tokens != null) generationConfig.maxOutputTokens = effective.max_output_tokens;
  if (effective.temperature != null) generationConfig.temperature = effective.temperature;
  if (effective.top_p != null) generationConfig.topP = effective.top_p;

  const thinkingConfig = geminiThinking({
    model: canonicalModel,
    effort: effective.reasoning?.effort,
    summary: effective.reasoning?.summary,
    param: 'reasoning.effort',
  });
  if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;

  // Gemini has no verbosity control; only the standard default (medium) can be honored.
  if (effective.text?.verbosity != null && effective.text.verbosity !== 'medium') {
    unsupported('text.verbosity', 'Gemini does not support verbosity control.');
  }

  const format = effective.text?.format;
  if (format?.type === 'json_object') {
    generationConfig.responseMimeType = 'application/json';
  } else if (format?.type === 'json_schema') {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseJsonSchema = format.schema;
  }

  const request = {
    ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}),
    contents,
    ...toolPlan.request,
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
  };

  return {
    request,
    tools: toolPlan,
    includeSources: effective.include?.includes('web_search_call.action.sources') ?? false,
  };
}
