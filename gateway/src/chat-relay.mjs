import { pipeline } from 'node:stream';
import { readAuthorizedChatBody } from './model-access.mjs';
import { reasoningFields, reasoningObserver, requestShape } from './reasoning-diagnostics.mjs';
import { usageObserver } from './usage-observer.mjs';
import { embeddingModels } from './embeddings.mjs';
import { validateChat } from './standard/chat-schema.mjs';
import { writeChatChunks } from './standard/chat-events.mjs';
import { ResponsesError, defaultErrorMessage, error, errorBody, normalizeUpstreamError } from './standard/errors.mjs';
import { parseJSON, readBody } from './shared/body.mjs';
import { chatEvents, sseRawFrames, writeChunk } from './shared/sse.mjs';
import { chatToGemini } from './gemini/from-chat.mjs';
import { GeminiChatStream, fromGeminiChatResponse } from './gemini/to-chat.mjs';
import { createGeminiTransport, isGeminiNativeRoute } from './gemini/transport.mjs';
import { geminiChatUsage } from './gemini/usage.mjs';
import { chatToChatGPTResponses } from './chatgpt/from-chat.mjs';
import { ChatGPTToChatStream, fromChatGPTResponse } from './chatgpt/to-chat.mjs';
import { buildSanitizedSIWCError, headerUpstreamRequestId } from './chatgpt/passthrough.mjs';
import { json, redact } from './utils.mjs';

export const requestHeaders = ['content-type', 'accept', 'content-length', 'content-encoding', 'accept-encoding'];
const responseHeaders = ['content-type', 'content-length', 'content-encoding', 'content-language', 'retry-after', 'cache-control', 'vary', 'x-upstream-request-id'];
const hopHeaders = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function selectHeaders(headers, names) {
  const excluded = new Set([...hopHeaders, ...(headers.connection ?? '').toLowerCase().split(',').map(s => s.trim())]);
  return Object.fromEntries(names.filter(name => headers[name] !== undefined && !excluded.has(name)).map(name => [name, headers[name]]));
}

function checkUpstreamHeaders(response) {
  const connectionNames = (response.headers.connection ?? '').toLowerCase().split(',').map(s => s.trim());
  if (response.statusCode < 200 || response.statusCode > 599 || (response.statusCode >= 300 && response.statusCode < 400)
      || connectionNames.some(name => ['content-type', 'content-encoding'].includes(name))
      || (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
    throw new ResponsesError('Unsupported upstream response.', null, 'upstream_protocol_error', 502);
  }
  return connectionNames;
}

export async function relayChat(req, res, config, {
  client, policy, authTransport, requestId, onFallback, mark, diagnosticLog,
  setModel, setUpstream, setUpstreamRequestId, setUsage, setFault, metered,
}) {
  let upstream;
  let observer;
  let transport;
  let rejectPending;
  let stopped = false;
  // Set once this relay has written Chat SSE headers and owns the event framing.
  let chatSSE = false;

  const stop = () => {
    req.unpipe(upstream);
    if (observer) { req.unpipe(observer); observer.unpipe(upstream); observer.destroy(); }
    transport?.stop();
    rejectPending?.(new Error('Request stopped'));
  };
  const fail = (status, code, param = null, message = null) => {
    if (stopped) return;
    stopped = true;
    setFault(code, param);
    stop();
    req.resume();
    if (res.headersSent) {
      // The 200 status is already sent: report the error in-band, as both OpenAI SDKs
      // raise APIError for a data event with a top-level error, then end without [DONE].
      if (chatSSE && !res.destroyed && !res.writableEnded) {
        res.end(`data: ${JSON.stringify(errorBody(status, code, message ?? defaultErrorMessage(code), param))}\n\n`);
      } else res.destroy();
    } else if (message !== null) json(res, status, errorBody(status, code, message, param));
    else error(res, status, code, param);
  };
  const cancel = () => {
    if (stopped || res.writableFinished) return;
    stopped = true;
    setFault('client_disconnected');
    stop();
  };
  req.once('aborted', cancel);
  req.once('error', cancel);
  res.once('close', cancel);
  res.once('error', cancel);

  try {
    const { bytes, chat } = await readAuthorizedChatBody(req, null);
    if (stopped) return;

    const routeMatch = policy.resolve(client.clientId, chat?.model);
    if (!routeMatch) {
      if (typeof chat?.model !== 'string' || !chat.model.length) return fail(400, 'invalid_request', 'model');
      const denied = policy.deniedModelError(client.clientId, chat.model);
      return fail(denied.status, denied.code, denied.param, denied.message);
    }
    await policy.authorizeModel(client.clientId, routeMatch, authTransport, { requestId });
    if (stopped) return;
    setModel(routeMatch.canonicalModel);
    if (Object.hasOwn(embeddingModels, routeMatch.canonicalModel)) {
      return fail(403, 'model_not_allowed', 'model');
    }

    validateChat(chat);
    const clientStream = chat.stream === true;
    const bridgeApiKeys = config?.bridgeApiKeys ?? [];

    // Branch A: Chat Completions -> ChatGPT Responses translation.
    if (routeMatch.upstream.protocol === 'siwc-responses') {
      const outbound = chatToChatGPTResponses(chat, {
        upstreamModel: routeMatch.upstreamModel,
        canonicalModel: routeMatch.canonicalModel,
        clientKey: client.key,
      });
      const payloadBytes = Buffer.from(JSON.stringify(outbound));
      setUpstream(routeMatch.upstreamSlot);

      const response = await new Promise((resolve, reject) => {
        rejectPending = reject;
        transport = authTransport.openEgress(routeMatch.upstreamSlot, '/v1/responses', {
          headers: {
            'content-type': 'application/json',
            'content-length': String(payloadBytes.length),
            'accept-encoding': 'identity',
            accept: clientStream ? 'text/event-stream' : 'application/json',
            ...(requestId ? { 'x-request-id': requestId } : {}),
          },
          write: target => target.end(payloadBytes),
          mark,
          onError: err => {
            if (rejectPending) rejectPending(err);
            else if (err instanceof ResponsesError) fail(err.status, err.code, err.param, err.message);
            else fail(502, 'upstream_network_error');
          },
          onResponse: value => {
            value.once('error', () => {
              if (!stopped) fail(502, 'upstream_stream_error');
            });
            resolve(value);
          },
        });
      });
      rejectPending = undefined;
      if (stopped) { response.destroy(); return; }

      const connectionNames = checkUpstreamHeaders(response);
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
        if (stopped) return;
        const sanitizedError = buildSanitizedSIWCError(errBytes, response.statusCode, bridgeApiKeys);
        setFault(sanitizedError.code);
        if (response.headers['retry-after'] && !connectionNames.includes('retry-after')) {
          res.setHeader('retry-after', response.headers['retry-after']);
        }
        stopped = true;
        stop();
        json(res, response.statusCode, { error: sanitizedError });
        return;
      }

      const streamOpts = { canonicalModel: routeMatch.canonicalModel, clientKey: client.key };
      if (clientStream) {
        if (!response.headers['content-type']?.toLowerCase().includes('text/event-stream')) {
          throw new ResponsesError('Expected an upstream SSE response.', null, 'upstream_protocol_error', 502);
        }
        const stream = new ChatGPTToChatStream(chat, streamOpts);
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
          ...(upstreamReqId ? { 'x-upstream-request-id': upstreamReqId } : {}),
        });
        res.flushHeaders();
        chatSSE = true;
        let textSeen = false;
        for await (const frame of sseRawFrames(response, () => mark('upstream_first_chunk'))) {
          if (stopped) return;
          if (!frame.data || frame.data === '[DONE]') continue;
          const parsed = parseJSON(frame.data, true);
          stream.push(parsed);
          if (stream.usage) setUsage(stream.usage);
          if (stream.hasText && !textSeen) { textSeen = true; mark('first_text'); }
          await writeChatChunks(res, stream);
        }
        if (stopped) return;
        stream.finish();
        if (stream.usage) setUsage(stream.usage);
        await writeChatChunks(res, stream);
        await writeChunk(res, 'data: [DONE]\n\n');
        res.end();
      } else {
        const payload = parseJSON(await readBody(response, { upstream: true, onFirstChunk: () => mark('upstream_first_chunk') }), true);
        const result = fromChatGPTResponse(payload, chat, streamOpts);
        setUsage(result.usage);
        if (stopped) return;
        if (result.choices[0]?.message?.content) mark('first_text');
        json(res, 200, result);
      }

      stopped = true;
      stop();
      return;
    }

    // Branch B: Chat Completions -> Gemini native translation.
    if (isGeminiNativeRoute(routeMatch)) {
      const buildBody = protocol => chatToGemini(chat, {
        canonicalModel: routeMatch.canonicalModel,
        protocol,
        clientKey: client.key,
      });
      const initialBuilt = buildBody(routeMatch.upstream.protocol);

      if (diagnosticLog) {
        const fields = reasoningFields(initialBuilt.request);
        diagnosticLog('reasoning_diagnostic', {
          inspection: 'ok',
          fields,
          request_shape: requestShape(initialBuilt.request),
          present: Object.keys(fields).length > 0,
        });
      }

      const geminiTransport = createGeminiTransport(authTransport, {
        routeMatch,
        requestId,
        mark,
        onFallback: onFallback(routeMatch.upstreamSlot),
        onError: err => {
          if (rejectPending) rejectPending(err);
          else if (err instanceof ResponsesError) fail(err.status, err.code, err.param, err.message);
          else fail(502, 'upstream_network_error');
        },
      });
      transport = geminiTransport;
      setUpstream(routeMatch.upstreamSlot);

      const { response, protocol: actualProtocol, built: activeBuilt } = await new Promise((resolve, reject) => {
        rejectPending = reject;
        geminiTransport.send({ stream: clientStream, initialBuilt, buildBody }, result => {
          result.response.once('error', () => {
            if (!stopped) fail(502, 'upstream_stream_error');
          });
          resolve(result);
        });
      });
      rejectPending = undefined;
      if (stopped) { response.destroy(); return; }

      const connectionNames = checkUpstreamHeaders(response);
      if (diagnosticLog) {
        diagnosticLog('upstream_headers', {
          status: response.statusCode,
          elapsed_ms: mark('upstream_headers'),
          response_kind: response.headers['content-type']?.includes('text/event-stream') ? 'sse' : 'json',
        });
      }

      if (response.statusCode >= 400) {
        const errBytes = await readBody(response, { upstream: true, onFirstChunk: () => mark('upstream_first_chunk') });
        let parsed;
        try {
          parsed = JSON.parse(redact(errBytes.toString('utf8'), ...bridgeApiKeys));
          setUsage(geminiChatUsage(parsed?.usageMetadata) ?? parsed?.usage);
        } catch { /* Do not forward HTML or arbitrary upstream bodies. */ }
        const normalized = normalizeUpstreamError(parsed, response.statusCode);
        if (stopped) return;
        if (response.headers['retry-after'] && !connectionNames.includes('retry-after')) {
          res.setHeader('retry-after', response.headers['retry-after']);
        }
        stopped = true;
        stop();
        json(res, response.statusCode, { error: normalized });
        return;
      }

      const adapterOpts = {
        canonicalModel: routeMatch.canonicalModel,
        protocol: actualProtocol,
        clientKey: client.key,
        tools: activeBuilt.tools,
      };

      if (clientStream) {
        if (!response.headers['content-type']?.toLowerCase().includes('text/event-stream')) {
          throw new ResponsesError('Expected an upstream SSE response.', null, 'upstream_protocol_error', 502);
        }
        const stream = new GeminiChatStream(chat, adapterOpts);
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
        res.flushHeaders();
        chatSSE = true;
        let textSeen = false;
        for await (const data of chatEvents(response, () => mark('upstream_first_chunk'))) {
          if (stopped) return;
          if (data === '[DONE]') break;
          if (!data) continue;
          const parsed = parseJSON(data, true);
          if (parsed?.usageMetadata) setUsage(geminiChatUsage(parsed.usageMetadata));
          stream.push(parsed);
          if (stream.hasText && !textSeen) { textSeen = true; mark('first_text'); }
          await writeChatChunks(res, stream);
        }
        if (stopped) return;
        stream.finish();
        if (stream.usage) setUsage(stream.usage);
        await writeChatChunks(res, stream);
        await writeChunk(res, 'data: [DONE]\n\n');
        res.end();
      } else {
        const payload = parseJSON(await readBody(response, { upstream: true, onFirstChunk: () => mark('upstream_first_chunk') }), true);
        const result = fromGeminiChatResponse(payload, chat, adapterOpts);
        setUsage(result.usage);
        if (stopped) return;
        if (result.choices[0]?.message?.content) mark('first_text');
        json(res, 200, result);
      }

      stopped = true;
      stop();
      return;
    }

    // Branch C: OpenAI-compatible MaaS raw-byte passthrough (strictly validated above).
    const headers = selectHeaders(req.headers, requestHeaders);
    headers['content-type'] ??= 'application/json';
    headers['content-length'] = String(bytes.length);
    if (requestId) headers['x-request-id'] = requestId;
    setUpstream(routeMatch.upstreamSlot);

    transport = authTransport.openEgress(routeMatch.upstreamSlot, '/chat/completions', {
      headers,
      mark,
      write: target => {
        upstream = target;
        if (diagnosticLog) {
          observer = reasoningObserver(details => diagnosticLog('reasoning_diagnostic', details), req.headers['content-encoding'], { includeRequestShape: true });
          observer.once('error', () => fail(502, 'upstream_network_error'));
          observer.pipe(upstream);
        }
        (observer ?? upstream).end(bytes);
      },
      onError: err => err instanceof ResponsesError ? fail(err.status, err.code, err.param, err.message) : fail(502, 'upstream_network_error'),
      onResponse: response => {
        if (stopped) { response.destroy(); return; }
        const status = response.statusCode;
        if (diagnosticLog) {
          const contentType = response.headers['content-type'] ?? '';
          diagnosticLog('upstream_headers', {
            status,
            elapsed_ms: mark('upstream_headers'),
            response_kind: contentType.includes('text/event-stream') ? 'sse' : contentType.includes('application/json') ? 'json' : 'other',
          });
        }
        response.once('data', () => {
          const elapsed_ms = mark('upstream_first_chunk');
          if (diagnosticLog) diagnosticLog('upstream_first_chunk', { elapsed_ms });
        });
        const connectionNames = (response.headers.connection ?? '').toLowerCase().split(',').map(s => s.trim());
        if (status < 200 || status > 599 || connectionNames.includes('content-encoding')) {
          response.resume();
          return fail(502, 'upstream_protocol_error');
        }
        res.writeHead(status, selectHeaders(response.headers, responseHeaders));
        res.flushHeaders();
        response.once('aborted', () => fail(502, 'upstream_stream_error'));
        const meter = metered
          ? usageObserver(response.headers, {
              onUsage: setUsage,
              onModel: () => {},
              onFault: () => { setFault('upstream_stream_error'); },
            })
          : undefined;
        pipeline(...[response, meter, res].filter(Boolean), err => {
          if (err) fail(502, 'upstream_stream_error');
        });
      },
    });
  } catch (err) {
    if (err instanceof ResponsesError) fail(err.status, err.code, err.param, err.message);
    else fail(502, 'upstream_network_error');
  }
}
