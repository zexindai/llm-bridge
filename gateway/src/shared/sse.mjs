import { StringDecoder } from 'node:string_decoder';
import { ResponsesError } from '../standard/errors.mjs';
import { BODY_LIMIT } from './body.mjs';

const EVENT_LIMIT = 8 * 1024 * 1024;

// The passthrough path also needs comments and the original event name.
export async function* chatEvents(source, onFirstChunk) {
  for await (const frame of sseRawFrames(source, onFirstChunk)) {
    if (frame.data !== null) yield frame.data;
  }
}

// Parse SSE frames while preserving raw SSE event text for zero-translation passthrough.
export async function* sseRawFrames(source, onFirstChunk) {
  const decoder = new StringDecoder('utf8');
  let fragments = [];
  let lineBytes = 0;
  let rawLines = [];
  let dataLines = [];
  let eventName = 'message';
  let eventSize = 0;
  let total = 0;
  let skipLF = false;
  let firstChunk = true;

  const append = value => {
    if (!value) return;
    lineBytes += Buffer.byteLength(value);
    if (lineBytes + eventSize > EVENT_LIMIT) throw new ResponsesError('Upstream SSE event is too large.', null, 'upstream_protocol_error', 502);
    fragments.push(value);
  };
  const pushLine = (value, bytes = 0) => {
    if (!value) {
      if (!rawLines.length) return undefined;
      const frame = {
        rawText: `${rawLines.join('\n')}\n\n`,
        eventName,
        data: dataLines.length ? dataLines.join('\n') : null,
      };
      rawLines = [];
      dataLines = [];
      eventName = 'message';
      eventSize = 0;
      return frame;
    }
    eventSize += bytes;
    if (eventSize > EVENT_LIMIT) throw new ResponsesError('Upstream SSE event is too large.', null, 'upstream_protocol_error', 502);
    rawLines.push(value);
    if (value.startsWith(':')) return undefined;
    if (value === 'event' || value.startsWith('event:')) {
      eventName = value === 'event' ? '' : value.slice(6).replace(/^ /, '');
    } else if (value === 'data' || value.startsWith('data:')) {
      dataLines.push(value === 'data' ? '' : value.slice(5).replace(/^ /, ''));
    }
    return undefined;
  };
  const extract = function* (text) {
    let start = 0;
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      if (skipLF) {
        skipLF = false;
        if (char === '\n') { start = index + 1; continue; }
      }
      if (char !== '\r' && char !== '\n') continue;
      append(text.slice(start, index));
      const frame = pushLine(fragments.join(''), lineBytes);
      fragments = [];
      lineBytes = 0;
      skipLF = char === '\r';
      start = index + 1;
      if (frame !== undefined) yield frame;
    }
    append(text.slice(start));
  };

  for await (const chunk of source) {
    if (firstChunk) { firstChunk = false; onFirstChunk?.(); }
    total += chunk.length;
    if (total > BODY_LIMIT) throw new ResponsesError('Upstream stream is too large.', null, 'upstream_protocol_error', 502);
    yield* extract(decoder.write(chunk));
  }
  yield* extract(decoder.end());
  if (fragments.length) pushLine(fragments.join(''), lineBytes);
  const frame = pushLine('');
  if (frame !== undefined) yield frame;
}

function waitDrain(res) {
  return new Promise((resolve, reject) => {
    const cleanup = () => { res.off('drain', drain); res.off('close', close); };
    const drain = () => { cleanup(); resolve(); };
    const close = () => { cleanup(); reject(new Error('Client disconnected')); };
    res.once('drain', drain); res.once('close', close);
  });
}

export async function writeChunk(res, text) {
  if (res.destroyed || res.writableEnded) throw new Error('Client disconnected');
  if (!res.write(text)) await waitDrain(res);
}

export async function writeEvents(res, stream, transform) {
  const events = stream.drain();
  for (const event of transform ? transform(events) : events) {
    await writeChunk(res, `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }
}

export function startSSE(response, res) {
  if (!response.headers['content-type']?.toLowerCase().includes('text/event-stream')) {
    throw new ResponsesError('Expected an upstream SSE response.', null, 'upstream_protocol_error', 502);
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders();
}
