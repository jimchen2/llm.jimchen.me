import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STREAM_RECONNECT_BASE_MS,
  STREAM_RECONNECT_MAX_MS,
  STREAM_RECONNECT_MAX_ATTEMPTS,
  STREAM_RECONNECT_WINDOW_MS,
  streamReconnectDelayMs,
  isRetryableStreamStatus,
  shouldRetryStreamFailure,
  parseSseFrame,
  mergeStreamChunk,
} from '../lib/streamReconnect.js';

test('streamReconnectDelayMs backs off exponentially, caps and jitters', () => {
  assert.equal(streamReconnectDelayMs(1, () => 0.5), STREAM_RECONNECT_BASE_MS);
  assert.equal(streamReconnectDelayMs(2, () => 0.5), 2 * STREAM_RECONNECT_BASE_MS);
  assert.equal(streamReconnectDelayMs(3, () => 0.5), 4 * STREAM_RECONNECT_BASE_MS);
  assert.equal(streamReconnectDelayMs(20, () => 0.5), STREAM_RECONNECT_MAX_MS);
  assert.equal(streamReconnectDelayMs(1, () => 0), STREAM_RECONNECT_BASE_MS * 0.8);
  assert.equal(streamReconnectDelayMs(1, () => 1), STREAM_RECONNECT_BASE_MS * 1.2);
});

test('isRetryableStreamStatus retries network errors and transient HTTP failures only', () => {
  for (const status of [null, undefined, 408, 425, 429, 500, 502, 503, 504]) {
    assert.equal(isRetryableStreamStatus(status), true, `status ${status}`);
  }
  for (const status of [400, 401, 403, 404, 409, 413, 200]) {
    assert.equal(isRetryableStreamStatus(status), false, `status ${status}`);
  }
});

test('shouldRetryStreamFailure respects attempts, window, status and terminal diagnostics', () => {
  assert.equal(shouldRetryStreamFailure({ attempt: 1, elapsedMs: 1000 }), true);
  assert.equal(shouldRetryStreamFailure({ attempt: STREAM_RECONNECT_MAX_ATTEMPTS }), false);
  assert.equal(shouldRetryStreamFailure({ elapsedMs: STREAM_RECONNECT_WINDOW_MS }), false);
  assert.equal(shouldRetryStreamFailure({ status: 401 }), false);
  assert.equal(shouldRetryStreamFailure({ status: 503 }), true);
  assert.equal(shouldRetryStreamFailure({ diagnostic: { stage: 'llm' } }), false);
});

test('parseSseFrame ignores heartbeats and separates event names from data', () => {
  assert.equal(parseSseFrame(': ready'), null);
  assert.equal(parseSseFrame(': ping\n'), null);
  assert.deepEqual(parseSseFrame('data: "hello"'), { event: 'message', data: '"hello"' });
  assert.deepEqual(parseSseFrame('event: replay\ndata: "full reply"'), {
    event: 'replay',
    data: '"full reply"',
  });
  assert.deepEqual(parseSseFrame('event: error\r\ndata: {"__diagnostic":{}}\r\n'), {
    event: 'error',
    data: '{"__diagnostic":{}}',
  });
  assert.deepEqual(parseSseFrame('data: line one\ndata: line two'), {
    event: 'message',
    data: 'line one\nline two',
  });
});

test('mergeStreamChunk appends distinct chunks and deduplicates overlap', () => {
  assert.equal(mergeStreamChunk('', 'Hello'), 'Hello');
  assert.equal(mergeStreamChunk('Hello', ' world'), 'Hello world');
  assert.equal(mergeStreamChunk('Hello world', 'Hello world'), 'Hello world');
  assert.equal(mergeStreamChunk('Hello wor', 'Hello world'), 'Hello world');
  assert.equal(mergeStreamChunk('prefix Hello wor', 'Hello world!'), 'prefix Hello world!');
  // Short coincidental overlap is real text, not a duplicate frame.
  assert.equal(mergeStreamChunk('banana', 'ana'), 'bananaana');
});
