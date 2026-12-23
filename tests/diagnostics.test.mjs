import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRequestId,
  redactSecrets,
  truncate,
  parseErrorBody,
  classifyFailure,
  getErrorHint,
  buildDiagnostic,
  diagnosticError,
  summarizeDiagnostic,
  formatDiagnosticReport,
  sanitizeRequestId,
  resolveRequestId,
  serverErrorBody,
} from '../lib/diagnostics.js';

test('createRequestId is unique, prefixed and log-friendly', () => {
  const a = createRequestId('chat');
  const b = createRequestId('chat');
  assert.match(a, /^chat-[a-z0-9]+-[a-z0-9]+$/);
  assert.notEqual(a, b);
  assert.match(createRequestId('bad prefix!'), /^badprefix-/);
});

test('redactSecrets scrubs credentials but keeps the rest', () => {
  assert.equal(
    redactSecrets('x-db-token: hunter2 and API_KEY=abc123 keep this'),
    'x-db-token: [redacted] and API_KEY=[redacted] keep this'
  );
  assert.equal(redactSecrets('Authorization: Bearer xyz'), 'Authorization: [redacted]');
  assert.equal(redactSecrets('plain text'), 'plain text');
});

test('truncate caps length and redacts', () => {
  const long = 'x'.repeat(3000);
  const out = truncate(long, 100);
  assert.ok(out.length < 200);
  assert.match(out, /truncated/);
  assert.equal(truncate('x-db-token: secret', 100), 'x-db-token: [redacted]');
});

test('parseErrorBody handles JSON, plain text and empty bodies', () => {
  const json = parseErrorBody(JSON.stringify({ error: 'internal_error', detail: 'redis down', requestId: 'chat-1' }));
  assert.equal(json.error, 'internal_error');
  assert.equal(json.detail, 'redis down');
  assert.equal(json.requestId, 'chat-1');

  const text = parseErrorBody('<html>Internal Server Error</html>');
  assert.equal(text.detail, '<html>Internal Server Error</html>');
  assert.equal(text.requestId, null);

  assert.equal(parseErrorBody(''), null);
  assert.equal(parseErrorBody(null), null);
});

test('classifyFailure distinguishes network, http, stream, timeout and llm', () => {
  assert.equal(classifyFailure({ error: new TypeError('Failed to fetch') }), 'network');
  assert.equal(classifyFailure({ status: 500, stage: 'post-chat' }), 'http');
  assert.equal(classifyFailure({ status: 500, stage: 'open-stream' }), 'stream');
  assert.equal(classifyFailure({ error: Object.assign(new Error('x'), { name: 'AbortError' }) }), 'timeout');
  const llmErr = Object.assign(new Error('API Error: 400'), { code: 'llm_http_error' });
  assert.equal(classifyFailure({ error: llmErr }), 'llm');
});

test('getErrorHint names the usual cause per status', () => {
  assert.match(getErrorHint({ status: 500, stage: 'post-chat', kind: 'http' }), /requestId/);
  assert.match(getErrorHint({ status: 429, kind: 'http' }), /quota/i);
  assert.match(getErrorHint({ kind: 'network' }), /never got an HTTP response/);
  assert.match(getErrorHint({ kind: 'stream' }), /saved server-side/);
});

test('buildDiagnostic captures stage, status, ids and a copyable report', () => {
  const d = buildDiagnostic({
    stage: 'open-stream',
    endpoint: '/api/chatstream',
    method: 'GET',
    status: 500,
    statusText: 'Internal Server Error',
    durationMs: 1234,
    requestId: 'chat-abc',
    conversationId: 'conv1',
    botMsgId: 'bot1',
    userMsgId: 'user1',
    model: 'gemini-3.8-flash',
    mode: 'default',
    error: new Error('Stream returned status 500'),
    serverDetail: parseErrorBody(JSON.stringify({ error: 'internal_error', detail: 'redis down', requestId: 'chat-abc' })),
  });
  assert.equal(d.stage, 'open-stream');
  assert.equal(d.status, 500);
  assert.equal(d.kind, 'stream');
  assert.equal(d.requestId, 'chat-abc');
  assert.equal(d.serverRequestId, 'chat-abc');
  assert.match(d.report, /stage: open-stream/);
  assert.match(d.report, /status: 500/);
  assert.match(d.report, /requestId: chat-abc/);
  assert.match(d.report, /serverDetail: redis down/);
  assert.match(d.report, /conversationId: conv1/);
  // The diagnostic must be JSON-serialisable (it is stored on the message).
  assert.deepEqual(JSON.parse(JSON.stringify(d)), d);
});

test('buildDiagnostic never leaks the access password', () => {
  const d = buildDiagnostic({
    stage: 'post-chat',
    endpoint: '/api/chat',
    error: new Error('x-db-token: hunter2 failed'),
  });
  assert.doesNotMatch(d.report, /hunter2/);
  assert.doesNotMatch(d.message, /hunter2/);
});

test('diagnosticError round-trips through buildDiagnostic', () => {
  const inner = buildDiagnostic({ stage: 'post-chat', endpoint: '/api/chat', status: 500, error: new Error('boom') });
  const err = diagnosticError(inner);
  assert.equal(err.diagnostic, inner);
  assert.equal(err.status, 500);
  // Re-building with extra context keeps the original stage/status.
  const merged = buildDiagnostic({ error: err, durationMs: 42, conversationId: 'c1' });
  assert.equal(merged.stage, 'post-chat');
  assert.equal(merged.status, 500);
  assert.equal(merged.durationMs, 42);
  assert.equal(merged.conversationId, 'c1');
});

test('summarizeDiagnostic is one line and names stage + status', () => {
  const d = buildDiagnostic({ stage: 'open-stream', endpoint: '/api/chatstream', method: 'GET', status: 500, error: new Error('Stream returned status 500') });
  const summary = summarizeDiagnostic(d);
  assert.match(summary, /Failed to send message/);
  assert.match(summary, /500/);
  assert.match(summary, /open-stream/);
  assert.doesNotMatch(summary, /\n/);
});

test('a bare HTTP status on an error is not misclassified as an LLM failure', () => {
  const err = Object.assign(new Error('Server returned status 500'), { status: 500 });
  assert.equal(classifyFailure({ error: err, status: 500, stage: 'post-chat' }), 'http');
  assert.equal(classifyFailure({ error: err, status: 500, stage: 'llm' }), 'llm');
});

test('sanitizeRequestId / resolveRequestId only accept log-safe ids', () => {
  assert.equal(sanitizeRequestId('chat-abc_123'), 'chat-abc_123');
  assert.equal(sanitizeRequestId('bad id with spaces'), null);
  assert.equal(sanitizeRequestId('x'.repeat(65)), null);
  assert.equal(sanitizeRequestId(null), null);
  assert.equal(resolveRequestId('chat-abc'), 'chat-abc');
  assert.match(resolveRequestId('nope nope'), /^chat-/);
});

test('serverErrorBody shape round-trips through parseErrorBody', () => {
  const body = serverErrorBody({ requestId: 'chat-1', stage: 'post-chat', error: new Error('redis down'), status: 500 });
  assert.equal(body.error, 'internal_error');
  assert.equal(body.detail, 'redis down');
  assert.equal(body.requestId, 'chat-1');
  const parsed = parseErrorBody(JSON.stringify(body));
  assert.equal(parsed.error, 'internal_error');
  assert.equal(parsed.detail, 'redis down');
  assert.equal(parsed.requestId, 'chat-1');
});

test('payload sizes are carried into the report (large-paste debugging)', () => {
  const d = buildDiagnostic({
    stage: 'validate-payload',
    endpoint: '/api/chat',
    method: 'POST',
    status: 413,
    payloadBytes: 4_500_000,
    messageChars: 380_000,
    error: new Error('Message too large to send'),
  });
  assert.equal(d.payloadBytes, 4500000);
  assert.equal(d.messageChars, 380000);
  assert.match(d.report, /payloadBytes: 4500000/);
  assert.match(d.report, /messageChars: 380000/);
  assert.match(d.hint, /Payload too large/);
  // Merging caller context into an already-diagnosed error fills sizes in.
  const merged = buildDiagnostic({
    error: diagnosticError(d),
    payloadBytes: 123,
    extra: { streamedChars: 9 },
  });
  assert.equal(merged.payloadBytes, 4500000); // original wins
  assert.equal(merged.extra.streamedChars, 9);
});

test('formatDiagnosticReport handles missing/partial input', () => {
  assert.equal(formatDiagnosticReport(null), 'No diagnostic available.');
  const report = formatDiagnosticReport({ stage: 'post-chat' });
  assert.match(report, /stage: post-chat/);
  assert.match(report, /--- end diagnostic ---/);
});
