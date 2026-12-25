import { ResponsesError } from '../standard/errors.mjs';
import { readBody, parseJSON } from '../shared/body.mjs';
import { sseRawFrames, writeChunk } from '../shared/sse.mjs';
import { json, object, redact } from '../utils.mjs';

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

// The request body sent to auth for a ChatGPT Responses passthrough: the client's body as-is,
// except for the upstream model and two standard forms the ChatGPT upstream rejects (verified
// 2026-12-24/25), each sent in its equivalent accepted form:
// - a string input ("Input must be a list") becomes one user message;
// - a system message ("System messages are not allowed") becomes a developer message.
export function toChatGPTBody(body, upstreamModel) {
  let input = body.input;
  if (typeof input === 'string') {
    input = [{ type: 'message', role: 'user', content: input }];
  } else if (Array.isArray(input) && input.some(isSystemMessage)) {
    input = input.map(item => (isSystemMessage(item) ? { ...item, role: 'developer' } : item));
  }
  return { ...body, model: upstreamModel, ...(input !== body.input ? { input } : {}) };
}

function isSystemMessage(item) {
  return item !== null && typeof item === 'object' && (item.type === undefined || item.type === 'message') && item.role === 'system';
}

const SIWC_ERROR_MESSAGES = {
  busy: 'Upstream subscription concurrency limit reached; retry later.',
  invalid_request: 'Invalid request payload for Responses upstream.',
  invalid_arguments: 'Unsupported request parameter for Responses upstream.',
  forbidden_header: 'Forbidden request header rejected by upstream auth.',
  payload_too_large: 'Request body exceeds the upstream size limit.',
  model_not_available: 'Requested model is not available on this subscription account.',
  not_connected: 'Subscription upstream is not connected; authorize via admin.',
  plan_not_authorized: 'Subscription plan is not authorized for direct API access.',
  subscription_sharing_usage_limit_exceeded: 'Subscription usage limit reached.',
  subscription_sharing_usage_unavailable: 'Subscription usage service temporarily unavailable.',
  subscription_sharing_user_unavailable: 'Subscription user validation temporarily unavailable.',
  subscription_sharing_user_not_eligible: 'Subscription account is not eligible for sharing access.',
  subscription_sharing_invalid_user: 'Subscription user rejected by upstream.',
  upstream_unavailable: 'Upstream subscription service is temporarily unavailable.',
  upstream_unauthorized: 'Upstream authentication rejected.',
  upstream_forbidden: 'Upstream access forbidden.',
  upstream_rate_limited: 'Upstream rate limit exceeded.',
  refresh_uncertain: 'OAuth refresh state is uncertain; reauthorization required.',
};

export function headerUpstreamRequestId(headers) {
  const val = headers['x-upstream-request-id'];
  return typeof val === 'string' && SAFE_REQUEST_ID_RE.test(val) ? val : null;
}

export function buildSanitizedSIWCError(bytes, status, bridgeApiKeys) {
  let code = status >= 500 ? 'upstream_error' : 'invalid_request';
  let action = status >= 500 ? 'retry_later' : 'fix_request';
  let message;
  let upstreamRequestId;
  try {
    const rawText = redact(bytes.toString('utf8'), ...bridgeApiKeys);
    const parsed = JSON.parse(rawText);
    const errObj = parsed?.error ?? parsed;
    if (typeof errObj?.code === 'string' && /^[a-z0-9_.-]{1,80}$/.test(errObj.code)) code = errObj.code;
    if (typeof errObj?.action === 'string' && /^[a-z0-9_.-]{1,80}$/.test(errObj.action)) action = errObj.action;
    if (typeof errObj?.message === 'string' && errObj.message) message = errObj.message.slice(0, 2048);
    if (typeof errObj?.upstream_request_id === 'string' && SAFE_REQUEST_ID_RE.test(errObj.upstream_request_id)) {
      upstreamRequestId = errObj.upstream_request_id;
    }
  } catch { /* Fall back to generic message when error body is not JSON. */ }

  return {
    message: message ?? SIWC_ERROR_MESSAGES[code] ?? 'Upstream rejected the Responses request.',
    type: status >= 500 ? 'api_connection_error' : 'invalid_request_error',
    param: null,
    code,
    action,
    ...(upstreamRequestId ? { upstream_request_id: upstreamRequestId } : {}),
  };
}

export async function forwardResponses(response, res, {
  connectionNames, clientStream, bridgeApiKeys, setUpstreamRequestId, diagnosticLog,
  mark, setFault, setUsage, stop, isStopped,
}) {
  const upstreamReqId = headerUpstreamRequestId(response.headers);
  if (upstreamReqId) {
    setUpstreamRequestId?.(upstreamReqId);
    res.setHeader('x-upstream-request-id', upstreamReqId);
  }

  if (diagnosticLog) {
    diagnosticLog('upstream_headers', {
      status: response.statusCode,
      elapsed_ms: mark('upstream_headers'),
      response_kind: response.headers['content-type']?.includes('text/event-stream') ? 'sse' : 'json',
    });
  }

  if (response.statusCode >= 400) {
    const errBytes = await readBody(response, { upstream: true, onFirstChunk: () => mark('upstream_first_chunk') });
    if (isStopped()) return;
    const sanitizedError = buildSanitizedSIWCError(errBytes, response.statusCode, bridgeApiKeys);
    setFault(sanitizedError.code);
    if (response.headers['retry-after'] && !connectionNames.includes('retry-after')) {
      res.setHeader('retry-after', response.headers['retry-after']);
    }
    stop();
    json(res, response.statusCode, { error: sanitizedError });
    return;
  }

  if (clientStream) {
    if (!response.headers['content-type']?.toLowerCase().includes('text/event-stream')) {
      throw new ResponsesError('Expected an upstream SSE response.', null, 'upstream_protocol_error', 502);
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
      ...(upstreamReqId ? { 'x-upstream-request-id': upstreamReqId } : {}),
    });
    res.flushHeaders();

    let textSeen = false;
    let completed = false;
    let terminalErrorSeen = false;
    for await (const frame of sseRawFrames(response, () => mark('upstream_first_chunk'))) {
      if (isStopped()) return;
      if (frame.data && frame.data !== '[DONE]') {
        try {
          const parsed = JSON.parse(frame.data);
          const kind = parsed?.type ?? frame.eventName;
          if (kind === 'response.output_text.delta' && !textSeen) {
            textSeen = true;
            mark('first_text');
          } else if (kind === 'response.completed') {
            setUsage(parsed?.response?.usage ?? parsed?.usage);
            if (parsed?.response?.status === 'completed') completed = true;
          } else if (kind === 'response.failed' || kind === 'error') {
            terminalErrorSeen = true;
            setFault(parsed?.error?.code ?? parsed?.response?.error?.code ?? 'upstream_stream_error');
          } else if (kind === 'response.incomplete') {
            terminalErrorSeen = true;
            setFault('response_incomplete');
          }
        } catch { /* Pass through non-JSON/comment SSE frames untouched. */ }
      }
      await writeChunk(res, frame.rawText);
    }
    if (isStopped()) return;
    if (!completed && !terminalErrorSeen) {
      setFault('upstream_stream_error');
      await writeChunk(res, `event: error\ndata: ${JSON.stringify({ type: 'error', error: { code: 'upstream_stream_error', message: 'Upstream SSE stream ended before completion.' } })}\n\n`);
    }
    res.end();
  } else {
    const rawOut = await readBody(response, { upstream: true, onFirstChunk: () => mark('upstream_first_chunk') });
    const parsed = parseJSON(rawOut, true);
    if (!object(parsed)) throw new ResponsesError('Upstream returned an invalid response object.', null, 'upstream_protocol_error', 502);
    setUsage(parsed.usage);
    if (parsed.status === 'failed' || parsed.status === 'incomplete') {
      setFault(parsed.error?.code ?? (parsed.status === 'incomplete' ? 'response_incomplete' : 'response_failed'));
    }
    if (Array.isArray(parsed.output) && parsed.output.some(item => item?.content?.some?.(p => p?.type === 'output_text' && p.text))) {
      mark('first_text');
    }
    if (isStopped()) return;
    json(res, 200, rawOut);
  }
}
