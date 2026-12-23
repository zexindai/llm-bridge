import http from 'node:http';
import { readBody, parseJSON } from './body.mjs';
import { ResponsesError } from '../standard/errors.mjs';

const ALLOWED_FORWARD_HEADERS = ['content-type', 'accept', 'content-length', 'content-encoding', 'accept-encoding', 'x-request-id'];

export function sanitizeForwardHeaders(headers = {}, { includeContentEncoding = true } = {}) {
  const out = {};
  for (const name of ALLOWED_FORWARD_HEADERS) {
    if (name === 'content-encoding' && !includeContentEncoding) continue;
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
  function openRequest({ method, path, headers = {}, write, signal, mark = () => {}, onError, onResponse }) {
    let active;
    let incoming;
    let timer;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };

    const fail = err => {
      if (settled) return;
      settled = true;
      cleanup();
      active?.destroy();
      incoming?.destroy();
      onError?.(err);
    };

    const onAbort = () => {
      settled = true;
      cleanup();
      active?.destroy();
      incoming?.destroy();
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return { stop: onAbort };
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const req = request({
      socketPath: config.authSocket,
      path,
      method,
      headers,
    }, res => {
      if (settled || req !== active) {
        res.destroy();
        return;
      }
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      incoming = res;
      mark('upstream_headers');
      onResponse(res);
    });
    active = req;

    const timeout = () => fail(new ResponsesError('Upstream connection or idle timeout.', null, 'upstream_timeout', 504));
    timer = setTimeout(timeout, config.connectTimeoutMs);
    timer.unref();

    req.once('socket', socket => {
      const connected = () => {
        if (settled || active !== req) return;
        clearTimeout(timer);
        mark('upstream_connected');
      };
      if (!socket.connecting) connected();
      else socket.once(socket.encrypted ? 'secureConnect' : 'connect', connected);
    });
    req.once('finish', () => mark('upstream_sent'));
    req.setTimeout(config.idleTimeoutMs, timeout);
    req.once('error', err => fail(err instanceof ResponsesError ? err : new ResponsesError('Unable to reach auth daemon.', null, 'upstream_network_error', 502)));
    req.once('upgrade', (_response, socket) => {
      socket.destroy();
      fail(new ResponsesError('Unsupported upstream response.', null, 'upstream_protocol_error', 502));
    });

    mark('upstream_request');
    if (write) write(req);
    else req.end();

    return {
      stop: () => {
        settled = true;
        cleanup();
        active?.destroy();
        incoming?.destroy();
      },
    };
  }

  function openEgress(slot, upstreamPath, { headers = {}, write, signal, mark, onError, onResponse }) {
    validateUpstreamPath(upstreamPath);
    return openRequest({
      method: 'POST',
      path: `/v1/egress/${slot}${upstreamPath}`,
      headers: sanitizeForwardHeaders(headers),
      write,
      signal,
      mark,
      onError,
      onResponse,
    });
  }

  function postJSON(slot, upstreamPath, payloadBytes, { headers = {}, signal, mark } = {}) {
    validateUpstreamPath(upstreamPath);
    const bytes = Buffer.isBuffer(payloadBytes) ? payloadBytes : Buffer.from(JSON.stringify(payloadBytes));
    let handle;
    const promise = new Promise((resolve, reject) => {
      handle = openRequest({
        method: 'POST',
        path: `/v1/egress/${slot}${upstreamPath}`,
        headers: {
          ...sanitizeForwardHeaders(headers, { includeContentEncoding: false }),
          'content-type': 'application/json',
          'content-length': String(bytes.length),
          'accept-encoding': 'identity',
        },
        write: target => target.end(bytes),
        signal,
        mark,
        onError: reject,
        onResponse: res => resolve(res),
      });
    });
    return { promise, stop: () => handle?.stop() };
  }

  async function getJSON(path, { requestId } = {}) {
    const headers = { accept: 'application/json' };
    if (requestId) headers['x-request-id'] = requestId;
    const res = await new Promise((resolve, reject) => {
      openRequest({
        method: 'GET',
        path,
        headers,
        onError: reject,
        onResponse: resolve,
      });
    });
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

  function getStatus(slot, opts = {}) {
    return getJSON(`/v1/upstreams/${slot}/status`, opts);
  }

  return Object.freeze({
    openEgress,
    postJSON,
    listModels,
    getStatus,
  });
}
