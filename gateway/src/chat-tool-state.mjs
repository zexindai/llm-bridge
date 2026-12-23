import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { providerCallId, restoreProviderCall, sealProviderState, unwrapProviderCallId } from './provider-state.mjs';

const JSON_LIMIT = 64 * 1024 * 1024;

// Gemini returns thought signatures in tool_calls[].extra_content, which most OpenAI
// clients drop when replaying history. Carry them inside the tool call id instead:
// every tool caller preserves ids, because tool results must reference them.
function sealCall(call, context) {
  if (typeof call?.id !== 'string' || !call.extra_content || typeof call.function?.name !== 'string') return false;
  const sealed = providerCallId(call.id, sealProviderState(call.extra_content, { ...context, callId: call.id, name: call.function.name }));
  if (sealed === call.id) return false;
  call.id = sealed;
  return true;
}

function sealChoices(value, context, key) {
  let changed = false;
  for (const choice of Array.isArray(value?.choices) ? value.choices : []) {
    for (const call of Array.isArray(choice?.[key]?.tool_calls) ? choice[key].tool_calls : []) {
      if (sealCall(call, context)) changed = true;
    }
  }
  return changed;
}

/**
 * Restore original tool call ids and thought signatures in a Chat Completions request.
 * Returns true when the request was modified and must be re-serialized.
 */
export function restoreChatToolState(chat, context) {
  if (!Array.isArray(chat?.messages)) return false;
  const ids = new Map();
  for (const message of chat.messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      if (typeof call?.id !== 'string') continue;
      const original = unwrapProviderCallId(call.id);
      if (original === call.id) continue;
      let extra;
      try {
        extra = restoreProviderCall(call.id, { ...context, name: call.function?.name }).extra;
      } catch {
        // Different key or model: keep the conversation usable without the signature.
        extra = undefined;
      }
      ids.set(call.id, original);
      call.id = original;
      if (extra && !call.extra_content) call.extra_content = extra;
    }
  }
  if (!ids.size) return false;
  for (const message of chat.messages) {
    if (message?.role === 'tool' && ids.has(message.tool_call_id)) message.tool_call_id = ids.get(message.tool_call_id);
  }
  return true;
}

// Streamed Gemini thought summaries arrive as ordinary delta.content flagged with
// extra_content.google.thought (no <think> tags, unlike non-streamed replies). Move
// them to delta.reasoning_content, which OpenAI-compatible clients show as reasoning.
function moveThoughts(value) {
  let changed = false;
  for (const choice of Array.isArray(value?.choices) ? value.choices : []) {
    const delta = choice?.delta;
    if (delta?.extra_content?.google?.thought !== true || typeof delta.content !== 'string') continue;
    delta.reasoning_content = (typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '') + delta.content;
    delete delta.content;
    changed = true;
  }
  return changed;
}

/**
 * Rewrite an identity-encoded Chat Completions response (JSON or SSE): seal tool call ids when
 * `seal` is a provider state context, and move streamed thoughts to reasoning_content.
 * Lines and bodies that need neither pass through byte for byte.
 */
export function chatResponseRewriter(headers, { seal = null } = {}) {
  const sse = headers['content-type']?.toLowerCase().includes('text/event-stream');
  const utf8 = new StringDecoder('utf8');
  let buffer = '';
  let chunks = [];
  let size = 0;
  let overflow = false;

  const rewriteLine = line => {
    const cr = line.endsWith('\r');
    const body = cr ? line.slice(0, -1) : line;
    if (!body.startsWith('data:')) return line;
    const payload = body.slice(5).replace(/^ /, '');
    if (!payload.includes('extra_content')) return line;
    try {
      const value = JSON.parse(payload);
      const sealed = seal ? sealChoices(value, seal, 'delta') : false;
      const moved = moveThoughts(value);
      if (!sealed && !moved) return line;
      return `data: ${JSON.stringify(value)}${cr ? '\r' : ''}`;
    } catch {
      return line;
    }
  };

  return new Transform({
    transform(chunk, _encoding, callback) {
      if (overflow) return callback(null, chunk);
      if (sse) {
        buffer += utf8.write(chunk);
        const end = buffer.lastIndexOf('\n');
        if (end !== -1) {
          const complete = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          this.push(complete.split('\n').map(rewriteLine).join('\n') + '\n');
        }
        return callback();
      }
      size += chunk.length;
      chunks.push(chunk);
      if (size > JSON_LIMIT) {
        // Too large to inspect: relay everything unchanged from here on.
        overflow = true;
        const pending = Buffer.concat(chunks);
        chunks = [];
        return callback(null, pending);
      }
      callback();
    },
    flush(callback) {
      if (sse) {
        buffer += utf8.end();
        return callback(null, buffer ? buffer.split('\n').map(rewriteLine).join('\n') : undefined);
      }
      if (overflow || !chunks.length) return callback();
      const raw = Buffer.concat(chunks);
      chunks = [];
      try {
        const value = JSON.parse(raw.toString('utf8'));
        if (seal && sealChoices(value, seal, 'message')) return callback(null, JSON.stringify(value));
      } catch { /* Not JSON: relay unchanged. */ }
      callback(null, raw);
    },
  });
}
