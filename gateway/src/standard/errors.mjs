import { json, object } from '../utils.mjs';

export class ResponsesError extends Error {
  constructor(message, param = null, code = 'invalid_request', status = 400) {
    super(message);
    Object.assign(this, { param, code, status });
  }
}

export function invalid(param, message) {
  throw new ResponsesError(message, param);
}

export function unsupported(param, message = 'This parameter is not supported on this route.') {
  throw new ResponsesError(message, param, 'unsupported_parameter');
}

export function unknown(param) {
  throw new ResponsesError('Unknown parameter or item type.', param, 'unknown_parameter');
}

export function normalizeUpstreamError(parsed, status) {
  const unwrapped = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
  const raw = unwrapped?.error;
  if (!object(raw) || typeof raw.message !== 'string') {
    return { message: 'Upstream rejected the request.', type: status >= 500 ? 'api_error' : 'invalid_request_error', param: null, code: 'upstream_error' };
  }
  const code = typeof raw.code === 'string' && raw.code
    ? raw.code
    : typeof raw.status === 'string' && raw.status
      ? raw.status.toLowerCase()
      : 'upstream_error';
  const type = typeof raw.type === 'string' && raw.type
    ? raw.type
    : status >= 500 ? 'api_error' : 'invalid_request_error';
  return { message: raw.message, type, param: typeof raw.param === 'string' ? raw.param : null, code };
}

export function errorBody(status, code, message, param = null) {
  return { error: { message, type: status >= 500 ? 'api_connection_error' : 'invalid_request_error', param, code } };
}

const defaultMessages = {
  invalid_api_key: 'A valid bridge Bearer key is required.',
  not_found: 'Route not found.',
  method_not_allowed: 'Method not allowed.',
  query_not_allowed: 'Query parameters are not supported.',
  invalid_connection_headers: 'Connection-specific content headers are not supported.',
  model_not_allowed: 'This Bridge key cannot access the requested model.',
  unsupported_protocol: 'This endpoint does not support the assigned upstream protocol.',
  invalid_request: 'model is required.',
  invalid_json: 'Request body must be valid JSON.',
  duplicate_json_key: 'Request JSON must not repeat top-level keys.',
  body_too_large: 'Request JSON body exceeds the 64 MiB limit.',
  unsupported_encoding: 'Unsupported request encoding.',
  unsupported_media_type: 'Content-Type must be application/json.',
  request_aborted: 'The request was interrupted.',
  usage_unavailable: 'Usage statistics are unavailable.',
  upstream_error: 'Upstream rejected the request.',
  upstream_network_error: 'Unable to reach upstream.',
  upstream_timeout: 'Upstream connection or idle timeout.',
  upstream_stream_error: 'Upstream response was interrupted.',
  upstream_protocol_error: 'Unsupported upstream response.',
};

export function defaultErrorMessage(code) {
  return defaultMessages[code] ?? 'Request failed.';
}

export function error(res, status, code, param = null) {
  json(res, status, errorBody(status, code, defaultErrorMessage(code), param));
}
