// Keep the highest version in each model family of a catalog. A family is the model ID
// with its first numeric segment (such as 6.3 in gpt-6.3-astra) removed; IDs without one
// form their own family.
const VERSION_RE = /^\d+(?:\.\d+)*$/;

function parse(id) {
  const parts = id.split('-');
  const idx = parts.findIndex(part => VERSION_RE.test(part));
  if (idx === -1) return { family: id, version: null };
  return {
    family: [...parts.slice(0, idx), '*', ...parts.slice(idx + 1)].join('-'),
    version: parts[idx].split('.').map(Number),
  };
}

function compareVersions(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

export function latestPerFamily(ids) {
  const best = new Map();
  for (const id of ids) {
    const { family, version } = parse(id);
    const current = best.get(family);
    if (!current || (version && current.version && compareVersions(version, current.version) > 0)) {
      best.set(family, { id, version });
    }
  }
  const keep = new Set([...best.values()].map(item => item.id));
  return ids.filter(id => keep.has(id));
}
