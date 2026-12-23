import { object } from '../utils.mjs';

export function codePointLength(text) {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

export function byteOffsetToCodePoint(text, byteOffset) {
  if (byteOffset <= 0) return 0;
  let bytes = 0;
  let cp = 0;
  for (const char of text) {
    if (bytes >= byteOffset) return cp;
    bytes += Buffer.byteLength(char, 'utf8');
    cp++;
  }
  return cp;
}

export function validHttpUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function uniqueStrings(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (typeof value === 'string' && value.length && !seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

export function extractSearchQueries(toolCall) {
  const args = toolCall?.args;
  if (!object(args)) return [];
  const raw = [];
  if (Array.isArray(args.queries)) raw.push(...args.queries);
  if (typeof args.query === 'string') raw.push(args.query);
  return uniqueStrings(raw);
}

export function extractGrounding(metadata, { logicalParts = [], fallbackText = '' } = {}) {
  if (!object(metadata)) return { queries: [], sources: [], citations: [] };
  const queries = Array.isArray(metadata.webSearchQueries) ? uniqueStrings(metadata.webSearchQueries) : [];
  const chunks = Array.isArray(metadata.groundingChunks) ? metadata.groundingChunks : [];

  const sourceMap = new Map();
  for (const chunk of chunks) {
    const web = chunk?.web;
    if (!validHttpUrl(web?.uri)) continue;
    if (!sourceMap.has(web.uri)) {
      sourceMap.set(web.uri, {
        type: 'url',
        url: web.uri,
        title: typeof web.title === 'string' && web.title ? web.title : web.uri,
      });
    }
  }
  const sources = [...sourceMap.values()];

  const citationKeys = new Set();
  const citations = [];
  const fallbackBytes = fallbackText ? Buffer.byteLength(fallbackText, 'utf8') : 0;
  for (const support of Array.isArray(metadata.groundingSupports) ? metadata.groundingSupports : []) {
    const seg = support?.segment;
    if (!object(seg)) continue;
    const partIndex = seg.partIndex ?? 0;
    const startByte = seg.startIndex ?? 0;
    const endByte = seg.endIndex ?? (typeof seg.text === 'string' ? startByte + Buffer.byteLength(seg.text, 'utf8') : null);
    if (!Number.isSafeInteger(partIndex) || partIndex < 0
      || !Number.isSafeInteger(startByte) || startByte < 0
      || !Number.isSafeInteger(endByte) || endByte < startByte) {
      continue;
    }

    let target = null;
    const candidate = logicalParts[partIndex];
    if (candidate?.kind === 'text' && endByte <= Buffer.byteLength(candidate.text, 'utf8')) {
      target = { text: candidate.text, cpOffset: candidate.cpOffset ?? 0 };
    } else if (fallbackText && endByte <= fallbackBytes) {
      target = { text: fallbackText, cpOffset: 0 };
    }
    if (!target) continue;

    const start_index = target.cpOffset + byteOffsetToCodePoint(target.text, startByte);
    const end_index = target.cpOffset + byteOffsetToCodePoint(target.text, endByte);
    for (const idx of Array.isArray(support.groundingChunkIndices) ? support.groundingChunkIndices : []) {
      const web = chunks[idx]?.web;
      if (!validHttpUrl(web?.uri)) continue;
      const key = `${web.uri}\0${start_index}\0${end_index}`;
      if (citationKeys.has(key)) continue;
      citationKeys.add(key);
      citations.push({
        type: 'url_citation',
        url: web.uri,
        title: typeof web.title === 'string' && web.title ? web.title : web.uri,
        start_index,
        end_index,
      });
    }
  }

  return { queries, sources, citations };
}
