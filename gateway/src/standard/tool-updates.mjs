import { invalid } from './errors.mjs';
import { list, record } from './schema.mjs';

const key = (tool, namespace = tool.namespace) =>
  JSON.stringify([tool.type, namespace ?? null, tool.name ?? null]);

// A removal only disables a definition. Later updates may refer back to it.
export class ToolUpdates {
  #known = new Map();
  #active = new Map();

  constructor(tools) {
    for (const tool of tools) this.declare(tool);
  }

  declare(tool) {
    const id = key(tool);
    this.#known.set(id, tool);
    this.#active.set(id, tool);
  }

  #select(ref, path, enable) {
    const id = key(ref);
    if (!ref.namespace) {
      const known = this.#known.get(id);
      if (!known) invalid(path, 'Unknown tool reference.');
      if (enable) this.#active.set(id, known);
      else this.#active.delete(id);
      return;
    }

    const parentId = key({ type: 'namespace', name: ref.namespace });
    const parent = this.#known.get(parentId);
    const child = parent?.tools.find(t => key(t, parent.name) === id);
    if (!child) invalid(path, 'Unknown namespace member.');
    const current = this.#active.get(parentId)?.tools ?? [];
    const tools = current.filter(t => key(t, parent.name) !== id);
    if (enable) tools.push(child);
    if (tools.length) this.#active.set(parentId, { ...parent, tools });
    else this.#active.delete(parentId);
  }

  apply(change, path, validateTool, validateRef) {
    record(change, path);
    const replace = change.replace != null;
    const incremental = change.add != null || change.remove != null;
    if (replace === incremental) invalid(path, 'Use replace alone, or add and/or remove.');
    if (replace) this.#active.clear();
    const removed = new Set();
    if (change.remove != null) list(change.remove, path + '.remove', (ref, p) => {
      validateRef(ref, p);
      removed.add(key(ref));
      this.#select(ref, p, false);
    });
    const field = replace ? 'replace' : 'add';
    if (change[field] == null) return;
    list(change[field], path + '.' + field, (entry, p) => {
      record(entry, p);
      if ((entry.definition != null) === (entry.reference != null)) invalid(p, 'Expected one definition or reference.');
      if (removed.has(key(entry.definition ?? entry.reference))) invalid(p, 'Cannot add and remove the same tool.');
      if (entry.definition != null) {
        validateTool(entry.definition, p + '.definition');
        this.declare(entry.definition);
      } else {
        validateRef(entry.reference, p + '.reference');
        this.#select(entry.reference, p + '.reference', true);
      }
    });
  }

  values() { return [...this.#active.values()]; }
}
