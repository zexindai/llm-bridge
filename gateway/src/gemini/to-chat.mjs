import { ChatEvents } from '../standard/chat-events.mjs';
import { ResponsesError } from '../standard/errors.mjs';
import { id } from '../standard/responses-events.mjs';
import { object } from '../utils.mjs';
import { FunctionCallAssembler } from './function-call-assembler.mjs';
import { codePointLength, extractGrounding } from './grounding.mjs';
import { sealChatToolId } from './state.mjs';
import { selectParts } from './tools.mjs';
import { geminiChatUsage } from './usage.mjs';

const CONTENT_FILTER_REASONS = new Set([
  'SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII',
  'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION', 'MODEL_ARMOR',
]);

export class GeminiChatStream {
  constructor(body, { canonicalModel, protocol, clientKey, tools } = {}) {
    this.events = new ChatEvents(body, { model: canonicalModel });
    this.canonicalModel = canonicalModel;
    this.protocol = protocol;
    this.clientKey = clientKey;
    this.byName = tools?.byName ?? new Map();
    this.filterParts = selectParts(Boolean(tools?.serial));
    this.assembler = new FunctionCallAssembler();
    this.logicalParts = [];
    this.cpLength = 0;
    this.usageMetadata = null;
    this.finishReason = null;
  }

  get hasText() {
    return this.events.hasText;
  }

  get usage() {
    return this.events.usage;
  }

  emitFunctionCall(part) {
    const [selected] = this.filterParts([part]);
    if (!selected) return;

    const call = selected.functionCall;
    if (!object(call) || typeof call.name !== 'string' || !call.name.length) {
      throw new ResponsesError('Upstream returned an invalid function call.', null, 'upstream_protocol_error', 502);
    }
    const tool = this.byName.get(call.name) ?? { type: 'function', name: call.name };
    const upstreamId = typeof call.id === 'string' && call.id.length ? call.id : undefined;
    const callId = upstreamId ?? id('call');
    const sealedId = sealChatToolId(
      { callId, upstreamId, name: call.name, sig: selected.thoughtSignature },
      { key: this.clientKey, model: this.canonicalModel, protocol: this.protocol },
    );

    const argsObj = object(call.args) ? call.args : {};
    if (tool.type === 'custom') {
      let input;
      if (typeof argsObj.input === 'string') {
        input = argsObj.input;
      } else if (this.finishReason && this.finishReason !== 'STOP') {
        input = '';
      } else {
        throw new ResponsesError('Upstream returned invalid custom tool arguments.', null, 'upstream_protocol_error', 502);
      }
      this.events.startToolCall({ id: sealedId, type: 'custom', name: tool.name, input });
    } else {
      this.events.startToolCall({ id: sealedId, type: 'function', name: tool.name, arguments: JSON.stringify(argsObj) });
    }

    this.logicalParts.push({ kind: 'function_call' });
  }

  flushAssembler() {
    for (const assembled of this.assembler.flush()) {
      this.emitFunctionCall(assembled);
    }
  }

  applyGrounding(metadata) {
    const { citations } = extractGrounding(metadata, {
      logicalParts: this.logicalParts,
      fallbackText: this.events.content,
    });
    if (!citations.length) return;
    this.events.pushAnnotations(citations.map(c => ({
      type: 'url_citation',
      url_citation: { url: c.url, title: c.title, start_index: c.start_index, end_index: c.end_index },
    })));
  }

  push(chunk) {
    if (!object(chunk) || chunk.error) {
      throw new ResponsesError('Upstream returned a stream error.', null, 'upstream_stream_error', 502);
    }
    if (chunk.usageMetadata) this.usageMetadata = chunk.usageMetadata;

    const candidate = chunk.candidates?.find(c => (c?.index ?? 0) === 0);
    if (!candidate) {
      if (chunk.promptFeedback?.blockReason) this.finishReason = chunk.promptFeedback.blockReason;
      return;
    }

    const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
    if (this.finishReason && parts.length) {
      throw new ResponsesError('Upstream sent data after the completion finished.', null, 'upstream_protocol_error', 502);
    }
    if (candidate.finishReason && candidate.finishReason !== 'FINISH_REASON_UNSPECIFIED') {
      this.finishReason = candidate.finishReason;
    }

    let firstTextInChunk = true;
    for (const part of parts) {
      if (!object(part)) continue;
      // Standard Chat does not output Gemini thinking text.
      if (part.thought === true) continue;

      if (part.functionCall) {
        for (const complete of this.assembler.push(part)) {
          this.emitFunctionCall(complete);
        }
        continue;
      }

      if (part.toolCall) {
        this.flushAssembler();
        this.logicalParts.push({ kind: 'tool_call' });
        continue;
      }
      if (part.toolResponse) {
        this.flushAssembler();
        this.logicalParts.push({ kind: 'tool_response' });
        continue;
      }
      if (part.executableCode) {
        this.flushAssembler();
        this.logicalParts.push({ kind: 'executable_code' });
        continue;
      }
      if (part.codeExecutionResult) {
        this.flushAssembler();
        this.logicalParts.push({ kind: 'code_execution_result' });
        continue;
      }

      if (typeof part.text === 'string') {
        this.flushAssembler();
        const lastLogical = this.logicalParts.at(-1);
        if (firstTextInChunk && lastLogical?.kind === 'text') {
          lastLogical.text += part.text;
        } else {
          this.logicalParts.push({ kind: 'text', text: part.text, cpOffset: this.cpLength });
        }
        firstTextInChunk = false;
        if (part.text.length > 0) {
          this.cpLength += codePointLength(part.text);
          this.events.pushText(part.text);
        }
      }
    }

    if (candidate.groundingMetadata) this.applyGrounding(candidate.groundingMetadata);
  }

  finish() {
    this.flushAssembler();
    if (!this.finishReason) {
      throw new ResponsesError('Upstream stream ended without a finish reason.', null, 'upstream_stream_error', 502);
    }
    let mapped;
    if (this.finishReason === 'STOP') mapped = 'stop';
    else if (this.finishReason === 'MAX_TOKENS') mapped = 'length';
    else if (CONTENT_FILTER_REASONS.has(this.finishReason)) mapped = 'content_filter';
    else {
      throw new ResponsesError(`Upstream stopped with finish reason ${this.finishReason}.`, null, 'upstream_protocol_error', 502);
    }
    this.events.finish(mapped, geminiChatUsage(this.usageMetadata));
  }

  drain() {
    return this.events.drain();
  }

  completion() {
    return this.events.completion();
  }
}

export function fromGeminiChatResponse(payload, body, options = {}) {
  const stream = new GeminiChatStream(body, options);
  stream.push(payload);
  stream.finish();
  return stream.completion();
}
