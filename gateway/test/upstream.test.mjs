import test from 'node:test';
import assert from 'node:assert/strict';
import { checkUpstreamHeaders, jsonEgressHeaders } from '../src/shared/upstream.mjs';

test('jsonEgressHeaders builds identity JSON request headers', () => {
  const bytes = Buffer.from('{"a":"é"}');
  assert.deepEqual(jsonEgressHeaders(bytes, { stream: true, requestId: 'r1' }), {
    'content-type': 'application/json', 'content-length': String(bytes.length), 'accept-encoding': 'identity',
    accept: 'text/event-stream', 'x-request-id': 'r1',
  });
  assert.deepEqual(jsonEgressHeaders(bytes), {
    'content-type': 'application/json', 'content-length': String(bytes.length), 'accept-encoding': 'identity', accept: 'application/json',
  });
});

test('checkUpstreamHeaders returns Connection names and rejects unreadable responses', () => {
  assert.deepEqual(checkUpstreamHeaders({ statusCode: 200, headers: { connection: 'Keep-Alive, Retry-After' } }), ['keep-alive', 'retry-after']);
  assert.deepEqual(checkUpstreamHeaders({ statusCode: 429, headers: { 'content-encoding': 'identity' } }), ['']);
  for (const response of [
    { statusCode: 302, headers: {} },
    { statusCode: 199, headers: {} },
    { statusCode: 600, headers: {} },
    { statusCode: 200, headers: { 'content-encoding': 'gzip' } },
    { statusCode: 200, headers: { connection: 'close, Content-Type' } },
    { statusCode: 200, headers: { connection: 'content-encoding' } },
  ]) {
    assert.throws(() => checkUpstreamHeaders(response), err => err.code === 'upstream_protocol_error' && err.status === 502, JSON.stringify(response));
  }
});
