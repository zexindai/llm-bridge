import http from 'node:http';
import { readBody, parseJSON } from './body.mjs';
import { ResponsesError } from '../standard/errors.mjs';

const ALLOWED_FORWARD_HEADERS = ['content-type', 'accept', 'content-length', 'content-encoding', 'accept-encoding', 'x-request-id'];

function sanitizeForwardHeaders(headers = {}) {
  const out = {};
  for (const name of ALLOWED_FORWARD_HEADERS) {
    if (headers[name] !== undefined) out[name] = headers[name];
  }
  return out;
}

function validateUpstreamPath(upstreamPath) {
  if (typeof upstreamPath !== 'string' || !upstreamPath.startsWith('/')
      || /[?#\\%\x00-\x1f\x7f]/.test(upstreamPath) || upstreamPath.includes('//') || upstreamPath.includes('..')) {
    throw new ResponsesError('Invalid upstream egress path.', null, 'invalid_request', 400);
  }
}

/**
 * Create the Unix Domain Socket HTTP transport targeting auth's app.sock.
 * Gateway never touches upstream API keys or OAuth credentials.
 */
export function createAuthTransport(config, { request = http.request } = {}) {
  // One signal covers connecting, waiting for headers and consuming the response.
  // Node detaches its abort listener when the ClientRequest closes.
  function openRequest({ method, path, headers, bytes, signal, mark = () => {} }) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      let incoming;
      const req = request({ socketPath: config.authSocket, path, method, headers, signal }, res => {
        clearTimeout(timer);
        incoming = res;
        mark('upstream_headers');
        resolve(res);
      });
      const timeout = () => {
        const err = new ResponsesError('Upstream connection or idle timeout.', null, 'upstream_timeout', 504);
        if (incoming) incoming.destroy(err);
        else req.destroy(err);
      };
      const timer = setTimeout(timeout, config.connectTimeoutMs);
      timer.unref();
      req.once('close', () => clearTimeout(timer));
      req.once('socket', socket => {
        const connected = () => {
          if (req.destroyed) return;
          clearTimeout(timer);
          mark('upstream_connected');
        };
        if (!socket.connecting) connected();
        else socket.once('connect', connected);
      });
      req.once('finish', () => mark('upstream_sent'));
      req.setTimeout(config.idleTimeoutMs, timeout);
      req.once('error', err => {
        reject(err instanceof ResponsesError ? err : new ResponsesError('Unable to reach auth daemon.', null, 'upstream_network_error', 502));
      });
      req.once('upgrade', (_response, socket) => {
        socket.destroy();
        reject(new ResponsesError('Unsupported upstream response.', null, 'upstream_protocol_error', 502));
      });
      mark('upstream_request');
      req.end(bytes);
    });
  }

  function openEgress(slot, upstreamPath, { headers, bytes, signal, mark }) {
    validateUpstreamPath(upstreamPath);
    return openRequest({
      method: 'POST',
      path: `/v1/egress/${slot}${upstreamPath}`,
      headers: sanitizeForwardHeaders(headers),
      bytes, signal, mark,
    });
  }

  async function getJSON(path, { requestId } = {}) {
    const headers = { accept: 'application/json' };
    if (requestId) headers['x-request-id'] = requestId;
    const res = await openRequest({ method: 'GET', path, headers });
    const raw = await readBody(res, { upstream: true });
    const parsed = parseJSON(raw, true);
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const code = parsed?.error?.code ?? parsed?.code ?? 'upstream_unavailable';
      const err = new ResponsesError(parsed?.error?.message ?? 'Auth service returned an error.', null, code, res.statusCode);
      throw err;
    }
    return parsed;
  }

  function listModels(slot, opts = {}) {
    return getJSON(`/v1/upstreams/${slot}/models`, opts).then(doc => {
      if (!doc || !Array.isArray(doc.models)) {
        throw new ResponsesError('Invalid dynamic model catalog response.', null, 'invalid_model_catalog', 502);
      }
      return doc.models;
    });
  }

  return Object.freeze({ openEgress, listModels });
}
