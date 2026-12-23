// lib/diagnostics.js
//
// Copyable, structured diagnostics for a failed send.
//
// Before this module a failure collapsed to one line in the chat —
// "⚠️ Network Error: Failed to send message. `Stream returned status 500`" —
// with no stage, no response body, no timing and nothing to paste into a
// bug report or to search for in the server logs. Every failure now carries
// a diagnostic object (JSON-serialisable, safe to store on the message)
// plus a plain-text report built from it:
//
//   - which stage failed (create-conversation / post-chat / open-stream /
//     read-stream / llm …),
//   - the HTTP status and the server's own error body, when there was one,
//   - how long the stage ran, how many stream chunks arrived before it died,
//   - a requestId that the server logs under the same id, so the client
//     report and the server log line can be correlated,
//   - a one-line hint naming the usual cause for that status/stage.
//
// Nothing here may contain secrets: the access password (x-db-token) and
// API keys are never put into a diagnostic, and redactSecrets() scrubs them
// out of any server detail that happens to echo them back.
//
// This module is pure (no Node or browser APIs beyond guarded globals) so
// it can be imported from client components, route handlers and tests.

const MAX_DETAIL_CHARS = 2000;
const MAX_REPORT_CHARS = 6000;

// ---------------------------------------------------------------------------
// Request ids
// ---------------------------------------------------------------------------

// Short, log-friendly id: "<prefix>-<base36 time>-<random>". The server
// returns the same id it logs under, so a copied report can be grepped in
// `next start` / Vercel logs verbatim.
export function createRequestId(prefix = 'req') {
  const stamp = Date.now().toString(36);
  let rand = '';
  try {
    const cryptoObj = globalThis.crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
      rand = cryptoObj.randomUUID().replace(/-/g, '').slice(0, 8);
    }
  } catch {
    /* fall through to Math.random below */
  }
  if (!rand) {
    rand = Math.random().toString(36).slice(2, 10);
  }
  const safePrefix = String(prefix || 'req').replace(/[^a-zA-Z0-9_-]/g, '') || 'req';
  return `${safePrefix}-${stamp}-${rand}`;
}

// Only accept ids that are safe to echo into logs and reports verbatim.
export function sanitizeRequestId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(trimmed) ? trimmed : null;
}

export function resolveRequestId(value, prefix = 'chat') {
  return sanitizeRequestId(value) || createRequestId(prefix);
}

// ---------------------------------------------------------------------------
// Secret scrubbing / truncation
// ---------------------------------------------------------------------------

// Remove anything that looks like a credential from text that will be shown
// or copied. Diagnostics must never carry the access password or an API key,
// even if a server error body echoes a header back.
export function redactSecrets(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(/(x-db-token\s*[:=]\s*)[^\s"',}]+/gi, '$1[redacted]')
    .replace(/(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s"',}]+/gi, '$1[redacted]')
    .replace(/(x-goog-api-key\s*[:=]\s*)[^\s"',}]+/gi, '$1[redacted]')
    .replace(/((?:api[_-]?key|access[_-]?token|password)\s*[:=]\s*)[^\s"',}]+/gi, '$1[redacted]');
}

export function truncate(text, max = MAX_DETAIL_CHARS) {
  const clean = redactSecrets(typeof text === 'string' ? text : String(text ?? ''));
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max)}… [truncated ${clean.length - max} chars]`;
}

// ---------------------------------------------------------------------------
// Reading an error response body
// ---------------------------------------------------------------------------

// Turn a failed Response's body into something useful. The server now
// returns JSON ({ error, detail, requestId, … }); older deployments and
// platform errors (Vercel/Next 500 pages) return HTML or plain text, which
// is kept (truncated) instead of being thrown away — that body is often the
// only clue there is. Returns null when there is no body to read.
export function parseErrorBody(rawText) {
  if (rawText == null || rawText === '') return null;
  const raw = truncate(String(rawText));
  let parsed = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    parsed = null;
  }
  if (parsed && typeof parsed === 'object') {
    const detail =
      parsed.detail || parsed.message || parsed.error?.message || parsed.error || '';
    return {
      raw,
      parsed,
      error: typeof parsed.error === 'string' ? parsed.error : detail || 'unknown_error',
      detail: typeof detail === 'string' ? truncate(detail) : truncate(JSON.stringify(detail)),
      requestId: typeof parsed.requestId === 'string' ? parsed.requestId : null,
    };
  }
  return { raw, parsed: null, error: null, detail: raw, requestId: null };
}

// Browser-side helper: consume a failed Response exactly once and parse its
// body. Call this before throwing — a Response body can only be read once,
// so the detail has to be captured here, not in the catch block.
export async function readErrorBody(res) {
  if (!res) return null;
  let text = '';
  try {
    text = await res.text();
  } catch {
    text = '';
  }
  return parseErrorBody(text);
}

// ---------------------------------------------------------------------------
// Classification + hints
// ---------------------------------------------------------------------------

// Redis under `noeviction` (or with nothing evictable left) rejects every
// memory-growing command once used_memory passes maxmemory — including the
// SUBSCRIBE/PUBLISH this app's streaming relies on — while reads keep
// working. That half-broken state used to surface as a generic stream
// failure ("reload to check — the reply may already be saved"), which is
// exactly wrong: under OOM the POST's writes were rejected too, so nothing
// was saved. Detect Redis's own wording (also accepted as a string, and via
// the `redis_oom` error code serverErrorBody stamps on such failures) so
// every stage reports the real cause and the operator action it needs.
const REDIS_OOM_PATTERN = /OOM command not allowed|used memory > 'maxmemory'/i;

export function isRedisOomError(error) {
  if (!error) return false;
  if (typeof error === 'string') {
    return REDIS_OOM_PATTERN.test(error) || error.trim() === 'redis_oom';
  }
  if (error.code === 'redis_oom' || error.error === 'redis_oom') return true;
  const haystack = `${error.code || ''} ${error.message || ''}`;
  return REDIS_OOM_PATTERN.test(haystack);
}

export function classifyFailure({ error, status, stage, serverDetail } = {}) {
  const name = error?.name || '';
  const message = String(error?.message || '');
  // OOM wins over every stage-based label: an open-stream subscribe failure
  // caused by a full Redis is not a generic stream failure, and an LLM-stage
  // failure to *persist* the reply is not a Gemini failure. The server's
  // error body/detail is checked too, because the client-side error at HTTP
  // stages is a synthetic "Server returned status 500" that never mentions
  // Redis — the detail from the server does.
  if (
    isRedisOomError(error) ||
    isRedisOomError(serverDetail?.detail) ||
    isRedisOomError(serverDetail?.raw) ||
    serverDetail?.error === 'redis_oom' ||
    serverDetail?.parsed?.error === 'redis_oom'
  ) {
    return 'redis_oom';
  }
  if (name === 'AbortError' || /abort|timed out|timeout/i.test(message)) return 'timeout';
  // Only an explicitly tagged LLM/Gemini failure is 'llm'. A bare
  // `error.status` must NOT classify as llm: diagnosticError() copies the
  // HTTP status onto the error, so any HTTP failure would otherwise be
  // mislabelled as a Gemini failure.
  if (error?.code === 'llm_http_error' || stage === 'llm') return 'llm';
  if (stage === 'read-stream' || stage === 'open-stream') {
    // A TypeError with no HTTP status at the fetch layer is a network
    // failure; anything after headers arrived is a stream failure.
    if (status == null && /failed to fetch|network|load failed/i.test(message)) return 'network';
    return 'stream';
  }
  if (status != null) return 'http';
  if (error instanceof TypeError || /failed to fetch|network|load failed|offline/i.test(message)) {
    return 'network';
  }
  if (/json|parse|unexpected token/i.test(message)) return 'parse';
  return 'unknown';
}

const STATUS_HINTS = {
  400: 'Bad request — the payload was rejected. Check the server detail below (often a missing/invalid field or a malformed body).',
  401: 'Unauthenticated — the access password (x-db-token) was missing or wrong. Re-authenticate.',
  403: 'Forbidden — the password was rejected, or the random-mode computer gate refused the write. Check APP_PASSWORD and lib/desktopGate.js.',
  404: 'Not found — the conversation may have expired server-side, or the route does not exist on this deployment.',
  409: 'Conflict — this conversation reached its message limit (short mode: 5 exchanges). Start a new chat.',
  413: 'Payload too large — the request body exceeded the platform limit (~4.5 MB on Vercel). Paste the text in smaller pieces, or as a new chat with only the part you need answered; the full history is re-sent with every message.',
  429: 'Rate limited / quota exceeded — usually the Gemini API quota for this key. Wait and retry, or check the key’s quota.',
  500: 'Server error — search the server logs for the requestId below. Usual causes: Redis unreachable or out of memory (see the redis_oom hint), missing API_KEY, or an unhandled exception in the route.',
  502: 'Bad gateway — an upstream (proxy/Gemini) failed. Retry; check server logs for the requestId.',
  503: 'Service unavailable — Redis or Gemini is down, or the deployment is restarting. Retry shortly.',
  504: 'Gateway timeout — an upstream took too long (Gemini is slow, or the stream outlived the platform timeout). Retry.',
};

export function getErrorHint({ status, stage, kind } = {}) {
  if (kind === 'redis_oom') {
    return 'Redis is out of memory: used_memory exceeds maxmemory and Redis rejected the write (HSET/SUBSCRIBE/PUBLISH) instead of storing anything, while reads still work — so neither the POST nor reload-the-conversation can recover this reply. On the Redis server: check `INFO memory` and `CONFIG GET maxmemory*`, find the big keys (`redis-cli --bigkeys`; here usually old `msgs:*` hashes), then raise maxmemory / upgrade the plan or delete old conversations. Note the volatile-* eviction policies cannot evict this app’s no-TTL random/archived conversations, and an allkeys-* policy would silently evict live chats — free real space or raise the limit, then resend.';
  }
  if (kind === 'network') {
    return 'The browser never got an HTTP response (offline, server down, or the request was blocked). Check the connection and that the server is running; there is no status to look up.';
  }
  if (kind === 'timeout') {
    return 'The request timed out. The LLM call allows 180s; a timeout usually means Gemini is slow or the platform killed the stream. Retry, and check server logs for the requestId.';
  }
  if (kind === 'stream') {
    return 'POST /api/chat succeeded but the live stream failed. The reply may already be saved server-side — reload the conversation to check. Search server logs for the requestId.';
  }
  if (kind === 'llm') {
    return 'Gemini returned an error. The detail below usually names the cause (invalid/missing API key, unknown model, quota, or region).';
  }
  if (kind === 'parse') {
    return 'A stream chunk could not be parsed. The raw chunk is in the report below; check server logs for the requestId.';
  }
  if (status != null && STATUS_HINTS[status]) return STATUS_HINTS[status];
  if (stage === 'open-stream') {
    return 'The stream endpoint failed before any chunk arrived. Search server logs for the requestId below.';
  }
  return 'Unexpected failure. Copy the diagnostic below and search the server logs for its requestId.';
}

// ---------------------------------------------------------------------------
// Building a diagnostic
// ---------------------------------------------------------------------------

// Build the structured diagnostic for one failure. `error` may be a real
// Error (its message/name/status are read), a diagnostic Error built by
// diagnosticError() (its diagnostic is returned as-is, only filling in
// fields the caller did not set), or a plain string.
export function buildDiagnostic({
  stage = 'unknown',
  endpoint = '',
  method = '',
  status = null,
  statusText = '',
  durationMs = null,
  requestId = null,
  serverDetail = null,
  serverRequestId = null,
  conversationId = null,
  botMsgId = null,
  userMsgId = null,
  model = null,
  mode = null,
  chunksReceived = null,
  bytesReceived = null,
  payloadBytes = null,
  messageChars = null,
  error = null,
  extra = null,
} = {}) {
  // Already-diagnosed errors keep their diagnostic; the caller only fills
  // in context it knows (timing, ids) that the throw site did not.
  if (error && error.diagnostic && typeof error.diagnostic === 'object') {
    const base = error.diagnostic;
    const merged = {
      ...base,
      stage: base.stage && base.stage !== 'unknown' ? base.stage : stage,
      endpoint: base.endpoint || endpoint,
      method: base.method || method,
      status: base.status ?? status,
      statusText: base.statusText || statusText,
      durationMs: base.durationMs ?? durationMs,
      requestId: base.requestId || requestId,
      serverRequestId: base.serverRequestId || serverRequestId,
      conversationId: base.conversationId || conversationId,
      botMsgId: base.botMsgId || botMsgId,
      userMsgId: base.userMsgId || userMsgId,
      model: base.model || model,
      mode: base.mode || mode,
      chunksReceived: base.chunksReceived ?? chunksReceived,
      bytesReceived: base.bytesReceived ?? bytesReceived,
      payloadBytes: base.payloadBytes ?? payloadBytes,
      messageChars: base.messageChars ?? messageChars,
      serverDetail: base.serverDetail || serverDetail,
      extra: extra && typeof extra === 'object' ? { ...(base.extra || {}), ...extra } : base.extra || null,
    };
    // An already-diagnosed OOM keeps its kind/hint even if an older server
    // labelled it a generic stream failure: reclassify rather than trust
    // the stored label when Redis's own OOM wording is present.
    if (classifyFailure({ error, status: merged.status, stage: merged.stage, serverDetail: merged.serverDetail }) === 'redis_oom') {
      merged.kind = 'redis_oom';
      merged.hint = getErrorHint(merged);
    } else {
      merged.kind = merged.kind || classifyFailure({ error, status: merged.status, stage: merged.stage, serverDetail: merged.serverDetail });
      merged.hint = merged.hint || getErrorHint(merged);
    }
    merged.report = formatDiagnosticReport(merged);
    return merged;
  }

  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : error?.message
          ? String(error.message)
          : 'Unknown error';

  const resolvedStatus =
    status ?? (typeof error?.status === 'number' ? error.status : null);
  const kind = classifyFailure({ error, status: resolvedStatus, stage, serverDetail });
  const hint = getErrorHint({ status: resolvedStatus, stage, kind });

  const diagnostic = {
    version: 1,
    timestamp: new Date().toISOString(),
    stage,
    endpoint: endpoint || '',
    method: method || '',
    status: resolvedStatus,
    statusText: statusText || '',
    kind,
    hint,
    message: truncate(message || 'Unknown error'),
    requestId: requestId || createRequestId('chat'),
    serverRequestId: serverRequestId || serverDetail?.requestId || null,
    durationMs: typeof durationMs === 'number' ? Math.round(durationMs) : null,
    conversationId: conversationId || null,
    botMsgId: botMsgId || null,
    userMsgId: userMsgId || null,
    model: model || null,
    mode: mode || null,
    chunksReceived: typeof chunksReceived === 'number' ? chunksReceived : null,
    bytesReceived: typeof bytesReceived === 'number' ? bytesReceived : null,
    payloadBytes: typeof payloadBytes === 'number' ? Math.round(payloadBytes) : null,
    messageChars: typeof messageChars === 'number' ? Math.round(messageChars) : null,
    serverDetail: serverDetail
      ? {
          error: serverDetail.error || null,
          detail: serverDetail.detail ? truncate(serverDetail.detail) : null,
          raw: serverDetail.raw ? truncate(serverDetail.raw) : null,
        }
      : null,
    extra: extra && typeof extra === 'object' ? extra : null,
  };
  diagnostic.report = formatDiagnosticReport(diagnostic);
  return diagnostic;
}

// Wrap a diagnostic in an Error so it can be thrown through the existing
// try/catch flow without losing the structured data. `error.diagnostic`
// is the diagnostic; `error.message` stays human-readable.
export function diagnosticError(diagnostic, message) {
  const err = new Error(message || diagnostic?.message || 'Request failed');
  err.diagnostic = diagnostic;
  if (diagnostic?.status != null) err.status = diagnostic.status;
  err.name = 'DiagnosticError';
  return err;
}

// One-line summary for the chat bubble itself. The full report lives in
// the diagnostic panel under the message (and in diagnostic.report).
export function summarizeDiagnostic(diagnostic) {
  if (!diagnostic) return 'Failed to send message.';
  const where = diagnostic.endpoint
    ? `${diagnostic.method ? diagnostic.method + ' ' : ''}${diagnostic.endpoint}`
    : diagnostic.stage;
  const statusPart =
    diagnostic.status != null
      ? ` returned ${diagnostic.status}${diagnostic.statusText ? ' ' + diagnostic.statusText : ''}`
      : diagnostic.kind === 'network'
        ? ' never reached the server'
        : diagnostic.kind === 'timeout'
          ? ' timed out'
          : ' failed';
  return `Failed to send message — ${where}${statusPart} at stage “${diagnostic.stage}”. Copy the diagnostic below for details.`;
}

// ---------------------------------------------------------------------------
// Plain-text report (the thing the user copies)
// ---------------------------------------------------------------------------

export function formatDiagnosticReport(diagnostic) {
  if (!diagnostic || typeof diagnostic !== 'object') return 'No diagnostic available.';
  const lines = [];
  lines.push('--- chat diagnostic ---');
  lines.push(`time: ${diagnostic.timestamp || new Date().toISOString()}`);
  lines.push(`stage: ${diagnostic.stage || 'unknown'}`);
  if (diagnostic.endpoint) {
    lines.push(`endpoint: ${diagnostic.method ? diagnostic.method + ' ' : ''}${diagnostic.endpoint}`);
  }
  if (diagnostic.status != null) {
    lines.push(`status: ${diagnostic.status}${diagnostic.statusText ? ' ' + diagnostic.statusText : ''}`);
  } else {
    lines.push('status: (none — no HTTP response)');
  }
  lines.push(`kind: ${diagnostic.kind || 'unknown'}`);
  lines.push(`message: ${diagnostic.message || '(none)'}`);
  if (diagnostic.hint) lines.push(`hint: ${diagnostic.hint}`);
  lines.push(`requestId: ${diagnostic.requestId || '(none)'}`);
  if (diagnostic.serverRequestId) lines.push(`serverRequestId: ${diagnostic.serverRequestId}`);
  if (diagnostic.durationMs != null) lines.push(`durationMs: ${diagnostic.durationMs}`);
  if (diagnostic.conversationId) lines.push(`conversationId: ${diagnostic.conversationId}`);
  if (diagnostic.botMsgId) lines.push(`botMsgId: ${diagnostic.botMsgId}`);
  if (diagnostic.userMsgId) lines.push(`userMsgId: ${diagnostic.userMsgId}`);
  if (diagnostic.model) lines.push(`model: ${diagnostic.model}`);
  if (diagnostic.mode) lines.push(`mode: ${diagnostic.mode}`);
  if (diagnostic.chunksReceived != null) lines.push(`chunksReceived: ${diagnostic.chunksReceived}`);
  if (diagnostic.bytesReceived != null) lines.push(`bytesReceived: ${diagnostic.bytesReceived}`);
  if (diagnostic.payloadBytes != null) lines.push(`payloadBytes: ${diagnostic.payloadBytes}`);
  if (diagnostic.messageChars != null) lines.push(`messageChars: ${diagnostic.messageChars}`);
  if (diagnostic.serverDetail?.error) lines.push(`serverError: ${diagnostic.serverDetail.error}`);
  if (diagnostic.serverDetail?.detail) lines.push(`serverDetail: ${diagnostic.serverDetail.detail}`);
  if (diagnostic.serverDetail?.raw && diagnostic.serverDetail.raw !== diagnostic.serverDetail.detail) {
    lines.push(`serverBody: ${diagnostic.serverDetail.raw}`);
  }
  if (diagnostic.extra && typeof diagnostic.extra === 'object') {
    for (const [key, value] of Object.entries(diagnostic.extra)) {
      if (value == null || value === '') continue;
      lines.push(`${key}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`);
    }
  }
  try {
    if (typeof navigator !== 'undefined') {
      lines.push(`online: ${navigator.onLine === false ? 'no' : 'yes'}`);
      if (navigator.userAgent) lines.push(`userAgent: ${navigator.userAgent}`);
    }
  } catch {
    /* non-browser environment */
  }
  lines.push('--- end diagnostic ---');
  const report = lines.join('\n');
  return report.length > MAX_REPORT_CHARS
    ? `${report.slice(0, MAX_REPORT_CHARS)}… [truncated]`
    : report;
}

// ---------------------------------------------------------------------------
// Server helpers (route handlers)
// ---------------------------------------------------------------------------

// JSON body for a failed API response. Shape is deliberately stable so the
// client (parseErrorBody above) can always extract error/detail/requestId:
//   { error, detail, requestId, stage, timestamp }
export function serverErrorBody({ requestId, stage, errorCode = null, error = null, status = null } = {}) {
  const detailRaw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : error?.message
          ? String(error.message)
          : '';
  const code =
    errorCode ||
    (isRedisOomError(error) ? 'redis_oom' : null) ||
    (typeof error === 'object' && error?.code) ||
    (status != null ? (status >= 500 ? 'internal_error' : 'request_error') : 'unknown_error');
  return {
    error: code,
    detail: detailRaw ? truncate(detailRaw) : null,
    requestId: requestId || createRequestId('chat'),
    stage: stage || 'unknown',
    timestamp: new Date().toISOString(),
  };
}

// One-line structured log line carrying the requestId, so a copied client
// diagnostic can be grepped in `next start` / Vercel logs verbatim.
export function logDiagnostic(diagnostic, { level = 'error' } = {}) {
  if (!diagnostic || typeof diagnostic !== 'object') return;
  const line = `[chat-diagnostic] ${JSON.stringify({
    requestId: diagnostic.requestId || null,
    serverRequestId: diagnostic.serverRequestId || null,
    stage: diagnostic.stage || null,
    kind: diagnostic.kind || null,
    status: diagnostic.status ?? null,
    endpoint: diagnostic.endpoint || null,
    method: diagnostic.method || null,
    conversationId: diagnostic.conversationId || null,
    botMsgId: diagnostic.botMsgId || null,
    userMsgId: diagnostic.userMsgId || null,
    model: diagnostic.model || null,
    mode: diagnostic.mode || null,
    durationMs: diagnostic.durationMs ?? null,
    chunksReceived: diagnostic.chunksReceived ?? null,
    payloadBytes: diagnostic.payloadBytes ?? null,
    messageChars: diagnostic.messageChars ?? null,
    message: diagnostic.message || null,
    serverError: diagnostic.serverDetail?.error || null,
    serverDetail: diagnostic.serverDetail?.detail || null,
  })}`;
  if (level === 'warn') console.warn(line);
  else if (level === 'info') console.log(line);
  else console.error(line);
}

// ---------------------------------------------------------------------------
// Timed fetch (browser)
// ---------------------------------------------------------------------------

// fetch() with a hard timeout that throws a DiagnosticError instead of
// hanging forever (which used to surface as an opaque platform 500/504
// with no clue what stage died). Pass the diagnostic context (ids, model…)
// so the timeout report is as useful as an HTTP-error report. The caller's
// own AbortSignal, if any, is honoured via options.signal.
export async function timedFetch(url, options = {}, { timeoutMs = 30000, diagnostic = {} } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const callerSignal = options.signal;
  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const startedAt = Date.now();
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    const isTimeout = controller.signal.aborted && !callerSignal?.aborted;
    const diagnosticObj = buildDiagnostic({
      ...diagnostic,
      durationMs: Date.now() - startedAt,
      error: isTimeout
        ? new Error(`Timed out after ${timeoutMs}ms waiting for ${diagnostic.endpoint || url}`)
        : error,
    });
    throw diagnosticError(diagnosticObj);
  } finally {
    clearTimeout(timer);
    if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
  }
}
