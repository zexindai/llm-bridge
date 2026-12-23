import { createGoogleChatTransport } from './openai-chat/transport.mjs';
import { readBody, parseJSON } from './shared/body.mjs';
import { chatEvents, writeEvents } from './shared/sse.mjs';
import { embeddingModels } from './embeddings.mjs';
import { reasoningFields, requestShape } from './reasoning-diagnostics.mjs';
import { ResponsesError, errorBody, normalizeUpstreamError } from './standard/errors.mjs';
import { validateResponses } from './standard/responses-schema.mjs';
import { ResponsesStream, fromChatResponse } from './openai-chat/to-responses.mjs';
import { toChatRequest } from './openai-chat/from-responses.mjs';
import { forwardResponses } from './chatgpt/passthrough.mjs';
import { toSearchRequest, fromSearchResponse } from './compat/codex/search.mjs';
import { responsesToGemini } from './gemini/from-responses.mjs';
import { GeminiResponsesStream, fromGeminiResponse } from './gemini/to-responses.mjs';
import { createGeminiTransport, isGeminiNativeRoute } from './gemini/transport.mjs';
import { geminiUsage } from './gemini/usage.mjs';
import { studioSearchCompletion } from './gemini/studio-search.mjs';
import { json, object, redact } from './utils.mjs';

function checkUpstreamHeaders(response) {
  const connectionNames = (response.headers.connection ?? '').toLowerCase().split(',').map(name => name.trim());
  if (response.statusCode < 200 || response.statusCode > 599 || (response.statusCode >= 300 && response.statusCode < 400)
      || connectionNames.some(name => ['content-type', 'content-encoding'].includes(name))
      || (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
    throw new ResponsesError('Unsupported upstream response.', null, 'upstream_protocol_error', 502);
  }
  return connectionNames;
}

export async function relayResponses(req, res, config, {
  client,
  policy,
  authTransport,
  requestId,
  onFallback,
  setFault,
  setUpstream,
  setUpstreamRequestId,
  diagnosticLog,
  mark = () => {},
  setModel = () => {},
  setSearchModel = () => {},
  setUsage = () => {},
  search = false,
}) {
  let rejectPending;
  let stream;
  let activeTransport = null;
  let stopped = false;

  const stop = () => {
    activeTransport?.stop();
    rejectPending?.(new Error('Request stopped'));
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

  const fail = async err => {
    if (stopped) return;
    stopped = true;
    const known = err instanceof ResponsesError;
    const status = known ? err.status : 502;
    const code = known ? err.code : stream ? 'upstream_stream_error' : 'upstream_network_error';
    const message = known ? err.message : stream ? 'Upstream response was interrupted.' : 'Unable to reach upstream.';
    setFault(code, known ? err.param : null);
    stop();
    if (res.headersSent) {
      if (stream && !res.destroyed) {
        stream.fail(code, message);
        try { await writeEvents(res, stream); res.end(); } catch { res.destroy(); }
      } else {
        res.destroy();
      }
    } else {
      req.resume();
      json(res, status, errorBody(status, code, message, known ? err.param : null));
    }
  };

  try {
    const encoding = req.headers['content-encoding'];
    if (encoding && encoding !== 'identity') {
      throw new ResponsesError('The Responses endpoint requires an uncompressed JSON request.', null, 'unsupported_encoding', 415);
    }
    const type = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (type && type !== 'application/json') {
      throw new ResponsesError('Content-Type must be application/json.', null, 'unsupported_media_type', 415);
    }

    const originalBody = parseJSON(await readBody(req));
    const body = search ? toSearchRequest(originalBody) : originalBody;
    if (stopped) return;
    if (!object(body)) throw new ResponsesError('Expected a JSON object.', null);
    if (typeof body.model !== 'string' || !body.model.length) throw new ResponsesError('model is required.', 'model');

    let routeMatch = policy.resolve(client.clientId, body.model);
    if (!routeMatch) {
      throw new ResponsesError('This Bridge key cannot access the requested model.', 'model', 'model_not_allowed', 403);
    }
    setModel(routeMatch.canonicalModel);

    if (search) {
      if (client.searchModel) {
        body.model = client.searchModel;
        const overrideMatch = policy.resolve(client.clientId, body.model);
        if (!overrideMatch) {
          setSearchModel(body.model);
          throw new ResponsesError('This Bridge key cannot access the requested model.', 'model', 'model_not_allowed', 403);
        }
        setSearchModel(overrideMatch.canonicalModel);
        routeMatch = overrideMatch;
      }
      if (routeMatch.upstream.protocol !== 'ai-platform' && routeMatch.upstream.protocol !== 'ai-studio') {
        throw new ResponsesError('Search is only supported for Google upstreams.', 'model', 'unsupported_protocol', 400);
      }
    } else if (Object.hasOwn(embeddingModels, routeMatch.canonicalModel)) {
      throw new ResponsesError('Use /v1/embeddings for embedding models.', 'model', 'model_not_allowed', 403);
    }

    // Branch A: OpenAI SIWC Responses native passthrough via auth's app.sock.
    if (routeMatch.upstream.protocol === 'siwc-responses') {
      if (body.stream !== undefined && typeof body.stream !== 'boolean') {
        throw new ResponsesError('stream must be a boolean.', 'stream');
      }
      const clientStream = body.stream === true;
      const outboundBody = { ...body, model: routeMatch.upstreamModel };
      const payloadBytes = Buffer.from(JSON.stringify(outboundBody));

      setUpstream?.(routeMatch.upstreamSlot);
      const response = await new Promise((resolve, reject) => {
        rejectPending = reject;
        activeTransport = authTransport.openEgress(routeMatch.upstreamSlot, '/v1/responses', {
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
            else void fail(err);
          },
          onResponse: value => {
            value.once('error', () => {
              if (!stopped) void fail(new ResponsesError('Upstream response was interrupted.', null, 'upstream_stream_error', 502));
            });
            resolve(value);
          },
        });
      });
      rejectPending = undefined;
      if (stopped) { response.destroy(); return; }

      await forwardResponses(response, res, {
        connectionNames: checkUpstreamHeaders(response), clientStream, bridgeApiKeys: config.bridgeApiKeys ?? [],
        setUpstreamRequestId, diagnosticLog, mark, setFault, setUsage, isStopped: () => stopped,
        stop: () => { stopped = true; stop(); },
      });
      if (!stopped) { stopped = true; stop(); }
      return;
    }

    // Branch B: Gemini native generateContent / streamGenerateContent translation.
    if (isGeminiNativeRoute(routeMatch)) {
      const effective = validateResponses(body);
      const clientStream = !search && effective.stream === true;
      const buildBody = protocol => responsesToGemini(effective, {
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

      const transport = createGeminiTransport(authTransport, {
        routeMatch,
        requestId,
        mark,
        onFallback: (status, action, fallbackSlot) => {
          setUpstream?.(fallbackSlot);
          onFallback?.(status, action, fallbackSlot);
        },
        onError: err => {
          if (rejectPending) rejectPending(err);
          else void fail(err);
        },
      });
      activeTransport = transport;
      setUpstream?.(routeMatch.upstreamSlot);

      const { response, protocol: actualProtocol, built: activeBuilt } = await new Promise((resolve, reject) => {
        rejectPending = reject;
        transport.send({ stream: clientStream, initialBuilt, buildBody }, result => {
          result.response.once('error', () => {
            if (!stopped) void fail(new ResponsesError('Upstream response was interrupted.', null, 'upstream_stream_error', 502));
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
          parsed = JSON.parse(redact(errBytes.toString('utf8'), ...(config.bridgeApiKeys ?? [])));
          setUsage(geminiUsage(parsed?.usageMetadata) ?? parsed?.usage);
        } catch { /* Do not forward HTML or arbitrary upstream bodies. */ }
        const error = normalizeUpstreamError(parsed, response.statusCode);
        if (stopped) return;
        if (response.headers['retry-after'] && !connectionNames.includes('retry-after')) {
          res.setHeader('retry-after', response.headers['retry-after']);
        }
        stopped = true;
        json(res, response.statusCode, { error });
        return;
      }

      const adapterOptions = {
        canonicalModel: routeMatch.canonicalModel,
        protocol: actualProtocol,
        clientKey: client.key,
        tools: activeBuilt.tools,
        includeSources: activeBuilt.includeSources,
      };

      if (clientStream) {
        if (!response.headers['content-type']?.toLowerCase().includes('text/event-stream')) {
          throw new ResponsesError('Expected an upstream SSE response.', null, 'upstream_protocol_error', 502);
        }
        stream = new GeminiResponsesStream(effective, adapterOptions);
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
        res.flushHeaders();
        await writeEvents(res, stream);
        let textSeen = false;
        for await (const data of chatEvents(response, () => mark('upstream_first_chunk'))) {
          if (stopped) return;
          if (data === '[DONE]') break;
          if (!data) continue;
          const parsed = parseJSON(data, true);
          if (parsed?.usageMetadata) setUsage(geminiUsage(parsed.usageMetadata));
          stream.push(parsed);
          if (stream.hasText && !textSeen) { textSeen = true; mark('first_text'); }
          await writeEvents(res, stream);
        }
        if (stopped) return;
        stream.finish();
        setUsage(stream.response.usage);
        await writeEvents(res, stream);
        res.end();
      } else {
        const payload = parseJSON(await readBody(response, { upstream: true, onFirstChunk: () => mark('upstream_first_chunk') }), true);
        const result = fromGeminiResponse(payload, effective, adapterOptions);
        setUsage(result.usage);
        if (stopped) return;
        if (result.output.some(item => item.content?.some(part => part.type === 'output_text' && part.text))) mark('first_text');
        json(res, 200, search ? fromSearchResponse(result) : result);
      }

      stopped = true;
      stop();
      return;
    }

    // Branch C: OpenAI-compatible MaaS Responses translation, after the same strict validation (§11).
    const { chat, toolNames } = toChatRequest(validateResponses(body));
    if (diagnosticLog) {
      const fields = reasoningFields(chat);
      diagnosticLog('reasoning_diagnostic', { inspection: 'ok', fields, request_shape: requestShape(chat), present: Object.keys(fields).length > 0 });
    }

    const transport = createGoogleChatTransport(authTransport, {
      routeMatch,
      requestId,
      mark,
      onFallback: (status, action, fallbackSlot) => {
        setUpstream?.(fallbackSlot);
        onFallback?.(status, action, fallbackSlot);
      },
      onError: err => {
        if (rejectPending) rejectPending(err);
        else void fail(err);
      },
    });
    activeTransport = transport;
    setUpstream?.(routeMatch.upstreamSlot);

    const bytes = Buffer.from(JSON.stringify(chat));
    const headers = {
      'content-type': 'application/json',
      'content-length': String(bytes.length),
      'accept-encoding': 'identity',
      accept: chat.stream ? 'text/event-stream' : 'application/json',
      ...(requestId ? { 'x-request-id': requestId } : {}),
    };

    const { response, retry } = await new Promise((resolve, reject) => {
      rejectPending = reject;
      transport.send({ headers, rawBytes: bytes, chat, search, write: target => target.end(bytes) }, (value, didFallback) => {
        value.once('error', () => {
          if (!stopped) void fail(new ResponsesError('Upstream response was interrupted.', null, 'upstream_stream_error', 502));
        });
        resolve({ response: value, retry: didFallback });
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
        parsed = JSON.parse(redact(errBytes.toString('utf8'), ...(config.bridgeApiKeys ?? [])));
        setUsage(parsed?.usage);
      } catch { /* Do not forward HTML or arbitrary upstream bodies. */ }
      // Return only standard error fields, as on the Gemini path.
      const error = normalizeUpstreamError(parsed, response.statusCode);
      if (stopped) return;
      if (response.headers['retry-after'] && !connectionNames.includes('retry-after')) {
        res.setHeader('retry-after', response.headers['retry-after']);
      }
      stopped = true;
      json(res, response.statusCode, { error });
      return;
    }

    if (chat.stream) {
      if (!response.headers['content-type']?.toLowerCase().includes('text/event-stream')) {
        throw new ResponsesError('Expected an upstream SSE response.', null, 'upstream_protocol_error', 502);
      }
      stream = new ResponsesStream(body, toolNames);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
      res.flushHeaders();
      await writeEvents(res, stream);
      let textSeen = false;
      for await (const data of chatEvents(response, () => mark('upstream_first_chunk'))) {
        if (stopped) return;
        if (data === '[DONE]') break;
        if (!data) continue;
        const parsed = parseJSON(data, true);
        setUsage(parsed?.usage);
        stream.push(parsed);
        if (stream.message && !textSeen) { textSeen = true; mark('first_text'); }
        await writeEvents(res, stream);
      }
      if (stopped) return;
      stream.finish();
      await writeEvents(res, stream);
      res.end();
    } else {
      const payload = parseJSON(await readBody(response, { upstream: true, onFirstChunk: () => mark('upstream_first_chunk') }), true);
      const useStudioSearch = search && (routeMatch.upstream.protocol === 'ai-studio' || retry);
      const parsed = useStudioSearch ? studioSearchCompletion(payload) : payload;
      setUsage(parsed?.usage);
      const result = fromChatResponse(parsed, body, toolNames);
      if (stopped) return;
      if (result.output.some(item => item.content?.some(part => part.type === 'output_text' && part.text))) mark('first_text');
      json(res, 200, search ? fromSearchResponse(result) : result);
    }

    stopped = true;
    stop();
  } catch (err) {
    await fail(err);
  }
}
