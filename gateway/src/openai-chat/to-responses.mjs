import { citations, searchEvidence, webSearchItem } from './search.mjs';
import { ResponsesError } from '../standard/errors.mjs';
import { ResponseEvents, id, responseEnvelope } from '../standard/responses-events.mjs';
import { object } from '../utils.mjs';
import { clientCallFields, clientCallTypes, clientTools } from '../shared/client-tools.mjs';

const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;

function usage(value) {
  if (!object(value)) return null;
  const input = tokenCount(value.prompt_tokens);
  const output = tokenCount(value.completion_tokens);
  const cached = tokenCount(value.prompt_tokens_details?.cached_tokens ?? value.prompt_cache_hit_tokens);
  const reported = value.completion_tokens_details?.reasoning_tokens;
  const total = Number.isSafeInteger(value.total_tokens) && value.total_tokens >= 0 ? value.total_tokens : input + output;
  // Google AI Platform reports reasoning outside completion_tokens; Google AI Studio leaves it
  // out of completion_tokens without reporting it; OpenAI-style providers include it (gap 0).
  const gap = Math.max(total - input - output, 0);
  const reasoning = Number.isSafeInteger(reported) && reported > 0 ? reported : gap;
  const outputWithReasoning = output + Math.min(reasoning, gap);
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: outputWithReasoning,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: total,
  };
}

function completeResponse(response, reason, tokenUsage) {
  response.usage = usage(tokenUsage);
  if (reason === 'length' || reason === 'content_filter') {
    response.status = 'incomplete';
    response.incomplete_details = { reason: reason === 'length' ? 'max_output_tokens' : 'content_filter' };
  } else response.status = 'completed';
}

// Output only standard Responses fields; upstream extensions are not forwarded.
// Chat tool calls are { type: 'function', function: { name, arguments } } or { type: 'custom', custom: { name, input } }.
const callKind = call => call?.type === 'custom' || (call?.type == null && object(call?.custom)) ? 'custom' : 'function';
const callBody = call => call[callKind(call)];
const callText = call => callKind(call) === 'custom' ? callBody(call)?.input : callBody(call)?.arguments;

const clientPrefixes = { tool_search: 'tsc', shell: 'sh', apply_patch: 'ap' };

// A function call to a client-executed standard tool becomes its standard call item (DESIGN §7).
function clientCallItem(call, kind, incomplete) {
  let args;
  try { args = JSON.parse(call.function.arguments); } catch { /* handled by clientCallFields */ }
  return { id: id(clientPrefixes[kind]), status: incomplete ? 'incomplete' : 'completed', call_id: call.id,
    ...clientCallFields(kind, args, incomplete) };
}

function callItem(call, incomplete = false, toolNames = new Map()) {
  const custom = callKind(call) === 'custom';
  const name = callBody(call)?.name;
  if (typeof call?.id !== 'string' || !call.id || typeof name !== 'string' || !name || typeof callText(call) !== 'string') {
    throw new ResponsesError('Upstream returned an invalid tool call.', null, 'upstream_protocol_error', 502);
  }
  const kind = !custom ? toolNames.get(name)?.kind : undefined;
  if (kind) return clientCallItem(call, kind, incomplete);
  return { id: id(custom ? 'ctc' : 'fc'), type: custom ? 'custom_tool_call' : 'function_call', status: incomplete ? 'incomplete' : 'completed',
    call_id: call.id, ...(toolNames.get(name) ?? { name }), ...(custom ? { input: callText(call) } : { arguments: callText(call) }) };
}

function choiceOf(value) {
  const choice = value?.choices?.find(choice => choice?.index === 0) ?? value?.choices?.[0];
  if (!object(choice) || !['stop', 'length', 'tool_calls', 'function_call', 'content_filter'].includes(choice.finish_reason)) {
    throw new ResponsesError('Upstream returned an invalid or unfinished completion.', null, 'upstream_protocol_error', 502);
  }
  return choice;
}

export function fromChatResponse(value, body, toolNames = new Map()) {
  const choice = choiceOf(value);
  const message = choice.message;
  if (!object(message)) throw new ResponsesError('Upstream returned no message.', null, 'upstream_protocol_error', 502);
  const response = responseEnvelope(body);
  const incomplete = ['length', 'content_filter'].includes(choice.finish_reason);
  const evidence = searchEvidence(message);
  if (evidence) response.output.push(webSearchItem(evidence));
  if (message.reasoning_content) response.output.push({ id: id('rs'), type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: message.reasoning_content }] });
  if (typeof message.content === 'string' && message.content.length) response.output.push({ id: id('msg'), type: 'message', status: incomplete ? 'incomplete' : 'completed',
    role: 'assistant', content: [{ type: 'output_text', text: message.content, annotations: citations(message.annotations), logprobs: choice.logprobs?.content ?? [] }] });
  if (typeof message.refusal === 'string' && message.refusal) response.output.push({ id: id('msg'), type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'refusal', refusal: message.refusal }] });
  for (const call of message.tool_calls ?? []) response.output.push(callItem(call, incomplete, toolNames));
  completeResponse(response, choice.finish_reason, value.usage);
  return response;
}

// One accumulator serves both streaming and final response construction. Events are
// drained after each upstream SSE frame so the HTTP writer can apply backpressure.
export class ResponsesStream extends ResponseEvents {
  constructor(body, toolNames = new Map()) {
    super(body);
    this.toolNames = toolNames;
    this.calls = new Map();
    this.annotations = new Map();
  }
  part(type, text, stateName, logprobs = []) {
    let state = this[stateName];
    if (!state) {
      state = this[stateName] = this.add(type === 'reasoning_text'
        ? { id: id('rs'), type: 'reasoning', summary: [], content: [] }
        : { id: id('msg'), type: 'message', role: 'assistant', status: 'in_progress', content: [] });
      state.item.content.push(type === 'refusal' ? { type, refusal: '' } : { type, text: '', ...(type === 'output_text' ? { annotations: [], logprobs: [] } : {}) });
      this.emit('response.content_part.added', { item_id: state.item.id, output_index: state.output_index, content_index: 0, part: state.item.content[0] });
    }
    const field = type === 'refusal' ? 'refusal' : 'text';
    state.item.content[0][field] += text;
    if (type === 'output_text') state.item.content[0].logprobs.push(...logprobs);
    this.emit(`response.${type}.delta`, { item_id: state.item.id, output_index: state.output_index, content_index: 0, delta: text, ...(type === 'output_text' ? { logprobs } : {}) });
  }
  captureSearch(value) {
    const evidence = searchEvidence(value);
    if (!evidence) return;
    for (const annotation of evidence.annotations) this.annotations.set(JSON.stringify(annotation), annotation);
    if (!this.search) {
      const item = webSearchItem(evidence);
      item.status = 'in_progress';
      this.search = this.add(item);
      this.emit('response.web_search_call.in_progress', { item_id: item.id, output_index: this.search.output_index });
      this.emit('response.web_search_call.searching', { item_id: item.id, output_index: this.search.output_index });
    }
    const action = this.search.item.action;
    action.queries = [...new Set([...(action.queries ?? []), ...evidence.queries])];
    action.query = action.queries[0] ?? '';
    action.sources = [...new Map([...action.sources, ...evidence.annotations.map(source => ({ type: 'url', url: source.url, title: source.title }))]
      .map(source => [source.url, source])).values()];
  }
  flushAnnotations() {
    if (!this.message || this.annotations.size <= this.message.item.content[0].annotations.length) return;
    const state = this.message;
    const annotations = state.item.content[0].annotations;
    for (const annotation of [...this.annotations.values()].slice(annotations.length)) {
      const annotation_index = annotations.length;
      annotations.push(annotation);
      this.emit('response.output_text.annotation.added', { item_id: state.item.id, output_index: state.output_index,
        content_index: 0, annotation_index, annotation });
    }
  }
  push(chunk) {
    if (!object(chunk) || chunk.error) throw new ResponsesError('Upstream returned a stream error.', null, 'upstream_stream_error', 502);
    if (chunk.usage) this.tokenUsage = chunk.usage;
    const choice = chunk.choices?.find(choice => choice.index === 0);
    if (!choice) return;
    if (this.finishReason) throw new ResponsesError('Upstream sent data after the completion finished.', null, 'upstream_protocol_error', 502);
    const delta = choice.delta ?? {};
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) this.part('reasoning_text', delta.reasoning_content, 'reasoning');
    if (typeof delta.content === 'string' && delta.content) this.part('output_text', delta.content, 'message', choice.logprobs?.content ?? []);
    this.captureSearch(delta);
    this.captureSearch(chunk);
    this.flushAnnotations();
    if (typeof delta.refusal === 'string' && delta.refusal) this.part('refusal', delta.refusal, 'refusal');
    for (const call of delta.tool_calls ?? []) {
      if (!Number.isSafeInteger(call.index) || call.index < 0) throw new ResponsesError('Upstream tool call has no valid index.', null, 'upstream_protocol_error', 502);
      const kind = callKind(call);
      let state = this.calls.get(call.index);
      if (!state) {
        state = { call: { id: '', type: kind, [kind]: { name: '', [kind === 'custom' ? 'input' : 'arguments']: '' } }, emitted: 0 };
        this.calls.set(call.index, state);
      }
      if (state.call.type !== kind) throw new ResponsesError('Upstream changed a tool call type mid-stream.', null, 'upstream_protocol_error', 502);
      const body = state.call[kind];
      const textField = kind === 'custom' ? 'input' : 'arguments';
      if (call.id) state.call.id = call.id;
      if (call[kind]?.name) body.name += call[kind].name;
      if (typeof call[kind]?.[textField] === 'string') body[textField] += call[kind][textField];
      const clientKind = kind === 'function' ? this.toolNames.get(body.name)?.kind : undefined;
      if (!state.item && state.call.id && body.name && clientKind) {
        // Arguments are needed to build the item; reserve its position now and fill it at finish.
        state.client = clientKind;
        Object.assign(state, this.add({ id: id(clientPrefixes[clientKind]), type: clientTools[clientKind].call, status: 'in_progress', call_id: state.call.id }));
      } else if (!state.item && state.call.id && body.name) {
        const custom = kind === 'custom';
        Object.assign(state, this.add({ id: id(custom ? 'ctc' : 'fc'), type: custom ? 'custom_tool_call' : 'function_call', status: 'in_progress',
          call_id: state.call.id, ...(this.toolNames.get(body.name) ?? { name: body.name }), [textField]: '' }));
      }
      if (state.item && !state.client) {
        const text = body[textField].slice(state.emitted);
        state.item[textField] += text;
        state.emitted = body[textField].length;
        if (text) this.emit(kind === 'custom' ? 'response.custom_tool_call_input.delta' : 'response.function_call_arguments.delta',
          { item_id: state.item.id, output_index: state.output_index, delta: text });
      }
    }
    if (choice.finish_reason != null) {
      choiceOf({ choices: [choice] });
      this.finishReason = choice.finish_reason;
    }
  }
  finish() {
    if (this.finished) return;
    if (!this.finishReason) throw new ResponsesError('Upstream stream ended without a finish reason.', null, 'upstream_stream_error', 502);
    // Validate every tool before emitting any successful completion events.
    const incomplete = ['length', 'content_filter'].includes(this.finishReason);
    for (const state of this.calls.values()) {
      const item = callItem(state.call, incomplete, this.toolNames);
      if (!state.item) throw new ResponsesError('Upstream returned an incomplete tool call.', null, 'upstream_protocol_error', 502);
      if (state.client) {
        const { id: _id, status: _status, ...fields } = item;
        Object.assign(state.item, fields);
      }
    }
    for (const [output_index, item] of this.response.output.entries()) {
      if (item.type === 'function_call' || item.type === 'custom_tool_call') {
        const custom = item.type === 'custom_tool_call';
        this.emit(custom ? 'response.custom_tool_call_input.done' : 'response.function_call_arguments.done',
          { item_id: item.id, output_index, [custom ? 'input' : 'arguments']: item[custom ? 'input' : 'arguments'] });
        item.status = incomplete ? 'incomplete' : 'completed';
      } else if (clientCallTypes.has(item.type)) {
        item.status = incomplete ? 'incomplete' : 'completed';
      } else if (item.type === 'web_search_call') {
        item.status = incomplete ? 'incomplete' : 'completed';
        if (!incomplete) this.emit('response.web_search_call.completed', { item_id: item.id, output_index });
      } else {
        const part = item.content[0];
        this.emit(`response.${part.type}.done`, { item_id: item.id, output_index, content_index: 0,
          [part.type === 'refusal' ? 'refusal' : 'text']: part[part.type === 'refusal' ? 'refusal' : 'text'], ...(part.type === 'output_text' ? { logprobs: part.logprobs } : {}) });
        this.emit('response.content_part.done', { item_id: item.id, output_index, content_index: 0, part });
        if (item.type === 'message') item.status = incomplete ? 'incomplete' : 'completed';
      }
      this.emit('response.output_item.done', { output_index, item });
    }
    completeResponse(this.response, this.finishReason, this.tokenUsage);
    this.emit(`response.${this.response.status}`, { response: this.response });
    this.finished = true;
  }
  fail(code, message) {
    if (this.finished) return;
    this.response.status = 'failed';
    this.response.error = { code, message };
    this.response.usage = usage(this.tokenUsage);
    this.emit('response.failed', { response: this.response });
    this.finished = true;
  }
}
