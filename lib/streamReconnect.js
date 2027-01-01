// lib/streamReconnect.js
//
// Pure policy helpers for the browser-side chat stream auto-reconnect.
// Kept free of React/browser APIs so the backoff, retry classification, SSE
// frame parsing and overlap dedupe can be unit-tested (see
// tests/streamReconnect.test.mjs).
//
// Why reconnect at all: POST /api/chat saves the user + bot messages before
// starting generation, so a reply belongs to `botMsgId` and a fresh
// GET /api/chatstream?id=<botMsgId> reattaches to that same generation without
// resending the prompt or creating another turn. /api/chatstream replays the
// finished reply from `msgdone:<id>` when the reply completed while the client
// was disconnected.

export const STREAM_RECONNECT_BASE_MS = 1_000;
export const STREAM_RECONNECT_MAX_MS = 10_000;
// Bound the number of attempts and the total time spent chasing one reply.
// The LLM call allows 180s and the server-side stream 300s, so 330s of
// reconnect window covers a slow generation plus the server's own timeout.
export const STREAM_RECONNECT_MAX_ATTEMPTS = 12;
export const STREAM_RECONNECT_WINDOW_MS = 330_000;
// Minimum overlap before two chunks are treated as the same bytes delivered
// twice (short coincidental matches must not eat real text).
const MIN_CHUNK_OVERLAP = 4;

// Exponential backoff with ±20% jitter so a deployment restart or Redis
// blip does not make every browser reconnect in lockstep.
export function streamReconnectDelayMs(attempt, random = Math.random) {
  const n = Math.max(1, Math.floor(Number(attempt)) || 1);
  const cap = Math.min(STREAM_RECONNECT_MAX_MS, STREAM_RECONNECT_BASE_MS * 2 ** (n - 1));
  const jitter = 0.8 + 0.4 * (typeof random === 'function' ? random() : 0);
  return Math.round(cap * jitter);
}

export function isRetryableStreamStatus(status) {
  if (status == null) return true; // network failure / no HTTP response
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

// A terminal server diagnostic (LLM error, Redis OOM, server stream timeout)
// is already the answer — retrying the stream cannot change it. Callers break
// out before invoking this, but the guard keeps the policy self-contained.
export function shouldRetryStreamFailure({ attempt = 1, elapsedMs = 0, status = null, diagnostic = null } = {}) {
  if (diagnostic) return false;
  if (attempt >= STREAM_RECONNECT_MAX_ATTEMPTS) return false;
  if (elapsedMs >= STREAM_RECONNECT_WINDOW_MS) return false;
  return isRetryableStreamStatus(status);
}

// Parse one SSE frame (split on a blank line by the caller). Comment frames
// (`: ready` / `: ping`) return null; data frames return { event, data }.
export function parseSseFrame(frame) {
  let event = 'message';
  const dataLines = [];
  for (const rawLine of String(frame || '').split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value || 'message';
    else if (field === 'data') dataLines.push(value);
  }
  return dataLines.length ? { event, data: dataLines.join('\n') } : null;
}

// Append a live chunk, collapsing any overlap with the tail of what we already
// have. Overlap can happen when a dying connection and the replacement stream
// both receive the same published chunk before the abort reaches the server.
export function mergeStreamChunk(existing, chunk) {
  if (typeof chunk !== 'string' || !chunk) return existing || '';
  if (!existing) return chunk;
  const maxOverlap = Math.min(existing.length, chunk.length);
  for (let overlap = maxOverlap; overlap >= MIN_CHUNK_OVERLAP; overlap -= 1) {
    if (existing.endsWith(chunk.slice(0, overlap))) {
      return existing + chunk.slice(overlap);
    }
  }
  return existing + chunk;
}
