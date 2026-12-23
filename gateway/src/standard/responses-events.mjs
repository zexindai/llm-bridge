import { randomUUID } from 'node:crypto';

export const id = prefix => `${prefix}_${randomUUID().replaceAll('-', '')}`;

export function responseEnvelope(body) {
  return { id: id('resp'), object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'in_progress',
    error: null, incomplete_details: null, instructions: body.instructions ?? null, max_output_tokens: body.max_output_tokens ?? null,
    model: body.model, output: [], parallel_tool_calls: body.parallel_tool_calls ?? true, previous_response_id: null,
    reasoning: body.reasoning ?? null, store: false, temperature: body.temperature ?? 1, text: body.text ?? { format: { type: 'text' } },
    tool_choice: body.tool_choice ?? 'auto', tools: body.tools ?? [], top_p: body.top_p ?? 1, truncation: 'disabled', usage: null, user: body.user ?? null, metadata: {} };
}

export class ResponseEvents {
  constructor(body) {
    this.response = responseEnvelope(body);
    this.sequence = 0;
    this.events = [];
    this.finished = false;
    this.emit('response.created', { response: this.response });
    this.emit('response.in_progress', { response: this.response });
  }
  emit(type, data) {
    const snapshot = type.endsWith('.delta')
      ? { ...data, ...(data.logprobs ? { logprobs: data.logprobs.length ? structuredClone(data.logprobs) : [] } : {}) }
      : structuredClone(data);
    this.events.push({ type, sequence_number: this.sequence++, ...snapshot });
  }
  drain() { return this.events.splice(0); }
  add(item) {
    const output_index = this.response.output.length;
    this.response.output.push(item);
    this.emit('response.output_item.added', { output_index, item });
    return { item, output_index };
  }
}
