import { object } from '../utils.mjs';
import { invalid, unknown, unsupported } from './errors.mjs';

export function record(value, path) {
  if (!object(value)) invalid(path, 'Expected a JSON object.');
}

export function list(value, path, visit) {
  if (!Array.isArray(value)) invalid(path, 'Expected an array.');
  value.forEach((entry, i) => visit(entry, `${path}[${i}]`));
}

export function string(value, path, nonempty = false) {
  if (typeof value !== 'string' || (nonempty && !value.length)) invalid(path, 'Expected a string.');
}

export function oneOf(value, path, allowed) {
  if (!allowed.includes(value)) invalid(path, `Expected one of: ${allowed.join(', ')}.`);
}

export function flag(value, path) {
  if (typeof value !== 'boolean') invalid(path, 'Expected a boolean.');
}

export function positive(value, path) {
  if (!Number.isSafeInteger(value) || value <= 0) invalid(path, 'Expected a positive integer.');
}

export function range(value, path, min, max) {
  if (!Number.isFinite(value) || value < min || value > max) invalid(path, `Expected a number from ${min} to ${max}.`);
}

export function effort(value, path) {
  oneOf(value, path, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
}

// Check only the public request boundary. JSON schemas and function arguments are user data.
const common = {
  model: (v, p) => string(v, p, true),
  stream: flag, stream_options: record, parallel_tool_calls: flag,
  temperature: (v, p) => range(v, p, 0, 2), top_p: (v, p) => range(v, p, 0, 1),
  store(v, p) {
    flag(v, p);
    if (v) unsupported(p, 'This route does not store conversations.');
  },
  metadata: record, user: string, service_tier: string, safety_identifier: string,
  prompt_cache_key: string, prompt_cache_retention: string, prompt_cache_options: record,
};

export function validateFields(body, fields) {
  record(body, null);
  string(body.model, 'model', true);
  for (const [key, value] of Object.entries(body)) {
    const source = Object.hasOwn(fields, key) ? fields : common;
    if (!Object.hasOwn(source, key)) unknown(key);
    if (value !== null) source[key](value, key);
  }
}

export function toolName(value, path) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) invalid(path, 'Invalid tool name.');
}

export function toolDefinition(tool, path) {
  record(tool, path);
  toolName(tool.name, path + '.name');
  if (tool.description != null) string(tool.description, path + '.description');
  if (tool.parameters != null) record(tool.parameters, path + '.parameters');
  if (tool.strict != null) flag(tool.strict, path + '.strict');
}

export function format(value, path, chat = false) {
  record(value, path);
  oneOf(value.type, path + '.type', ['text', 'json_object', 'json_schema']);
  if (value.type !== 'json_schema') return;
  const schema = chat ? value.json_schema : value;
  const prefix = chat ? path + '.json_schema' : path;
  record(schema, prefix);
  toolName(schema.name, prefix + '.name');
  record(schema.schema, prefix + '.schema');
  if (schema.strict != null) flag(schema.strict, prefix + '.strict');
}

export function image(url, path) {
  string(url, path, true);
  if (!/^(https?:\/\/|data:image\/)/i.test(url)) invalid(path, 'Expected an HTTP(S) or data image URL.');
}

// Parallel calls can be answered in any order, but each ID must be answered exactly once.
export class CallPairs {
  #seen = new Set();
  #pending = new Map();

  call(id, path, expected) {
    string(id, path, true);
    if (this.#seen.has(id)) invalid(path, 'Duplicate tool call ID.');
    this.#seen.add(id);
    this.#pending.set(id, expected);
  }

  answer(id, path, type) {
    string(id, path, true);
    if (this.#pending.get(id) !== type) invalid(path, 'Expected a matching unanswered tool call.');
    this.#pending.delete(id);
  }

  complete(path) {
    if (this.#pending.size) invalid(path, 'Every tool call must have a matching result.');
  }
}
