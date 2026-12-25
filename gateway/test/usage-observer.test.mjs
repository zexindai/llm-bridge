import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gzipSync, deflateSync, brotliCompressSync } from 'node:zlib';
import { usageObserver } from '../src/usage-observer.mjs';

// Feed chunks through the observer; return the relayed bytes and what it reported.
async function observe(headers, chunks) {
  const seen = { usage: [], model: [], faults: 0 };
  const out = [];
  await pipeline(
    Readable.from(chunks),
    usageObserver(headers, { onUsage: u => seen.usage.push(u), onModel: m => seen.model.push(m), onFault: () => { seen.faults++; } }),
    new Writable({ write(chunk, _enc, cb) { out.push(chunk); cb(); } }),
  );
  return { bytes: Buffer.concat(out), ...seen };
}

const split = (buf, ...at) => at.concat(buf.length).map((end, i) => buf.subarray(i ? at[i - 1] : 0, end));
const usage = { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 };
const sse = Buffer.from(
  'data: {"model":"glm-5.2","choices":[{"delta":{"content":"你好"}}]}\n\n'
  + `data: {"model":"glm-5.2","choices":[],"usage":${JSON.stringify(usage)}}\r\n\r\n`
  + 'data: [DONE]\n\n');
const json = Buffer.from(JSON.stringify({ model: 'deepseek-v4.1', choices: [], usage }));

test('usageObserver relays bytes unchanged and reads usage from plain and compressed responses', async () => {
  const sseHeaders = { 'content-type': 'text/event-stream; charset=utf-8' };
  const plain = await observe(sseHeaders, split(sse, 40, 47, 120)); // splits inside a multi-byte character
  assert.deepEqual(plain.bytes, sse);
  assert.deepEqual(plain.usage, [usage]);
  assert.deepEqual(plain.model, ['glm-5.2', 'glm-5.2']);

  for (const [encoding, compress] of [['gzip', gzipSync], ['deflate', deflateSync], ['br', brotliCompressSync]]) {
    const body = compress(sse);
    const r = await observe({ ...sseHeaders, 'content-encoding': encoding }, split(body, 5, 20));
    assert.deepEqual(r.bytes, body, `${encoding} bytes relayed unchanged`);
    assert.deepEqual(r.usage, [usage], `${encoding} SSE usage`);

    const jsonBody = compress(json);
    const j = await observe({ 'content-type': 'application/json', 'content-encoding': encoding.toUpperCase() }, [jsonBody]);
    assert.deepEqual(j.bytes, jsonBody);
    assert.deepEqual(j.usage, [usage], `${encoding} JSON usage`);
    assert.deepEqual(j.model, ['deepseek-v4.1']);
  }
});

test('usageObserver stays out of the way for unknown, corrupt or oversized bodies and reports errors', async () => {
  const unknown = await observe({ 'content-type': 'application/json', 'content-encoding': 'zstd' }, [json]);
  assert.deepEqual(unknown.bytes, json);
  assert.deepEqual(unknown.usage, []);

  const corrupt = Buffer.concat([gzipSync(json).subarray(0, 12), Buffer.from('not gzip at all')]);
  const broken = await observe({ 'content-type': 'application/json', 'content-encoding': 'gzip' }, [corrupt]);
  assert.deepEqual(broken.bytes, corrupt);
  assert.deepEqual(broken.usage, []);

  const huge = Buffer.from(`data: {"pad":"${'x'.repeat(4 * 1024 * 1024 + 10)}","usage":${JSON.stringify(usage)}}\n\n`);
  const big = await observe({ 'content-type': 'text/event-stream' }, split(huge, 1024 * 1024, 3 * 1024 * 1024));
  assert.equal(big.bytes.length, huge.length);
  assert.deepEqual(big.usage, [], 'an event over the 4 MiB inspection limit is not parsed');

  const failed = await observe({ 'content-type': 'text/event-stream' }, [Buffer.from('data: {"error":{"message":"overloaded"}}\n\n')]);
  assert.equal(failed.faults, 1);
  const notJson = await observe({ 'content-type': 'text/event-stream' }, [Buffer.from('data: {oops\n\ndata\n\n')]);
  assert.deepEqual([notJson.usage, notJson.faults], [[], 0]);
});
