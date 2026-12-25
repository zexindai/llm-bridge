import { pipeline } from 'node:stream';
import { readChatBody } from './chat-body.mjs';
import { inspectResponse } from './shared/upstream.mjs';
import { sendUpstreamError } from './shared/upstream-error.mjs';
import { logReasoning } from './reasoning-diagnostics.mjs';
import { usageObserver } from './usage-observer.mjs';
import { embeddingModels } from './shared/models.mjs';
import { validateChat } from './standard/chat-schema.mjs';
import { writeChatChunks } from './standard/chat-events.mjs';
import { ResponsesError, defaultErrorMessage, error, errorBody } from './standard/errors.mjs';
import { parseJSON, readBody } from './shared/body.mjs';
import { startSSE, chatEvents, sseRawFrames, writeChunk } from './shared/sse.mjs';
import { chatToGemini } from './gemini/from-chat.mjs';
import { GeminiChatStream, fromGeminiChatResponse } from './gemini/to-chat.mjs';
import { sendGemini, isGeminiNativeRoute } from './gemini/transport.mjs';
import { geminiChatUsage } from './gemini/usage.mjs';
import { chatToChatGPTResponses } from './chatgpt/from-chat.mjs';
import { ChatGPTToChatStream, fromChatGPTResponse } from './chatgpt/to-chat.mjs';
import { sendSIWCError, headerUpstreamRequestId } from './chatgpt/passthrough.mjs';
import { json } from './utils.mjs';

export const requestHeaders = ['content-type', 'accept', 'content-length', 'content-encoding', 'accept-encoding'];
const responseHeaders = ['content-type', 'content-length', 'content-encoding', 'content-language', 'retry-after', 'cache-control', 'vary', 'x-upstream-request-id'];
const hopHeaders = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function selectHeaders(headers, names) {
  const excluded = new Set([...hopHeaders, ...(headers.connection ?? '').toLowerCase().split(',').map(s => s.trim())]);
  return Object.fromEntries(names.filter(name => headers[name] !== undefined && !excluded.has(name)).map(name => [name, headers[name]]));
}

export async function relayChat(req, res, config, context) {
  const { client, policy, requestId, mark, diagnosticLog, signal, stop, open, postJSON,
    setModel, setUpstreamRequestId, setUsage, setFault, metered } = context;
  // Set once this relay has written Chat SSE headers and owns the event framing.
  let chatSSE = false;

  const fail = (status, code, param = null, message = null) => {
    if (signal.aborted) return;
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

  try {
    const { bytes, chat } = await readChatBody(req);
    if (signal.aborted) return;

    const routeMatch = policy.resolve(client.clientId, chat?.model);
    if (!routeMatch) {
      if (typeof chat?.model !== 'string' || !chat.model.length) return fail(400, 'invalid_request', 'model');
      const denied = policy.deniedModelError(client.clientId, chat.model);
      return fail(denied.status, denied.code, denied.param, denied.message);
    }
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
      const response = await postJSON(routeMatch.upstreamSlot, '/v1/responses', outbound, clientStream);
      if (signal.aborted) return;

      const connectionNames = inspectResponse(response, context);
      const upstreamReqId = headerUpstreamRequestId(response.headers);
      if (upstreamReqId) {
        setUpstreamRequestId?.(upstreamReqId);
        res.setHeader('x-upstream-request-id', upstreamReqId);
      }
      if (response.statusCode >= 400) {
        return await sendSIWCError(response, res, connectionNames, bridgeApiKeys, context);
      }

      const streamOpts = { canonicalModel: routeMatch.canonicalModel, clientKey: client.key };
      if (clientStream) {
        const stream = new ChatGPTToChatStream(chat, streamOpts);
        startSSE(response, res);
        chatSSE = true;
        let textSeen = false;
        for await (const frame of sseRawFrames(response, () => mark('upstream_first_chunk'))) {
          if (signal.aborted) return;
          if (!frame.data || frame.data === '[DONE]') continue;
          const parsed = parseJSON(frame.data, true);
          stream.push(parsed);
          if (stream.usage) setUsage(stream.usage);
          if (stream.hasText && !textSeen) { textSeen = true; mark('first_text'); }
          await writeChatChunks(res, stream);
        }
        if (signal.aborted) return;
        stream.finish();
        if (stream.usage) setUsage(stream.usage);
        await writeChatChunks(res, stream);
        await writeChunk(res, 'data: [DONE]\n\n');
        res.end();
      } else {
        const payload = parseJSON(await readBody(response, { upstream: true, onFirstChunk: () => mark('upstream_first_chunk') }), true);
        const result = fromChatGPTResponse(payload, chat, streamOpts);
        setUsage(result.usage);
        if (signal.aborted) return;
        if (result.choices[0]?.message?.content) mark('first_text');
        json(res, 200, result);
      }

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

      logReasoning(diagnosticLog, initialBuilt.request);
      const { response, protocol: actualProtocol, built: activeBuilt } =
        await sendGemini(context, routeMatch, clientStream, initialBuilt, buildBody);
      if (signal.aborted) return;
      const connectionNames = inspectResponse(response, context);
      if (response.statusCode >= 400) {
        return await sendUpstreamError(response, res, connectionNames, bridgeApiKeys, context, geminiChatUsage);
      }

      const adapterOpts = {
        canonicalModel: routeMatch.canonicalModel,
        protocol: actualProtocol,
        clientKey: client.key,
        tools: activeBuilt.tools,
      };

      if (clientStream) {
        const stream = new GeminiChatStream(chat, adapterOpts);
        startSSE(response, res);
        chatSSE = true;
        let textSeen = false;
        for await (const data of chatEvents(response, () => mark('upstream_first_chunk'))) {
          if (signal.aborted) return;
          if (data === '[DONE]') break;
          if (!data) continue;
          const parsed = parseJSON(data, true);
          if (parsed?.usageMetadata) setUsage(geminiChatUsage(parsed.usageMetadata));
          stream.push(parsed);
          if (stream.hasText && !textSeen) { textSeen = true; mark('first_text'); }
          await writeChatChunks(res, stream);
        }
        if (signal.aborted) return;
        stream.finish();
        if (stream.usage) setUsage(stream.usage);
        await writeChatChunks(res, stream);
        await writeChunk(res, 'data: [DONE]\n\n');
        res.end();
      } else {
        const payload = parseJSON(await readBody(response, { upstream: true, onFirstChunk: () => mark('upstream_first_chunk') }), true);
        const result = fromGeminiChatResponse(payload, chat, adapterOpts);
        setUsage(result.usage);
        if (signal.aborted) return;
        if (result.choices[0]?.message?.content) mark('first_text');
        json(res, 200, result);
      }

      return;
    }

    // Branch C: OpenAI-compatible MaaS raw-byte passthrough (strictly validated above).
    const headers = selectHeaders(req.headers, requestHeaders);
    headers['content-type'] ??= 'application/json';
    headers['content-length'] = String(bytes.length);
    if (requestId) headers['x-request-id'] = requestId;

    logReasoning(diagnosticLog, chat, bytes.length, req.headers['content-encoding']);
    const response = await open(routeMatch.upstreamSlot, '/chat/completions', headers, bytes);
    if (signal.aborted) return;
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
  } catch (err) {
    if (err.code === 'ECONNRESET' && chatSSE) fail(502, 'upstream_stream_error');
    else if (err instanceof ResponsesError) fail(err.status, err.code, err.param, err.message);
    else fail(502, 'upstream_network_error');
  }
}
