import { object } from '../utils.mjs';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parseJsonPath(jsonPath) {
  if (typeof jsonPath !== 'string' || !jsonPath.startsWith('$')) return null;
  const segments = [];
  let i = 1;
  while (i < jsonPath.length) {
    if (jsonPath[i] === '.') {
      i++;
      const start = i;
      while (i < jsonPath.length && jsonPath[i] !== '.' && jsonPath[i] !== '[') i++;
      const key = jsonPath.slice(start, i);
      if (!key || UNSAFE_KEYS.has(key)) return null;
      segments.push(key);
    } else if (jsonPath[i] === '[') {
      i++;
      if (jsonPath[i] === '"' || jsonPath[i] === "'") {
        const quote = jsonPath[i++];
        let key = '';
        while (i < jsonPath.length && jsonPath[i] !== quote) {
          if (jsonPath[i] === '\\' && i + 1 < jsonPath.length) i++;
          key += jsonPath[i++];
        }
        if (jsonPath[i] !== quote || jsonPath[i + 1] !== ']' || UNSAFE_KEYS.has(key)) return null;
        i += 2;
        segments.push(key);
      } else {
        const start = i;
        while (i < jsonPath.length && jsonPath[i] !== ']') i++;
        if (jsonPath[i] !== ']') return null;
        const raw = jsonPath.slice(start, i++);
        if (!/^\d+$/.test(raw)) return null;
        segments.push(Number(raw));
      }
    } else {
      return null;
    }
  }
  return segments.length ? segments : null;
}

function setPartialArg(root, continuingPaths, partial) {
  if (!object(partial)) return;
  const path = partial.jsonPath;
  const segments = parseJsonPath(path);
  if (!segments) return;
  let target = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const key = segments[i];
    const nextIsIndex = typeof segments[i + 1] === 'number';
    if (target[key] === undefined || target[key] === null || typeof target[key] !== 'object') {
      target[key] = nextIsIndex ? [] : {};
    }
    target = target[key];
  }
  const leaf = segments.at(-1);
  if (partial.stringValue !== undefined) {
    const prev = continuingPaths.has(path) && typeof target[leaf] === 'string' ? target[leaf] : '';
    target[leaf] = prev + partial.stringValue;
    if (partial.willContinue === true) continuingPaths.add(path);
    else continuingPaths.delete(path);
  } else if (partial.numberValue !== undefined) {
    target[leaf] = partial.numberValue;
    continuingPaths.delete(path);
  } else if (partial.boolValue !== undefined) {
    target[leaf] = partial.boolValue;
    continuingPaths.delete(path);
  } else if (partial.nullValue !== undefined) {
    target[leaf] = null;
    continuingPaths.delete(path);
  }
}

export class FunctionCallAssembler {
  #current = null;

  push(part) {
    const call = part.functionCall;
    const isPartial = Array.isArray(call.partialArgs) || call.willContinue === true;
    const emitted = [];

    if (!isPartial && !this.#current) {
      emitted.push(part);
      return emitted;
    }

    if (!isPartial && this.#current) {
      emitted.push(...this.flush());
      emitted.push(part);
      return emitted;
    }

    if (!this.#current) {
      this.#current = {
        id: typeof call.id === 'string' && call.id.length ? call.id : undefined,
        name: typeof call.name === 'string' ? call.name : '',
        args: object(call.args) ? structuredClone(call.args) : {},
        thoughtSignature: part.thoughtSignature,
        continuingPaths: new Set(),
      };
    } else {
      if (!this.#current.id && typeof call.id === 'string' && call.id.length) this.#current.id = call.id;
      if (!this.#current.name && typeof call.name === 'string' && call.name.length) this.#current.name = call.name;
      if (!this.#current.thoughtSignature && part.thoughtSignature) this.#current.thoughtSignature = part.thoughtSignature;
      if (object(call.args) && !Array.isArray(call.partialArgs)) {
        Object.assign(this.#current.args, structuredClone(call.args));
      }
    }

    if (Array.isArray(call.partialArgs)) {
      for (const partial of call.partialArgs) {
        setPartialArg(this.#current.args, this.#current.continuingPaths, partial);
      }
    }

    if (call.willContinue !== true) {
      emitted.push(...this.flush());
    }
    return emitted;
  }

  flush() {
    if (!this.#current) return [];
    const done = this.#current;
    this.#current = null;
    return [{
      functionCall: {
        ...(done.id !== undefined ? { id: done.id } : {}),
        name: done.name,
        args: done.args,
      },
      ...(done.thoughtSignature ? { thoughtSignature: done.thoughtSignature } : {}),
    }];
  }
}
