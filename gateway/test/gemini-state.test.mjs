import test from 'node:test';
import assert from 'node:assert/strict';
import { validateResponses } from '../src/standard/responses-schema.mjs';
import { providerCallId, sealProviderState } from '../src/shared/provider-state.mjs';
import { MAX_TURN_STATE_BYTES, SKIP_THOUGHT_SIGNATURE, createStateSealer, openTurnState } from '../src/gemini/state.mjs';
import { responsesToGemini } from '../src/gemini/from-responses.mjs';
import { GeminiResponsesStream, fromGeminiResponse } from '../src/gemini/to-responses.mjs';

const MODEL = 'google/gemini-4-hydrogen';
const OTHER_MODEL = 'google/gemini-4-neon';
const KEY = 'client-key-alpha-1234567890abcdef';
const OTHER_KEY = 'client-key-beta-1234567890abcdef';
const PROTOCOL = 'ai-platform';
const OTHER_PROTOCOL = 'ai-studio';

const ctx = (overrides = {}) => ({ key: KEY, model: MODEL, protocol: PROTOCOL, ...overrides });

function streamChunks(chunks, body, opts = {}) {
  const stream = new GeminiResponsesStream(body, {
    canonicalModel: MODEL, protocol: PROTOCOL, clientKey: KEY, ...opts,
  });
  for (const chunk of chunks) stream.push(chunk);
  stream.finish();
  return { response: stream.response, events: stream.drain() };
}

function replay(output, extras = [], reqOverrides = {}, opts = {}) {
  const body = validateResponses({
    model: MODEL,
    input: [{ role: 'user', content: 'q' }, ...output, ...extras],
    ...reqOverrides,
  });
  return responsesToGemini(body, {
    canonicalModel: opts.model ?? MODEL,
    protocol: opts.protocol ?? PROTOCOL,
    clientKey: opts.key ?? KEY,
  }).request;
}

test('llmb2 state sealer roundtrips, binds key/model/protocol AAD, and rejects foreign/tampered tokens', () => {
  const seal = createStateSealer(ctx());
  const payload = { v: 2, pos: 'before', kind: 'function_call', id: 'c1', uid: 'c1', name: 'lookup', sig: 'SIG-1' };
  const token = seal(payload);
  assert.ok(token.startsWith('llmb2_'));
  assert.deepEqual(openTurnState(token, ctx()), payload);
  assert.equal(openTurnState(token, ctx({ key: OTHER_KEY })), null);
  assert.equal(openTurnState(token, ctx({ model: OTHER_MODEL })), null);
  assert.equal(openTurnState(token, ctx({ protocol: OTHER_PROTOCOL })), null);
  // Tamper a middle character: the last base64url character may hold only padding bits.
  const mid = Math.floor(token.length / 2);
  assert.equal(openTurnState(token.slice(0, mid) + (token[mid] === 'A' ? 'B' : 'A') + token.slice(mid + 1), ctx()), null);
  const gcp1 = sealProviderState({ google: { thought_signature: 'SIG-1' } }, { key: KEY, model: MODEL, callId: 'c1', name: 'lookup' });
  assert.equal(openTurnState(gcp1, ctx()), null);
  assert.equal(openTurnState('not-a-token', ctx()), null);
});

test('turn state budget strips web_search toolResponse body on overflow and omits state when still too large', () => {
  const seal = createStateSealer(ctx());
  const big = 'x'.repeat(MAX_TURN_STATE_BYTES + 1024);
  const wsPayload = {
    v: 2,
    pos: 'after',
    kind: 'web_search_call',
    itemId: 'ws_1',
    parts: [
      { toolCall: { id: 'tc1', toolType: 'GOOGLE_SEARCH_WEB', args: { queries: ['q'] } } },
      { toolResponse: { id: 'tc1', toolType: 'GOOGLE_SEARCH_WEB', response: { raw: big } }, thoughtSignature: 'SIG-WS' },
    ],
  };
  const strippedToken = seal(wsPayload);
  assert.ok(strippedToken);
  const opened = openTurnState(strippedToken, ctx());
  assert.equal(opened.parts[1].thoughtSignature, 'SIG-WS');
  assert.equal(opened.parts[1].toolResponse.id, 'tc1');
  assert.equal(opened.parts[1].toolResponse.response, undefined);

  // Oversized code_interpreter payload is omitted cleanly.
  const seal2 = createStateSealer(ctx());
  const omitted = seal2({
    v: 2, pos: 'after', kind: 'code_interpreter_call', itemId: 'ci_1',
    parts: [{ codeExecutionResult: { outcome: 'OUTCOME_OK', output: big } }],
  });
  assert.equal(omitted, undefined);

  // Cumulative budget across items in one turn.
  const sealSmall = createStateSealer({ ...ctx(), limit: 180 });
  assert.ok(sealSmall({ v: 2, pos: 'before', kind: 'function_call', id: 'c1', name: 'f', sig: 's'.repeat(40) }));
  assert.equal(sealSmall({ v: 2, pos: 'before', kind: 'function_call', id: 'c2', name: 'f', sig: 's'.repeat(40) }), undefined);
});

test('B2 matrix: summary+call merge, state-only before call, parallel calls, text+call, trailing empty sig, multi-segment, unsigned text', () => {
  const baseBody = { model: MODEL, input: 'go', tools: [{ type: 'function', name: 'lookup' }] };

  // 1. Summary merged with signed function call
  const summaryCallChunks = [
    { candidates: [{ index: 0, content: { parts: [{ thought: true, text: 'plan' }] } }] },
    { candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [{ functionCall: { id: 'c1', name: 'lookup', args: { k: 'A' } }, thoughtSignature: 'SIG-CALL' }] } }] },
  ];
  const r1 = streamChunks(summaryCallChunks, baseBody);
  assert.deepEqual(r1.response.output.map(i => i.type), ['reasoning', 'function_call']);
  assert.equal(r1.response.output[0].summary[0].text, 'plan');
  assert.ok(r1.response.output[0].encrypted_content.startsWith('llmb2_'));
  const g1 = replay(r1.response.output, [{ type: 'function_call_output', call_id: 'c1', output: '17' }]);
  assert.deepEqual(g1.contents[1].parts, [{ functionCall: { id: 'c1', name: 'lookup', args: { k: 'A' } }, thoughtSignature: 'SIG-CALL' }]);

  // 2. State-only reasoning before signed call + unsigned parallel call 2 (no dummy sig on call 2)
  const parallelChunks = [
    { candidates: [{ index: 0, content: { parts: [{ functionCall: { id: 'c1', name: 'lookup', args: { k: 'A' } }, thoughtSignature: 'SIG-A' }] } }] },
    { candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [{ functionCall: { id: 'c2', name: 'lookup', args: { k: 'B' } } }] } }] },
  ];
  const r2 = streamChunks(parallelChunks, baseBody);
  assert.deepEqual(r2.response.output.map(i => i.type), ['reasoning', 'function_call', 'function_call']);
  assert.deepEqual(r2.response.output[0].summary, []);
  const summaryAddedEvents = r2.events.filter(e => e.type === 'response.reasoning_summary_part.added');
  assert.equal(summaryAddedEvents.length, 0);
  const g2 = replay(r2.response.output, [
    { type: 'function_call_output', call_id: 'c1', output: '17' },
    { type: 'function_call_output', call_id: 'c2', output: '29' },
  ]);
  assert.equal(g2.contents[1].parts[0].thoughtSignature, 'SIG-A');
  assert.equal(g2.contents[1].parts[1].thoughtSignature, undefined);

  // 3. Text followed by signed call
  const textCallChunks = [
    { candidates: [{ index: 0, content: { parts: [{ text: 'Checking.', thoughtSignature: 'SIG-T' }] } }] },
    { candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [{ functionCall: { id: 'c3', name: 'lookup', args: { k: 'C' } }, thoughtSignature: 'SIG-C' }] } }] },
  ];
  const r3 = streamChunks(textCallChunks, baseBody);
  assert.deepEqual(r3.response.output.map(i => i.type), ['message', 'reasoning', 'reasoning', 'function_call']);
  const g3 = replay(r3.response.output, [{ type: 'function_call_output', call_id: 'c3', output: '43' }]);
  assert.deepEqual(g3.contents[1].parts, [
    { text: 'Checking.', thoughtSignature: 'SIG-T' },
    { functionCall: { id: 'c3', name: 'lookup', args: { k: 'C' } }, thoughtSignature: 'SIG-C' },
  ]);

  // 4. Signed text with trailing empty text part signature (streaming vs non-streaming parity)
  const trailingChunks = [
    { candidates: [{ index: 0, content: { parts: [{ text: 'Hel' }] } }] },
    { candidates: [{ index: 0, content: { parts: [{ text: 'lo' }] } }] },
    { candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [{ text: '', thoughtSignature: 'SIG-END' }] } }] },
  ];
  const r4Stream = streamChunks(trailingChunks, { model: MODEL, input: 'hi' });
  const r4Sync = fromGeminiResponse({
    candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [{ text: 'Hello' }, { text: '', thoughtSignature: 'SIG-END' }] } }],
  }, { model: MODEL, input: 'hi' }, { canonicalModel: MODEL, protocol: PROTOCOL, clientKey: KEY });
  assert.deepEqual(r4Stream.response.output.map(i => i.type), ['message', 'reasoning']);
  assert.deepEqual(r4Sync.output.map(i => i.type), ['message', 'reasoning']);
  assert.deepEqual(
    replay(r4Stream.response.output, [{ role: 'user', content: 'next' }]).contents[1].parts,
    replay(r4Sync.output, [{ role: 'user', content: 'next' }]).contents[1].parts,
  );
  assert.deepEqual(replay(r4Stream.response.output, [{ role: 'user', content: 'next' }]).contents[1].parts, [
    { text: 'Hello' },
    { text: '', thoughtSignature: 'SIG-END' },
  ]);

  // 5. Multi-segment signed text
  const multiSeg = fromGeminiResponse({
    candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [
      { text: 'Part1', thoughtSignature: 'S1' },
      { text: 'Part2' },
      { text: 'Part3', thoughtSignature: 'S3' },
    ] } }],
  }, { model: MODEL, input: 'hi' }, { canonicalModel: MODEL, protocol: PROTOCOL, clientKey: KEY });
  assert.deepEqual(replay(multiSeg.output, [{ role: 'user', content: 'next' }]).contents[1].parts, [
    { text: 'Part1', thoughtSignature: 'S1' },
    { text: 'Part2' },
    { text: 'Part3', thoughtSignature: 'S3' },
  ]);

  // 6. Unsigned text generates no reasoning item
  const unsigned = fromGeminiResponse({
    candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [{ text: 'Plain' }] } }],
  }, { model: MODEL, input: 'hi' }, { canonicalModel: MODEL, protocol: PROTOCOL, clientKey: KEY });
  assert.deepEqual(unsigned.output.map(i => i.type), ['message']);
});

test('B2 replay enforces turn isolation, stateless fallbacks, and legacy gcp_call_ unwrapping', () => {
  const seal = createStateSealer(ctx());
  const textState = {
    type: 'reasoning', summary: [],
    encrypted_content: seal({ v: 2, pos: 'after', kind: 'message', segments: [{ len: 2, sig: 'SIG-OLD' }] }),
  };
  // State must not cross a user boundary to borrow onto another turn's message.
  const crossTurn = validateResponses({
    model: MODEL,
    input: [
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: 'u2' },
      textState,
      { role: 'assistant', content: 'yo' },
    ],
  });
  const reqCross = responsesToGemini(crossTurn, ctx()).request;
  assert.equal(reqCross.contents[1].parts[0].thoughtSignature, undefined);
  assert.equal(reqCross.contents[3].parts[0].thoughtSignature, undefined);

  // Modified text invalidates the sealed message signature.
  const modified = replay([
    { role: 'assistant', content: 'changed' },
    textState,
  ], [{ role: 'user', content: 'next' }]);
  assert.equal(modified.contents[1].parts[0].thoughtSignature, undefined);

  // Wrong key / model / protocol or mismatched call_id/name falls back to SKIP_THOUGHT_SIGNATURE.
  const callState = {
    type: 'reasoning', summary: [],
    encrypted_content: seal({ v: 2, pos: 'before', kind: 'function_call', id: 'c1', uid: 'c1', name: 'lookup', sig: 'SIG-1' }),
  };
  const callItem = { type: 'function_call', call_id: 'c1', name: 'lookup', arguments: '{"k":"A"}' };
  const answer = [{ type: 'function_call_output', call_id: 'c1', output: 'ok' }];

  for (const override of [{ key: OTHER_KEY }, { model: OTHER_MODEL }, { protocol: OTHER_PROTOCOL }]) {
    const g = replay([callState, callItem], answer, {}, override);
    assert.equal(g.contents[1].parts[0].thoughtSignature, SKIP_THOUGHT_SIGNATURE);
  }
  const renamed = replay([callState, { ...callItem, name: 'other' }], answer);
  assert.equal(renamed.contents[1].parts[0].thoughtSignature, SKIP_THOUGHT_SIGNATURE);

  // Legacy Codex gcp_call_ id unwraps to original id and fills placeholder signature.
  const oldState = sealProviderState({ google: { thought_signature: 'OLD-SIG' } }, { key: KEY, model: MODEL, callId: 'orig_1', name: 'lookup' });
  const legacyId = providerCallId('orig_1', oldState);
  const gLegacy = replay(
    [{ type: 'function_call', call_id: legacyId, name: 'lookup', arguments: '{}' }],
    [{ type: 'function_call_output', call_id: legacyId, output: 'done' }],
  );
  assert.equal(gLegacy.contents[1].parts[0].functionCall.id, 'orig_1');
  assert.equal(gLegacy.contents[1].parts[0].thoughtSignature, SKIP_THOUGHT_SIGNATURE);
  assert.equal(gLegacy.contents[2].parts[0].functionResponse.id, 'orig_1');

  // web_search_call and code_interpreter_call restore raw parts when sealed, skip otherwise.
  const serverOut = fromGeminiResponse({
    candidates: [{
      index: 0, finishReason: 'STOP',
      content: { parts: [
        { toolCall: { id: 'tc1', toolType: 'GOOGLE_SEARCH_WEB', args: { queries: ['rust'] } } },
        { toolResponse: { id: 'tc1', toolType: 'GOOGLE_SEARCH_WEB', response: { items: [1] } }, thoughtSignature: 'SIG-S' },
        { executableCode: { language: 'PYTHON', code: 'print(2)' } },
        { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '2\n' } },
        { text: 'done' },
      ] },
    }],
  }, { model: MODEL, input: 'go' }, { canonicalModel: MODEL, protocol: PROTOCOL, clientKey: KEY });

  const restoredServer = replay(serverOut.output, [{ role: 'user', content: 'follow' }]);
  assert.deepEqual(restoredServer.contents[1].parts.map(p => Object.keys(p)[0]),
    ['toolCall', 'toolResponse', 'executableCode', 'codeExecutionResult', 'text']);
  assert.equal(restoredServer.contents[1].parts[1].thoughtSignature, 'SIG-S');

  const statelessServer = replay(serverOut.output.filter(i => i.type !== 'reasoning'), [{ role: 'user', content: 'follow' }]);
  assert.deepEqual(statelessServer.contents[1].parts, [{ text: 'done' }]);
});
