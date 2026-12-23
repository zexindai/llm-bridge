import { invalid, unsupported } from '../standard/errors.mjs';
import { object } from '../utils.mjs';
import { chatContentParts, chatToolResponsePart, developerParts, pushTurn } from './content.mjs';
import { SKIP_THOUGHT_SIGNATURE, openChatToolId } from './state.mjs';
import { geminiThinking } from './thinking.mjs';
import { geminiChatTools } from './tools.mjs';

function parseCallArgs(call, path) {
  if (call.type === 'custom') return { input: call.custom.input };
  let parsed;
  try { parsed = JSON.parse(call.function.arguments); }
  catch { invalid(path + '.function.arguments', 'Expected a JSON object string.'); }
  if (!object(parsed)) invalid(path + '.function.arguments', 'Expected a JSON object string.');
  return parsed;
}

function flushAssistantMessages(batch, { contents, toolPlan, callMeta, usedWireIds, context }) {
  if (!batch.length) return;

  const callPlans = [];
  for (const entry of batch) {
    const { msg, path } = entry;
    const calls = [];
    for (let i = 0; i < (msg.tool_calls?.length ?? 0); i++) {
      const call = msg.tool_calls[i];
      const name = call.type === 'custom' ? call.custom.name : call.function.name;
      const wireName = toolPlan.wireName(name);
      const unwrapped = openChatToolId(call.id, { ...context, name: wireName });
      calls.push({ call, callPath: `${path}.tool_calls[${i}]`, wireName, unwrapped });
    }
    callPlans.push(calls);
  }

  const hasRealCallSig = callPlans.some(calls => calls.some(c => c.unwrapped.matched && c.unwrapped.sig));
  const modelParts = [];

  for (let m = 0; m < batch.length; m++) {
    const { msg, path } = batch[m];
    if (msg.content != null && !(typeof msg.content === 'string' && !msg.content.length && msg.tool_calls?.length)) {
      modelParts.push(...chatContentParts(msg.content, path + '.content', { allowImages: false }));
    }
    if (msg.refusal) modelParts.push({ text: msg.refusal });
    for (const { call, callPath, wireName, unwrapped } of callPlans[m]) {
      const args = parseCallArgs(call, callPath);
      let wireId;
      let sig;
      if (unwrapped.matched) {
        wireId = unwrapped.callId;
        sig = unwrapped.sig;
      } else {
        wireId = unwrapped.callId !== call.id && usedWireIds.has(unwrapped.callId)
          ? call.id
          : unwrapped.callId;
        if (!hasRealCallSig) sig = SKIP_THOUGHT_SIGNATURE;
      }
      if (wireId !== undefined) usedWireIds.add(wireId);
      callMeta.set(call.id, { wireName, wireId });
      modelParts.push({
        functionCall: {
          ...(wireId !== undefined ? { id: wireId } : {}),
          name: wireName,
          args,
        },
        ...(sig ? { thoughtSignature: sig } : {}),
      });
    }
  }

  pushTurn(contents, 'model', modelParts);
  batch.length = 0;
}

// Input `chat` must come from validateChat(body).
export function chatToGemini(chat, { canonicalModel, protocol, clientKey }) {
  const toolPlan = geminiChatTools(chat);
  const systemParts = [];

  let start = 0;
  while (start < chat.messages.length) {
    const msg = chat.messages[start];
    if (msg.role !== 'system' && msg.role !== 'developer') break;
    systemParts.push(...chatContentParts(msg.content, `messages[${start}].content`, { allowImages: false }));
    start++;
  }
  if (toolPlan.instruction) {
    systemParts.push({ text: toolPlan.instruction });
  }

  const contents = [];
  const callMeta = new Map();
  const usedWireIds = new Set();
  const context = { key: clientKey, model: canonicalModel, protocol };
  const assistantBatch = [];

  const flush = () => flushAssistantMessages(assistantBatch, { contents, toolPlan, callMeta, usedWireIds, context });

  for (let i = start; i < chat.messages.length; i++) {
    const msg = chat.messages[i];
    const path = `messages[${i}]`;
    if (msg.role === 'assistant') {
      assistantBatch.push({ msg, path });
      continue;
    }
    flush();
    if (msg.role === 'user') {
      pushTurn(contents, 'user', chatContentParts(msg.content, path + '.content', { allowImages: true }));
    } else if (msg.role === 'system' || msg.role === 'developer') {
      pushTurn(contents, 'user', developerParts(chatContentParts(msg.content, path + '.content', { allowImages: false })));
    } else if (msg.role === 'tool') {
      const meta = callMeta.get(msg.tool_call_id);
      if (!meta) invalid(path + '.tool_call_id', 'Expected a matching unanswered tool call.');
      pushTurn(contents, 'user', [chatToolResponsePart(msg.content, {
        id: meta.wireId,
        name: meta.wireName,
        path: path + '.content',
      })]);
    }
  }
  flush();

  if (!contents.length) {
    invalid('messages', 'At least one non-system message is required.');
  }

  const generationConfig = {};
  const maxTokens = chat.max_completion_tokens ?? chat.max_tokens;
  if (maxTokens != null) generationConfig.maxOutputTokens = maxTokens;
  if (chat.temperature != null) generationConfig.temperature = chat.temperature;
  if (chat.top_p != null) generationConfig.topP = chat.top_p;
  if (chat.seed != null) generationConfig.seed = chat.seed;
  if (chat.frequency_penalty) generationConfig.frequencyPenalty = chat.frequency_penalty;
  if (chat.presence_penalty) generationConfig.presencePenalty = chat.presence_penalty;
  if (chat.stop != null) generationConfig.stopSequences = typeof chat.stop === 'string' ? [chat.stop] : chat.stop;

  // Standard Chat has no place to return thought summaries (§6.3).
  const thinkingConfig = geminiThinking({
    model: canonicalModel,
    effort: chat.reasoning_effort,
    summary: undefined,
    param: 'reasoning_effort',
  });
  if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;

  // Gemini has no verbosity control; only the standard default (medium) can be honored.
  if (chat.verbosity != null && chat.verbosity !== 'medium') {
    unsupported('verbosity', 'Gemini does not support verbosity control.');
  }

  const format = chat.response_format;
  if (format?.type === 'json_object') {
    generationConfig.responseMimeType = 'application/json';
  } else if (format?.type === 'json_schema') {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseJsonSchema = format.json_schema.schema;
  }

  const request = {
    ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}),
    contents,
    ...toolPlan.request,
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
  };

  return { request, tools: toolPlan };
}
