import { ChatEvents } from '../standard/chat-events.mjs';
import { ResponsesError } from '../standard/errors.mjs';
import { id } from '../standard/responses-events.mjs';
import { validHttpUrl } from '../gemini/grounding.mjs';
import { object } from '../utils.mjs';
import { sealChatGPTReasoningId } from './state.mjs';

const isCount = value => Number.isSafeInteger(value) && value >= 0;
const count = value => isCount(value) ? value : 0;

export function responsesToChatUsage(u) {
  if (!object(u)) return null;
  const prompt_tokens = count(u.input_tokens);
  const completion_tokens = count(u.output_tokens);
  const total_tokens = isCount(u.total_tokens) ? u.total_tokens : prompt_tokens + completion_tokens;
  return {
    prompt_tokens,
    completion_tokens,
    total_tokens,
    prompt_tokens_details: { cached_tokens: count(u.input_tokens_details?.cached_tokens) },
    completion_tokens_details: { reasoning_tokens: count(u.output_tokens_details?.reasoning_tokens) },
  };
}

function toChatCitation(annotation) {
  if (annotation?.type !== 'url_citation' || !validHttpUrl(annotation.url)
    || !Number.isSafeInteger(annotation.start_index) || !Number.isSafeInteger(annotation.end_index)
    || annotation.start_index < 0 || annotation.end_index < annotation.start_index) {
    return null;
  }
  return {
    type: 'url_citation',
    url_citation: {
      url: annotation.url,
      title: typeof annotation.title === 'string' && annotation.title ? annotation.title : annotation.url,
      start_index: annotation.start_index,
      end_index: annotation.end_index,
    },
  };
}

export class ChatGPTToChatStream {
  constructor(body, { canonicalModel, clientKey } = {}) {
    this.events = new ChatEvents(body, { model: canonicalModel });
    this.canonicalModel = canonicalModel;
    this.clientKey = clientKey;
    this.pendingReasoning = [];
    this.toolIndexByOutput = new Map();
    this.toolIndexByItemId = new Map();
    this.terminalSeen = false;
  }

  get hasText() {
    return this.events.hasText;
  }

  get usage() {
    return this.events.usage;
  }

  #lookupToolIndex(ev) {
    if (ev.item_id != null && this.toolIndexByItemId.has(ev.item_id)) {
      return this.toolIndexByItemId.get(ev.item_id);
    }
    return this.toolIndexByOutput.get(ev.output_index);
  }

  push(ev) {
    if (!object(ev)) return;
    const type = ev.type;

    if (type === 'response.output_text.delta') {
      if (typeof ev.delta === 'string') this.events.pushText(ev.delta);
      return;
    }

    if (type === 'response.refusal.delta') {
      if (typeof ev.delta === 'string') this.events.pushRefusal(ev.delta);
      return;
    }

    if (type === 'response.output_text.annotation.added') {
      const citation = toChatCitation(ev.annotation);
      if (citation) this.events.pushAnnotations([citation]);
      return;
    }

    if (type === 'response.output_item.added') {
      const item = ev.item;
      if (item?.type === 'function_call' || item?.type === 'custom_tool_call') {
        const rawCallId = typeof item.call_id === 'string' && item.call_id.length ? item.call_id : id('call');
        const sealedId = this.pendingReasoning.length
          ? sealChatGPTReasoningId({ callId: rawCallId, reasoning: this.pendingReasoning }, { key: this.clientKey, model: this.canonicalModel })
          : rawCallId;
        this.pendingReasoning = [];
        const toolIndex = this.events.startToolCall({
          id: sealedId,
          type: item.type === 'custom_tool_call' ? 'custom' : 'function',
          name: item.name,
          arguments: '',
          input: '',
        });
        if (ev.output_index != null) this.toolIndexByOutput.set(ev.output_index, toolIndex);
        if (item.id) this.toolIndexByItemId.set(item.id, toolIndex);
      }
      return;
    }

    if (type === 'response.function_call_arguments.delta' || type === 'response.custom_tool_call_input.delta') {
      const toolIndex = this.#lookupToolIndex(ev);
      if (toolIndex !== undefined && typeof ev.delta === 'string') {
        this.events.appendToolCallDelta(toolIndex, ev.delta);
      }
      return;
    }

    if (type === 'response.output_item.done') {
      const item = ev.item;
      if (item?.type === 'reasoning' && typeof item.encrypted_content === 'string' && item.encrypted_content.length) {
        this.pendingReasoning.push(item);
        return;
      }
      if (item?.type === 'function_call' || item?.type === 'custom_tool_call') {
        const toolIndex = this.#lookupToolIndex(ev);
        if (toolIndex !== undefined) {
          const entry = this.events.toolCalls[toolIndex];
          if (item.type === 'custom_tool_call' && !entry.custom.input && typeof item.input === 'string' && item.input) {
            this.events.appendToolCallDelta(toolIndex, item.input);
          } else if (item.type === 'function_call' && !entry.function.arguments && typeof item.arguments === 'string' && item.arguments) {
            this.events.appendToolCallDelta(toolIndex, item.arguments);
          }
        }
      }
      return;
    }

    if (type === 'response.completed') {
      this.terminalSeen = true;
      this.events.finish('stop', responsesToChatUsage(ev.response?.usage));
      return;
    }

    if (type === 'response.incomplete') {
      this.terminalSeen = true;
      const reason = ev.response?.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length';
      this.events.finish(reason, responsesToChatUsage(ev.response?.usage));
      return;
    }

    if (type === 'response.failed' || type === 'error') {
      const message = ev.error?.message ?? ev.response?.error?.message ?? 'Upstream Responses stream failed.';
      throw new ResponsesError(message, null, 'upstream_stream_error', 502);
    }
  }

  finish() {
    if (!this.terminalSeen) {
      throw new ResponsesError('Upstream stream ended before completion.', null, 'upstream_stream_error', 502);
    }
  }

  drain() {
    return this.events.drain();
  }

  completion() {
    return this.events.completion();
  }
}

export function fromChatGPTResponse(payload, body, { canonicalModel, clientKey } = {}) {
  if (!object(payload) || payload.status === 'failed') {
    throw new ResponsesError(
      payload?.error?.message ?? 'Upstream Responses request failed.',
      null,
      'upstream_protocol_error',
      502,
    );
  }
  const events = new ChatEvents(body, { model: canonicalModel });
  let pendingReasoning = [];

  for (const item of Array.isArray(payload.output) ? payload.output : []) {
    if (item?.type === 'reasoning' && typeof item.encrypted_content === 'string' && item.encrypted_content.length) {
      pendingReasoning.push(item);
      continue;
    }
    if (item?.type === 'message') {
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if (part?.type === 'output_text') {
          if (typeof part.text === 'string' && part.text) events.pushText(part.text);
          const citations = (Array.isArray(part.annotations) ? part.annotations : []).map(toChatCitation).filter(Boolean);
          if (citations.length) events.pushAnnotations(citations);
        } else if (part?.type === 'refusal' && typeof part.refusal === 'string' && part.refusal) {
          events.pushRefusal(part.refusal);
        }
      }
      continue;
    }
    if (item?.type === 'function_call' || item?.type === 'custom_tool_call') {
      const rawCallId = typeof item.call_id === 'string' && item.call_id.length ? item.call_id : id('call');
      const sealedId = pendingReasoning.length
        ? sealChatGPTReasoningId({ callId: rawCallId, reasoning: pendingReasoning }, { key: clientKey, model: canonicalModel })
        : rawCallId;
      pendingReasoning = [];
      events.startToolCall({
        id: sealedId,
        type: item.type === 'custom_tool_call' ? 'custom' : 'function',
        name: item.name,
        ...(item.type === 'custom_tool_call'
          ? { input: typeof item.input === 'string' ? item.input : '' }
          : { arguments: typeof item.arguments === 'string' ? item.arguments : '' }),
      });
    }
  }

  const reason = payload.status === 'incomplete'
    ? (payload.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length')
    : 'stop';
  events.finish(reason, responsesToChatUsage(payload.usage));
  return events.completion();
}
