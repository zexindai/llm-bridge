import { ResponsesError } from '../standard/errors.mjs';
import { ResponseEvents, id } from '../standard/responses-events.mjs';
import { object } from '../utils.mjs';
import { codePointLength, extractGrounding, extractSearchQueries } from './grounding.mjs';
import { FunctionCallAssembler } from './function-call-assembler.mjs';
import { createStateSealer } from './state.mjs';
import { selectParts } from './tools.mjs';
import { geminiUsage } from './usage.mjs';

const CONTENT_FILTER_REASONS = new Set([
  'SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII',
  'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION', 'MODEL_ARMOR',
]);

function mergeUniqueStrings(target, values) {
  const seen = new Set(target);
  for (const value of values) {
    if (typeof value === 'string' && value.length && !seen.has(value)) {
      seen.add(value);
      target.push(value);
    }
  }
  return target;
}

function mergeUniqueSources(target, values) {
  const byUrl = new Map(target.map(source => [source.url, source]));
  for (const source of values) {
    if (!byUrl.has(source.url)) byUrl.set(source.url, source);
  }
  return [...byUrl.values()];
}

function cloneRawPart(part) {
  return structuredClone(part);
}

export class GeminiResponsesStream extends ResponseEvents {
  constructor(body, { canonicalModel, protocol, clientKey, tools, includeSources = false } = {}) {
    super(body);
    this.byName = tools?.byName ?? new Map();
    this.filterParts = selectParts(Boolean(tools?.serial));
    this.seal = createStateSealer({ key: clientKey, model: canonicalModel, protocol });
    this.includeSources = includeSources;
    this.assembler = new FunctionCallAssembler();

    this.openSummary = null;
    this.openMessage = null;
    this.openSearch = null;
    this.openCode = null;
    this.logicalParts = [];
    this.searchItems = [];
    this.pendingSynthesizedSearch = null;
    this.usageMetadata = null;
    this.finishReason = null;
    this.finishMessage = null;
    this.hasText = false;
  }

  emitStateOnly(payload) {
    const sealed = this.seal(payload);
    if (!sealed) return;
    const state = this.add({
      id: id('rs'),
      type: 'reasoning',
      summary: [],
      encrypted_content: sealed,
    });
    this.emit('response.output_item.done', { output_index: state.output_index, item: state.item });
  }

  closeSummary() {
    if (!this.openSummary) return;
    const { item, output_index } = this.openSummary;
    this.openSummary = null;
    const part = item.summary[0];
    this.emit('response.reasoning_summary_text.done', {
      item_id: item.id, output_index, summary_index: 0, text: part.text,
    });
    this.emit('response.reasoning_summary_part.done', {
      item_id: item.id, output_index, summary_index: 0, part,
    });
    this.emit('response.output_item.done', { output_index, item });
  }

  closeMessage(incomplete = false) {
    if (!this.openMessage) return;
    const state = this.openMessage;
    this.openMessage = null;
    const part = state.item.content[0];
    this.emit('response.output_text.done', {
      item_id: state.item.id, output_index: state.output_index, content_index: 0, text: part.text,
    });
    this.emit('response.content_part.done', {
      item_id: state.item.id, output_index: state.output_index, content_index: 0, part,
    });
    state.item.status = incomplete ? 'incomplete' : 'completed';
    this.emit('response.output_item.done', { output_index: state.output_index, item: state.item });
    if (state.textSegments.some(seg => seg.sig)) {
      this.emitStateOnly({
        v: 2, pos: 'after', kind: 'message', segments: state.textSegments,
      });
    }
  }

  closeSearch(incomplete = false) {
    if (!this.openSearch) return;
    const state = this.openSearch;
    this.openSearch = null;
    state.item.status = incomplete ? 'incomplete' : 'completed';
    if (!incomplete) {
      this.emit('response.web_search_call.completed', { item_id: state.item.id, output_index: state.output_index });
    }
    this.emit('response.output_item.done', { output_index: state.output_index, item: state.item });
    this.emitStateOnly({
      v: 2, pos: 'after', kind: 'web_search_call', itemId: state.item.id, parts: state.rawParts,
    });
  }

  closeCode(statusOverride) {
    if (!this.openCode) return;
    const state = this.openCode;
    this.openCode = null;
    state.item.status = statusOverride ?? 'completed';
    if (state.item.status === 'completed' || state.item.status === 'failed') {
      this.emit('response.code_interpreter_call.completed', { item_id: state.item.id, output_index: state.output_index });
    }
    this.emit('response.output_item.done', { output_index: state.output_index, item: state.item });
    this.emitStateOnly({
      v: 2, pos: 'after', kind: 'code_interpreter_call', itemId: state.item.id, parts: state.rawParts,
    });
  }

  closeAll(incomplete = false) {
    this.closeSummary();
    this.closeMessage(incomplete);
    this.closeSearch(incomplete);
    this.closeCode(incomplete ? 'incomplete' : 'completed');
  }

  openSummaryItem() {
    if (this.openSummary) return this.openSummary;
    const item = { id: id('rs'), type: 'reasoning', summary: [] };
    const state = this.openSummary = this.add(item);
    const part = { type: 'summary_text', text: '' };
    state.item.summary.push(part);
    this.emit('response.reasoning_summary_part.added', {
      item_id: state.item.id, output_index: state.output_index, summary_index: 0, part,
    });
    return state;
  }

  openMessageItem() {
    if (this.openMessage) return this.openMessage;
    const part = { type: 'output_text', text: '', annotations: [] };
    const state = this.add({
      id: id('msg'), type: 'message', role: 'assistant', status: 'in_progress', content: [part],
    });
    state.cpLength = 0;
    state.textSegments = [];
    state.annotationKeys = new Set();
    this.openMessage = state;
    this.emit('response.content_part.added', {
      item_id: state.item.id, output_index: state.output_index, content_index: 0, part,
    });
    return state;
  }

  emitFunctionCall(part) {
    const [selected] = this.filterParts([part]);
    if (!selected) return;

    this.closeMessage(false);
    this.closeSearch(false);
    this.closeCode('completed');

    const call = selected.functionCall;
    if (!object(call) || typeof call.name !== 'string' || !call.name.length) {
      throw new ResponsesError('Upstream returned an invalid function call.', null, 'upstream_protocol_error', 502);
    }
    const tool = this.byName.get(call.name) ?? { type: 'function', name: call.name };
    const upstreamId = typeof call.id === 'string' && call.id.length ? call.id : undefined;
    const callId = upstreamId ?? id('call');

    if (selected.thoughtSignature) {
      const payload = {
        v: 2,
        pos: 'before',
        kind: 'function_call',
        id: callId,
        ...(upstreamId !== undefined ? { uid: upstreamId } : {}),
        name: call.name,
        sig: selected.thoughtSignature,
      };
      if (this.openSummary) {
        const sealed = this.seal(payload);
        if (sealed) this.openSummary.item.encrypted_content = sealed;
        this.closeSummary();
      } else {
        this.emitStateOnly(payload);
      }
    } else {
      this.closeSummary();
    }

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
      const state = this.add({
        id: id('ctc'),
        type: 'custom_tool_call',
        status: 'in_progress',
        call_id: callId,
        ...(tool.namespace ? { namespace: tool.namespace } : {}),
        name: tool.name,
        input: '',
      });
      if (input) {
        state.item.input = input;
        this.emit('response.custom_tool_call_input.delta', {
          item_id: state.item.id, output_index: state.output_index, delta: input,
        });
      }
      this.emit('response.custom_tool_call_input.done', {
        item_id: state.item.id, output_index: state.output_index, input,
      });
      state.item.status = this.finishReason === 'MAX_TOKENS' || CONTENT_FILTER_REASONS.has(this.finishReason)
        ? 'incomplete' : 'completed';
      this.emit('response.output_item.done', { output_index: state.output_index, item: state.item });
    } else if (tool.type === 'tool_search') {
      const incomplete = this.finishReason === 'MAX_TOKENS' || CONTENT_FILTER_REASONS.has(this.finishReason);
      const state = this.add({
        id: id('tsc'),
        type: 'tool_search_call',
        status: incomplete ? 'incomplete' : 'completed',
        call_id: callId,
        execution: 'client',
        arguments: argsObj,
      });
      this.emit('response.output_item.done', { output_index: state.output_index, item: state.item });
    } else if (tool.type === 'shell') {
      const incomplete = this.finishReason === 'MAX_TOKENS' || CONTENT_FILTER_REASONS.has(this.finishReason);
      let commands;
      if (Array.isArray(argsObj.commands) && argsObj.commands.every(cmd => typeof cmd === 'string')) {
        commands = argsObj.commands;
      } else if (this.finishReason && this.finishReason !== 'STOP') {
        commands = [];
      } else {
        throw new ResponsesError('Upstream returned invalid shell tool arguments.', null, 'upstream_protocol_error', 502);
      }
      const action = {
        commands,
        ...(Number.isSafeInteger(argsObj.timeout_ms) && argsObj.timeout_ms > 0 ? { timeout_ms: argsObj.timeout_ms } : {}),
        ...(Number.isSafeInteger(argsObj.max_output_length) && argsObj.max_output_length > 0 ? { max_output_length: argsObj.max_output_length } : {}),
      };
      const state = this.add({
        id: id('sh'),
        type: 'shell_call',
        status: incomplete ? 'incomplete' : 'completed',
        call_id: callId,
        action,
      });
      this.emit('response.output_item.done', { output_index: state.output_index, item: state.item });
    } else if (tool.type === 'apply_patch') {
      const incomplete = this.finishReason === 'MAX_TOKENS' || CONTENT_FILTER_REASONS.has(this.finishReason);
      const validOp = ['create_file', 'update_file', 'delete_file'].includes(argsObj.type)
        && typeof argsObj.path === 'string' && argsObj.path.length > 0
        && (argsObj.type === 'delete_file' || typeof argsObj.diff === 'string');
      if (!validOp && (!this.finishReason || this.finishReason === 'STOP')) {
        throw new ResponsesError('Upstream returned invalid apply_patch tool arguments.', null, 'upstream_protocol_error', 502);
      }
      const operation = validOp
        ? {
            type: argsObj.type,
            path: argsObj.path,
            ...(argsObj.type !== 'delete_file' ? { diff: argsObj.diff } : {}),
          }
        : { type: 'update_file', path: typeof argsObj.path === 'string' ? argsObj.path : '', diff: '' };
      const state = this.add({
        id: id('ap'),
        type: 'apply_patch_call',
        status: incomplete ? 'incomplete' : 'completed',
        call_id: callId,
        operation,
      });
      this.emit('response.output_item.done', { output_index: state.output_index, item: state.item });
    } else {
      const argumentsText = JSON.stringify(argsObj);
      const state = this.add({
        id: id('fc'),
        type: 'function_call',
        status: 'in_progress',
        call_id: callId,
        ...(tool.namespace ? { namespace: tool.namespace } : {}),
        name: tool.name,
        arguments: '',
      });
      if (argumentsText) {
        state.item.arguments = argumentsText;
        this.emit('response.function_call_arguments.delta', {
          item_id: state.item.id, output_index: state.output_index, delta: argumentsText,
        });
      }
      this.emit('response.function_call_arguments.done', {
        item_id: state.item.id, output_index: state.output_index, arguments: argumentsText,
      });
      state.item.status = this.finishReason === 'MAX_TOKENS' || CONTENT_FILTER_REASONS.has(this.finishReason)
        ? 'incomplete' : 'completed';
      this.emit('response.output_item.done', { output_index: state.output_index, item: state.item });
    }

    this.logicalParts.push({ kind: 'function_call' });
  }

  flushAssembler() {
    for (const assembled of this.assembler.flush()) {
      this.emitFunctionCall(assembled);
    }
  }

  applyGrounding(metadata) {
    const { queries, sources, citations } = extractGrounding(metadata, {
      logicalParts: this.logicalParts,
      fallbackText: this.openMessage?.item.content[0].text ?? '',
    });

    if (citations.length && this.openMessage) {
      const state = this.openMessage;
      const annotations = state.item.content[0].annotations;
      for (const annotation of citations) {
        const key = `${annotation.url}\0${annotation.start_index}\0${annotation.end_index}`;
        if (state.annotationKeys.has(key)) continue;
        state.annotationKeys.add(key);
        const annotation_index = annotations.length;
        annotations.push(annotation);
        this.emit('response.output_text.annotation.added', {
          item_id: state.item.id,
          output_index: state.output_index,
          content_index: 0,
          annotation_index,
          annotation,
        });
      }
    }

    if (queries.length || sources.length) {
      if (this.searchItems.length) {
        const latest = this.searchItems.at(-1);
        latest.action.queries = mergeUniqueStrings(latest.action.queries ?? [], queries);
        if (!latest.action.query) latest.action.query = latest.action.queries[0] ?? '';
        if (this.includeSources) {
          latest.action.sources = mergeUniqueSources(latest.action.sources ?? [], sources);
        }
      } else {
        this.pendingSynthesizedSearch ??= { queries: [], sources: [] };
        mergeUniqueStrings(this.pendingSynthesizedSearch.queries, queries);
        this.pendingSynthesizedSearch.sources = mergeUniqueSources(this.pendingSynthesizedSearch.sources, sources);
      }
    }
  }

  push(chunk) {
    if (!object(chunk) || chunk.error) {
      throw new ResponsesError('Upstream returned a stream error.', null, 'upstream_stream_error', 502);
    }
    if (chunk.usageMetadata) this.usageMetadata = chunk.usageMetadata;

    const candidate = chunk.candidates?.find(c => (c?.index ?? 0) === 0);
    if (!candidate) {
      if (chunk.promptFeedback?.blockReason) {
        this.finishReason = chunk.promptFeedback.blockReason;
        this.finishMessage = chunk.promptFeedback.blockReasonMessage ?? null;
      }
      return;
    }

    const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
    if (this.finishReason && parts.length) {
      throw new ResponsesError('Upstream sent data after the completion finished.', null, 'upstream_protocol_error', 502);
    }

    if (candidate.finishReason && candidate.finishReason !== 'FINISH_REASON_UNSPECIFIED') {
      this.finishReason = candidate.finishReason;
      this.finishMessage = candidate.finishMessage ?? null;
    }

    let firstTextInChunk = true;
    for (const part of parts) {
      if (!object(part)) continue;

      if (part.thought === true) {
        this.flushAssembler();
        this.closeMessage(false);
        this.closeSearch(false);
        this.closeCode('completed');
        if (typeof part.text === 'string' && part.text.length) {
          const state = this.openSummaryItem();
          state.item.summary[0].text += part.text;
          this.emit('response.reasoning_summary_text.delta', {
            item_id: state.item.id, output_index: state.output_index, summary_index: 0, delta: part.text,
          });
        }
        continue;
      }

      if (part.functionCall) {
        for (const complete of this.assembler.push(part)) {
          this.emitFunctionCall(complete);
        }
        continue;
      }

      if (part.toolCall) {
        this.flushAssembler();
        this.closeAll(false);
        this.logicalParts.push({ kind: 'tool_call' });
        const queries = extractSearchQueries(part.toolCall);
        const item = {
          id: id('ws'),
          type: 'web_search_call',
          status: 'in_progress',
          action: {
            type: 'search',
            query: queries[0] ?? '',
            ...(queries.length ? { queries } : {}),
            ...(this.includeSources ? { sources: [] } : {}),
          },
        };
        const state = this.add(item);
        state.rawParts = [cloneRawPart(part)];
        this.openSearch = state;
        this.searchItems.push(item);
        this.emit('response.web_search_call.in_progress', { item_id: item.id, output_index: state.output_index });
        this.emit('response.web_search_call.searching', { item_id: item.id, output_index: state.output_index });
        continue;
      }

      if (part.toolResponse) {
        this.flushAssembler();
        this.logicalParts.push({ kind: 'tool_response' });
        if (this.openSearch) {
          this.openSearch.rawParts.push(cloneRawPart(part));
          if (candidate.groundingMetadata) this.applyGrounding(candidate.groundingMetadata);
          this.closeSearch(false);
        }
        continue;
      }

      if (part.executableCode) {
        this.flushAssembler();
        this.closeAll(false);
        this.logicalParts.push({ kind: 'executable_code' });
        const code = typeof part.executableCode.code === 'string' ? part.executableCode.code : '';
        const item = {
          id: id('ci'),
          type: 'code_interpreter_call',
          status: 'in_progress',
          container_id: null,
          code: '',
          outputs: null,
        };
        const state = this.add(item);
        state.rawParts = [cloneRawPart(part)];
        this.openCode = state;
        this.emit('response.code_interpreter_call.in_progress', { item_id: item.id, output_index: state.output_index });
        if (code) {
          item.code = code;
          this.emit('response.code_interpreter_call_code.delta', {
            item_id: item.id, output_index: state.output_index, delta: code,
          });
        }
        this.emit('response.code_interpreter_call_code.done', {
          item_id: item.id, output_index: state.output_index, code,
        });
        this.emit('response.code_interpreter_call.interpreting', { item_id: item.id, output_index: state.output_index });
        continue;
      }

      if (part.codeExecutionResult) {
        this.flushAssembler();
        this.logicalParts.push({ kind: 'code_execution_result' });
        if (this.openCode) {
          this.openCode.rawParts.push(cloneRawPart(part));
          const output = typeof part.codeExecutionResult.output === 'string' ? part.codeExecutionResult.output : '';
          this.openCode.item.outputs = [{ type: 'logs', logs: output }];
          const outcome = part.codeExecutionResult.outcome;
          const failed = outcome === 'OUTCOME_FAILED' || outcome === 'OUTCOME_DEADLINE_EXCEEDED';
          this.closeCode(failed ? 'failed' : 'completed');
        }
        continue;
      }

      if (typeof part.text === 'string') {
        this.flushAssembler();
        this.closeSummary();
        this.closeSearch(false);
        this.closeCode('completed');

        if (part.text.length > 0) {
          const state = this.openMessageItem();
          const lastLogical = this.logicalParts.at(-1);
          if (firstTextInChunk && lastLogical?.kind === 'text' && lastLogical.message === state) {
            lastLogical.text += part.text;
          } else {
            this.logicalParts.push({ kind: 'text', message: state, text: part.text, cpOffset: state.cpLength });
          }
          firstTextInChunk = false;

          state.item.content[0].text += part.text;
          state.cpLength += codePointLength(part.text);
          const lastSeg = state.textSegments.at(-1);
          if (part.thoughtSignature) {
            state.textSegments.push({ len: part.text.length, sig: part.thoughtSignature });
          } else if (lastSeg && !lastSeg.sig) {
            lastSeg.len += part.text.length;
          } else {
            state.textSegments.push({ len: part.text.length });
          }
          this.hasText = true;
          this.emit('response.output_text.delta', {
            item_id: state.item.id, output_index: state.output_index, content_index: 0, delta: part.text,
          });
        } else {
          const lastLogical = this.logicalParts.at(-1);
          if (firstTextInChunk && this.openMessage && lastLogical?.kind === 'text' && lastLogical.message === this.openMessage) {
            // Empty delta continues existing streamed text part.
          } else {
            this.logicalParts.push({
              kind: 'text',
              message: this.openMessage,
              text: '',
              cpOffset: this.openMessage?.cpLength ?? 0,
            });
          }
          firstTextInChunk = false;
          if (part.thoughtSignature) {
            if (this.openMessage) {
              this.openMessage.textSegments.push({ len: 0, sig: part.thoughtSignature });
            } else {
              this.emitStateOnly({
                v: 2, pos: 'after', kind: 'message', segments: [{ len: 0, sig: part.thoughtSignature }],
              });
            }
          }
        }
      }
    }

    if (candidate.groundingMetadata) this.applyGrounding(candidate.groundingMetadata);
  }

  finish() {
    if (this.finished) return;
    this.flushAssembler();
    if (!this.finishReason) {
      throw new ResponsesError('Upstream stream ended without a finish reason.', null, 'upstream_stream_error', 502);
    }

    const isMaxTokens = this.finishReason === 'MAX_TOKENS';
    const isContentFilter = CONTENT_FILTER_REASONS.has(this.finishReason);
    const incomplete = isMaxTokens || isContentFilter;

    this.closeAll(incomplete);

    if (this.pendingSynthesizedSearch && !this.searchItems.length) {
      const { queries, sources } = this.pendingSynthesizedSearch;
      this.pendingSynthesizedSearch = null;
      const item = {
        id: id('ws'),
        type: 'web_search_call',
        status: 'in_progress',
        action: {
          type: 'search',
          query: queries[0] ?? '',
          ...(queries.length ? { queries } : {}),
          ...(this.includeSources ? { sources } : {}),
        },
      };
      const state = this.add(item);
      this.searchItems.push(item);
      this.emit('response.web_search_call.in_progress', { item_id: item.id, output_index: state.output_index });
      this.emit('response.web_search_call.searching', { item_id: item.id, output_index: state.output_index });
      item.status = incomplete ? 'incomplete' : 'completed';
      if (!incomplete) {
        this.emit('response.web_search_call.completed', { item_id: item.id, output_index: state.output_index });
      }
      this.emit('response.output_item.done', { output_index: state.output_index, item });
    }

    this.response.usage = geminiUsage(this.usageMetadata);
    if (this.finishReason === 'STOP') {
      this.response.status = 'completed';
    } else if (isMaxTokens) {
      this.response.status = 'incomplete';
      this.response.incomplete_details = { reason: 'max_output_tokens' };
    } else if (isContentFilter) {
      this.response.status = 'incomplete';
      this.response.incomplete_details = { reason: 'content_filter' };
    } else {
      this.response.status = 'failed';
      this.response.error = {
        code: 'server_error',
        message: this.finishMessage || `Upstream stopped with finish reason ${this.finishReason}.`,
      };
    }

    this.emit(`response.${this.response.status}`, { response: this.response });
    this.finished = true;
  }

  fail(code, message) {
    if (this.finished) return;
    this.response.status = 'failed';
    this.response.error = { code, message };
    this.response.usage = geminiUsage(this.usageMetadata);
    // Per §10.1: emit `error` event on mid-stream interruption.
    this.emit('error', { code, message, param: null });
    this.finished = true;
  }
}

export function fromGeminiResponse(payload, body, options = {}) {
  const stream = new GeminiResponsesStream(body, options);
  stream.push(payload);
  stream.finish();
  return stream.response;
}
