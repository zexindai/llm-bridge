import { randomUUID } from 'node:crypto';
import { ResponsesError } from '../standard/errors.mjs';
import { object } from '../utils.mjs';

const present = value => value != null && (!Array.isArray(value) || value.length > 0);
const invalid = (message, param) => { throw new ResponsesError(message, param, 'unsupported_search_option'); };

export function validateSearchOptions(tool, param = 'tools') {
  if (!object(tool)) throw new ResponsesError('Expected search settings.', param);
  if (tool.external_web_access === false || ['cached', 'indexed'].includes(tool.external_web_access)) {
    invalid('GCP search supports live web access only. In Codex, switch cached search to Live, or set web_search = "live" in config.toml.', `${param}.external_web_access`);
  }
  for (const key of ['filters', 'user_location']) {
    if (present(tool[key]) && (!object(tool[key]) || Object.values(tool[key]).some(present))) {
      invalid(`GCP search does not support ${key}.`, `${param}.${key}`);
    }
  }
}

function validUrl(value) {
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password; }
  catch { return false; }
}

export function citations(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap(annotation => {
    const source = annotation?.url_citation ?? annotation;
    if (annotation?.type !== 'url_citation' || !object(source) || !validUrl(source.url)
      || !Number.isSafeInteger(source.start_index) || !Number.isSafeInteger(source.end_index)
      || source.start_index < 0 || source.end_index < source.start_index) return [];
    return [{ type: 'url_citation', start_index: source.start_index, end_index: source.end_index,
      url: source.url, title: typeof source.title === 'string' ? source.title : source.url }];
  });
}

export function searchEvidence(message) {
  const google = message?.extra_properties?.google;
  const queries = Array.isArray(google?.web_search_queries) ? google.web_search_queries.filter(query => typeof query === 'string' && query.length) : [];
  const annotations = citations(message?.annotations);
  if (!queries.length && !annotations.length) return null;
  return { queries, annotations };
}

export function webSearchItem(evidence) {
  const sources = [...new Map(evidence.annotations.map(source => [source.url, { type: 'url', url: source.url, title: source.title }])).values()];
  return { id: `ws_${randomUUID().replaceAll('-', '')}`, type: 'web_search_call', status: 'completed',
    action: { type: 'search', query: evidence.queries[0] ?? '', ...(evidence.queries.length ? { queries: evidence.queries } : {}), sources } };
}
