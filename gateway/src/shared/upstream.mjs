import { ResponsesError } from '../standard/errors.mjs';

// Headers for a JSON request body sent through auth's egress.
export function jsonEgressHeaders(bytes, { stream = false, requestId } = {}) {
  return {
    'content-type': 'application/json',
    'content-length': String(bytes.length),
    'accept-encoding': 'identity',
    accept: stream ? 'text/event-stream' : 'application/json',
    ...(requestId ? { 'x-request-id': requestId } : {}),
  };
}

// Reject upstream responses the relays cannot read safely; return the Connection header names.
export function checkUpstreamHeaders(response) {
  const connectionNames = (response.headers.connection ?? '').toLowerCase().split(',').map(name => name.trim());
  if (response.statusCode < 200 || response.statusCode > 599 || (response.statusCode >= 300 && response.statusCode < 400)
      || connectionNames.some(name => ['content-type', 'content-encoding'].includes(name))
      || (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
    throw new ResponsesError('Unsupported upstream response.', null, 'upstream_protocol_error', 502);
  }
  return connectionNames;
}

export function inspectResponse(response, { mark, diagnosticLog }) {
  const names = checkUpstreamHeaders(response);
  diagnosticLog?.('upstream_headers', {
    status: response.statusCode,
    elapsed_ms: mark('upstream_headers'),
    response_kind: response.headers['content-type']?.includes('text/event-stream') ? 'sse' : 'json',
  });
  return names;
}
