import { inspectResponse } from './shared/upstream.mjs';
import { sendUpstreamError } from './shared/upstream-error.mjs';
import { readBody, parseJSON } from './shared/body.mjs';
import { startSSE, chatEvents, writeEvents } from './shared/sse.mjs';
import { embeddingModels } from './shared/models.mjs';
import { logReasoning } from './reasoning-diagnostics.mjs';
import { ResponsesError, errorBody } from './standard/errors.mjs';
import { validateResponses } from './standard/responses-schema.mjs';
import { ResponsesStream, fromChatResponse } from './openai-chat/to-responses.mjs';
import { toChatRequest } from './openai-chat/from-responses.mjs';
import { forwardResponses, toChatGPTBody } from './chatgpt/passthrough.mjs';
import { responsesToGemini } from './gemini/from-responses.mjs';
import { GeminiResponsesStream, fromGeminiResponse } from './gemini/to-responses.mjs';
import { sendGemini, isGeminiNativeRoute } from './gemini/transport.mjs';
import { geminiUsage } from './gemini/usage.mjs';
import { json, object } from './utils.mjs';

// A requested output cap is normal completion for accounting purposes.
function recordTerminalStatus(result, setFault) {
  if (result.status === 'failed') setFault('response_failed');
  if (result.status === 'incomplete' && result.incomplete_details?.reason !== 'max_output_tokens') {
    setFault(result.incomplete_details?.reason === 'content_filter' ? 'response_content_filter' : 'response_incomplete');
  }
}

export async function relayResponses(req, res, config, context) {
  const { client, policy, signal, stop, postJSON, setFault, diagnosticLog, mark, setModel, setUsage, hooks } = context;
  const transformEvents = hooks?.events;
  const keys = config.bridgeApiKeys ?? [];
  let stream;

  async function sendTranslated(response, streamAdapter, translate, usageOf) {
    if (streamAdapter) {
      stream = streamAdapter;
      startSSE(response, res);
      await writeEvents(res, stream, transformEvents);
      for await (const data of chatEvents(response, () => mark('upstream_first_chunk'))) {
        if (signal.aborted) return;
        if (data === '[DONE]') break;
        if (!data) continue;
        const parsed = parseJSON(data, true);
        setUsage(usageOf(parsed));
        stream.push(parsed);
        if (stream.hasText || stream.message) mark('first_text');
        await writeEvents(res, stream, transformEvents);
      }
      if (signal.aborted) return;
      stream.finish();
      recordTerminalStatus(stream.response, setFault);
      await writeEvents(res, stream, transformEvents);
      res.end();
      return;
    }
    const payload = parseJSON(await readBody(response, { upstream: true, onFirstChunk: () => mark('upstream_first_chunk') }), true);
    setUsage(usageOf(payload));
    const result = translate(payload);
    recordTerminalStatus(result, setFault);
    if (signal.aborted) return;
    if (result.output.some(item => item.content?.some(part => part.type === 'output_text' && part.text))) mark('first_text');
    json(res, 200, hooks ? hooks.result(result) : result);
  }

  const fail = async err => {
    if (signal.aborted) return;
    const known = err instanceof ResponsesError;
    const status = known ? err.status : 502;
    const code = known ? err.code : stream ? 'upstream_stream_error' : 'upstream_network_error';
    const message = known ? err.message : stream ? 'Upstream response was interrupted.' : 'Unable to reach upstream.';
    setFault(code, known ? err.param : null);
    stop();
    if (res.headersSent) {
      if (stream && !res.destroyed) {
        stream.fail(code, message);
        try { await writeEvents(res, stream, transformEvents); res.end(); } catch { res.destroy(); }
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
    if (signal.aborted) return;
    const requested = hooks ? hooks.request(originalBody) : originalBody;
    if (!object(requested)) throw new ResponsesError('Expected a JSON object.', null);
    if (typeof requested.model !== 'string' || !requested.model.length) throw new ResponsesError('model is required.', 'model');

    const routeMatch = policy.resolve(client.clientId, requested.model);
    if (!routeMatch) throw policy.deniedModelError(client.clientId, requested.model);
    setModel(routeMatch.canonicalModel);
    if (Object.hasOwn(embeddingModels, routeMatch.canonicalModel)) {
      throw new ResponsesError('Use /v1/embeddings for embedding models.', 'model', 'model_not_allowed', 403);
    }
    const body = hooks ? hooks.route(requested, routeMatch) : requested;

    // Branch A: OpenAI SIWC Responses native passthrough via auth's app.sock.
    if (routeMatch.upstream.protocol === 'siwc-responses') {
      if (body.stream !== undefined && typeof body.stream !== 'boolean') {
        throw new ResponsesError('stream must be a boolean.', 'stream');
      }
      const clientStream = body.stream === true;
      const outboundBody = toChatGPTBody(body, routeMatch.upstreamModel);
      const response = await postJSON(routeMatch.upstreamSlot, '/v1/responses', outboundBody, clientStream);
      if (signal.aborted) return;

      await forwardResponses(response, res, {
        ...context, connectionNames: inspectResponse(response, context), clientStream, bridgeApiKeys: keys,
      });
      return;
    }

    // Branch B: Gemini native generateContent / streamGenerateContent translation.
    if (isGeminiNativeRoute(routeMatch)) {
      const effective = validateResponses(body);
      const clientStream = effective.stream === true;
      const buildBody = protocol => responsesToGemini(effective, {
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
        return await sendUpstreamError(response, res, connectionNames, keys, context, geminiUsage);
      }

      const adapterOptions = {
        canonicalModel: routeMatch.canonicalModel,
        protocol: actualProtocol,
        clientKey: client.key,
        tools: activeBuilt.tools,
        includeSources: activeBuilt.includeSources,
      };

      return await sendTranslated(response,
        clientStream ? new GeminiResponsesStream(effective, adapterOptions) : null,
        payload => fromGeminiResponse(payload, effective, adapterOptions),
        payload => geminiUsage(payload?.usageMetadata));
    }

    // Branch C: OpenAI-compatible MaaS Responses translation, after the same strict validation (§11).
    const { chat, toolNames } = toChatRequest(validateResponses(body));
    logReasoning(diagnosticLog, chat);
    const response = await postJSON(routeMatch.upstreamSlot, '/chat/completions', chat, chat.stream);
    if (signal.aborted) return;
    const connectionNames = inspectResponse(response, context);
    if (response.statusCode >= 400) {
      return await sendUpstreamError(response, res, connectionNames, keys, context);
    }

    await sendTranslated(response,
      chat.stream ? new ResponsesStream(body, toolNames) : null,
      payload => fromChatResponse(payload, body, toolNames),
      payload => payload?.usage);
  } catch (err) {
    await fail(err);
  }
}
