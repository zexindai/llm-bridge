import { id } from './responses-events.mjs';
import { writeChunk } from '../shared/sse.mjs';

export class ChatEvents {
  constructor(body, { model } = {}) {
    this.id = id('chatcmpl');
    this.created = Math.floor(Date.now() / 1000);
    this.model = model ?? body.model;
    this.includeUsage = body.stream_options?.include_usage === true;
    this.roleSent = false;
    this.content = '';
    this.refusal = '';
    this.toolCalls = [];
    this.annotations = [];
    this.annotationKeys = new Set();
    this.finishReason = null;
    this.usage = null;
    this.chunks = [];
    this.finished = false;
    this.hasText = false;
  }

  #rolePrefix() {
    if (this.roleSent) return {};
    this.roleSent = true;
    return { role: 'assistant' };
  }

  #pushChunk(delta, finish_reason = null) {
    this.chunks.push({
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason }],
    });
  }

  pushText(text) {
    if (!text) return;
    this.hasText = true;
    this.content += text;
    this.#pushChunk({ ...this.#rolePrefix(), content: text });
  }

  pushRefusal(text) {
    if (!text) return;
    this.refusal += text;
    this.#pushChunk({ ...this.#rolePrefix(), refusal: text });
  }

  startToolCall({ id: callId, type = 'function', name, arguments: argsText = '', input = '' }) {
    const index = this.toolCalls.length;
    if (type === 'custom') {
      const entry = { id: callId, type: 'custom', custom: { name, input } };
      this.toolCalls.push(entry);
      this.#pushChunk({ ...this.#rolePrefix(), tool_calls: [{ index, ...structuredClone(entry) }] });
    } else {
      const entry = { id: callId, type: 'function', function: { name, arguments: argsText } };
      this.toolCalls.push(entry);
      this.#pushChunk({ ...this.#rolePrefix(), tool_calls: [{ index, ...structuredClone(entry) }] });
    }
    return index;
  }

  appendToolCallDelta(index, deltaText) {
    if (!deltaText) return;
    const entry = this.toolCalls[index];
    if (!entry) return;
    if (entry.type === 'custom') {
      entry.custom.input += deltaText;
      this.#pushChunk({ tool_calls: [{ index, custom: { input: deltaText } }] });
    } else {
      entry.function.arguments += deltaText;
      this.#pushChunk({ tool_calls: [{ index, function: { arguments: deltaText } }] });
    }
  }

  pushAnnotations(list) {
    const added = [];
    for (const annotation of list) {
      const citation = annotation?.url_citation;
      if (annotation?.type !== 'url_citation' || !citation) continue;
      const key = `${citation.url}\0${citation.start_index}\0${citation.end_index}`;
      if (this.annotationKeys.has(key)) continue;
      this.annotationKeys.add(key);
      this.annotations.push(annotation);
      added.push(annotation);
    }
    if (added.length) {
      this.#pushChunk({ ...this.#rolePrefix(), annotations: added });
    }
  }

  finish(finishReason, usage = null) {
    if (this.finished) return;
    if (!this.roleSent) {
      this.#pushChunk({ ...this.#rolePrefix(), content: '' });
    }
    this.finishReason = finishReason === 'stop' && this.toolCalls.length > 0 ? 'tool_calls' : finishReason;
    this.usage = usage ?? null;
    this.#pushChunk({}, this.finishReason);
    if (this.includeUsage && this.usage) {
      this.chunks.push({
        id: this.id,
        object: 'chat.completion.chunk',
        created: this.created,
        model: this.model,
        choices: [],
        usage: this.usage,
      });
    }
    this.finished = true;
  }

  drain() {
    return this.chunks.splice(0);
  }

  completion() {
    return {
      id: this.id,
      object: 'chat.completion',
      created: this.created,
      model: this.model,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: this.content || (this.toolCalls.length || this.refusal ? null : ''),
          ...(this.refusal ? { refusal: this.refusal } : {}),
          ...(this.toolCalls.length ? { tool_calls: this.toolCalls } : {}),
          ...(this.annotations.length ? { annotations: this.annotations } : {}),
        },
        finish_reason: this.finishReason,
      }],
      ...(this.usage ? { usage: this.usage } : {}),
    };
  }
}

export async function writeChatChunks(res, stream) {
  for (const chunk of stream.drain()) {
    await writeChunk(res, `data: ${JSON.stringify(chunk)}\n\n`);
  }
}
