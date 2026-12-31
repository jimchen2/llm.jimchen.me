// lib/resilience.js
//
// Retry / recovery policy for a failed send — the "self-fix" layer.
//
// lib/diagnostics.js made a failure *legible* (stage, status, server detail,
// requestId). This module decides what to do about it instead of making the
// user refresh the page: a dropped Wi-Fi blip, an HTTP/2 stream cut mid-reply,
// a Redis that momentarily refuses SUBSCRIBE, or a 502 from a restarting
// deployment are all transient, and the reply is usually still being generated
// server-side. The pipeline in lib/chatSend.js asks this module three things:
//
//   1. isRetryableFailure()  — is this failure worth trying again at all?
//      A 413 (payload too large) or a 401 (wrong password) will fail the same
//      way forever, so those must surface immediately rather than burn six
//      attempts.
//   2. planRecovery()        — how long to wait, and *what* to retry. Retrying
//      the wrong thing is worse than not retrying: re-POSTing a /api/chat the
//      server already accepted starts a second Gemini generation on the same
//      Redis channel, and the two chunk streams interleave into garbage. So the
//      plan names a strategy — re-send, resume the stream, or poll the saved
//      reply — based on which stage actually died.
//   3. mergeStreamText() / pickBestText() — how to reconcile what arrived
//      before the drop with what arrives after the reconnect, so a resumed
//      reply neither duplicates its own prefix nor loses it.
//
// Everything here is pure and browser-free (timers/random are injected) so the
// scenarios can be unit-tested: tests/resilience.test.mjs and
// tests/chatSend.test.mjs simulate "send, then the internet goes out" and
// "send, then the stream breaks".

import { classifyFailure } from './diagnostics.js';

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

export const RETRY_POLICY = {
  // Total attempts of the whole send, the user's original one included: the
  // first try plus five automatic recoveries. Enough to ride out a Wi-Fi
  // roamer, a pod restart or a Redis OOM that clears in seconds, short enough
  // that a genuinely broken request stops nagging within a couple of minutes.
  maxAttempts: 6,
  baseDelayMs: 1000,
  maxDelayMs: 15000,
  backoffFactor: 2,
  // ± fraction of the computed delay, so six tabs of one user do not retry in
  // lockstep on the exact moment a server comes back.
  jitter: 0.25,
  // Causes that need more than a second to clear get a longer first wait:
  // a full Redis frees memory on the next eviction, a Gemini 429 needs its
  // quota window, and both are useless if we hammer them every second.
  delayMultipliers: { redis_oom: 4, llm: 3, 429: 4, 503: 3, 504: 2 },
  // How long to wait for the connection to come back before giving up on the
  // message itself. Long on purpose — "offline" is a state that ends, and a
  // queued send that goes out 2 minutes later is far better than a failed one.
  offlineWaitMs: 180000,
  // Safety-net poll for environments whose `online` event is unreliable (some
  // webviews never fire it). The event drives recovery; this only catches up.
  offlinePollMs: 1000,
  // A stream read that sees no reply data for this long is considered dead.
  // Matches the 180s LLM timeout in lib/llm.js: past it the reply is not
  // merely slow. Comment frames (`: ping`, every 15s) do NOT reset it — they
  // only prove the socket is alive, which is exactly what a wedged generator
  // still manages.
  dataIdleTimeoutMs: 180000,
  // After this many failed attempts to open the stream at all, stop trying to
  // open it and read the finished reply from /api/messages instead (the POST
  // succeeded, so generation continues without a viewer).
  streamOpenFailureCap: 2,
  // While polling /api/messages for a finished reply, how long to keep asking
  // and how often. The server saves the bot message only when generation ends,
  // so a non-empty content is proof the reply is complete.
  replyPollMs: 2000,
  replyWaitMs: 20000,
};

// Failures whose outcome cannot change between attempts. Everything that is a
// property of the request (too big, too many, wrong password, unknown route) or
// of the account (quota, safety) must fail fast and loudly.
const TERMINAL_STATUSES = new Set([400, 401, 403, 404, 409, 413, 422]);

// Failure kinds that are worth retrying. `unknown` is included on purpose: a
// mislabelled transient failure should still get its retries, and the attempt
// cap bounds the damage.
const RETRYABLE_KINDS = new Set(['network', 'timeout', 'stream', 'http', 'redis_oom', 'parse', 'llm', 'unknown']);

export function normalizePolicy(overrides = {}) {
  return { ...RETRY_POLICY, ...(overrides && typeof overrides === 'object' ? overrides : {}) };
}

// ---------------------------------------------------------------------------
// Should we retry at all?
// ---------------------------------------------------------------------------

export function isRetryableFailure(diagnostic) {
  if (!diagnostic || typeof diagnostic !== 'object') return true;
  // A user pressing Stop is not a failure to recover from.
  if (diagnostic.cancelled || diagnostic.extra?.cancelled) return false;
  const status = typeof diagnostic.status === 'number' ? diagnostic.status : null;
  const kind = diagnostic.kind || classifyFailure(diagnostic);
  // A reply the server refused because the user is out of credit / the key is
  // invalid comes back identical; do not spend six Gemini calls proving it.
  if (status != null && TERMINAL_STATUSES.has(status)) return false;
  if (kind === 'llm' && status == null) {
    // No status means the LLM call itself never completed an HTTP exchange —
    // usually a quota/safety/API-key refusal, which the server publishes as a
    // diagnostic with no status. Retry only when the wording says otherwise.
    const haystack = `${diagnostic.message || ''} ${diagnostic.serverDetail?.detail || ''}`;
    return /timeout|unavailable|overloaded|connection|reset|503|429|stream/i.test(haystack);
  }
  return RETRYABLE_KINDS.has(kind);
}

// ---------------------------------------------------------------------------
// Backoff
// ---------------------------------------------------------------------------

// Exponential backoff with jitter. `attempt` is the attempt that just failed
// (1-based), so the first recovery waits ~baseDelayMs.
export function computeBackoffDelay(attempt, policy = RETRY_POLICY, rand = Math.random) {
  const p = normalizePolicy(policy);
  const n = Math.max(1, Math.trunc(attempt) || 1);
  const raw = Math.min(
    p.baseDelayMs * Math.pow(p.backoffFactor, n - 1),
    p.maxDelayMs
  );
  const jitter = typeof p.jitter === 'number' ? Math.min(Math.max(p.jitter, 0), 1) : 0;
  const factor = 1 + (rand() * 2 - 1) * jitter;
  return Math.max(250, Math.round(raw * factor));
}

// redis_oom and 429 need a longer first wait than a plain network drop.
export function delayMultiplier({ kind, status } = {}, policy = RETRY_POLICY) {
  const p = normalizePolicy(policy);
  const multipliers = p.delayMultipliers || {};
  const byStatus = status != null ? multipliers[status] : null;
  const byKind = kind ? multipliers[kind] : null;
  return Math.max(byStatus || 1, byKind || 1);
}

// ---------------------------------------------------------------------------
// The recovery plan
// ---------------------------------------------------------------------------
//
// Strategies, in increasing order of assumption:
//
//   'unknown-send'  — we do not know whether the POST landed (the classic
//                     "send, then the internet died"). The executor asks the
//                     server first (GET /api/messages for the user message):
//                     stored → resume the stream, absent → re-send. This is
//                     what keeps a retry from starting a second generation.
//   're-send'       — the POST definitely did not take effect, or the server
//                     itself reported the generation failed and a fresh
//                     generation is the only way forward. Re-POSTing is safe:
//                     both messages are written by client-generated id, so the
//                     HSETs overwrite instead of duplicating.
//   'resume-stream' — the POST was accepted. Only re-open /api/chatstream for
//                     the same bot message id: the route replays the whole
//                     reply from its `msgdone:<id>` record when nothing was
//                     delivered on that connection, and otherwise streams the
//                     remaining chunks.
//   'poll-reply'    — the POST was accepted but the stream endpoint will not
//                     open at all. Skip the stream and read the saved reply
//                     from /api/messages until generation finishes.

/**
 * Decide the next recovery action, or `null` to stop and report the failure.
 *
 * @param {object} diagnostic  the failure being recovered from
 * @param {number} attempt     attempts already made, including the failed one
 * @param {boolean} chatAccepted   a POST /api/chat resolved successfully
 * @param {number} streamOpenFailures  consecutive failures to open the stream
 * @param {boolean} serverReported  the failure was published by the server
 * @param {boolean} online     what the connection monitor reports
 */
export function planRecovery({
  diagnostic,
  attempt = 1,
  chatAccepted = false,
  streamOpenFailures = 0,
  serverReported = false,
  online = true,
  policy = RETRY_POLICY,
  rand = Math.random,
} = {}) {
  const p = normalizePolicy(policy);
  const kind = diagnostic?.kind || (diagnostic ? classifyFailure(diagnostic) : 'unknown');
  const status = typeof diagnostic?.status === 'number' ? diagnostic.status : null;
  const exhausted = attempt >= p.maxAttempts;

  if (!isRetryableFailure(diagnostic) || exhausted) return null;

  const base = computeBackoffDelay(attempt, p, rand);
  const delayMs = Math.min(Math.round(base * delayMultiplier({ kind, status }, p)), p.maxDelayMs);

  // Offline is its own phase: waiting on the connection is more informative
  // (and cheaper) than burning attempts on fetches that cannot leave the tab.
  // The browser reports it two ways — navigator.onLine === false, or the fetch
  // layer's own "no route to host" wording, which arrives even when onLine
  // has not been updated yet. Both mean the same thing here, and in both cases
  // the backoff delay is still honoured afterwards, so an offline-looking
  // failure with a working navigator does not turn into a tight retry loop.
  if (online === false || isOfflineWording(diagnostic)) {
    return {
      action: 'wait-online',
      strategy: chatAccepted ? 'resume-stream' : 'unknown-send',
      delayMs,
      waitMs: p.offlineWaitMs,
      attempt,
      nextAttempt: attempt + 1,
      total: p.maxAttempts,
      kind,
      status,
      stage: diagnostic?.stage || null,
      reason: 'offline',
      message: describePlan({ strategy: 'offline', attempt, total: p.maxAttempts, delayMs }),
    };
  }

  let strategy;
  if (serverReported) {
    // The server published a failure for this generation (LLM error, stream
    // timeout after subscribing). Re-POST on purpose: a new generation is what
    // the user wants, and re-opening the stream would only replay the same
    // stored diagnostic.
    strategy = 're-send';
  } else if (!chatAccepted) {
    strategy = 'unknown-send';
  } else if (streamOpenFailures >= p.streamOpenFailureCap) {
    strategy = 'poll-reply';
  } else {
    strategy = 'resume-stream';
  }

  return {
    action: 'retry',
    strategy,
    delayMs,
    attempt,
    nextAttempt: attempt + 1,
    total: p.maxAttempts,
    kind,
    status,
    stage: diagnostic?.stage || null,
    reason: strategy,
    message: describePlan({ strategy, attempt, total: p.maxAttempts, delayMs, kind }),
  };
}

// The fetch-layer wording Chrome/Safari use when the tab has no route to the
// server. "Offline" is otherwise known from navigator.onLine.
export function isOfflineWording(diagnostic) {
  const haystack = `${diagnostic?.message || ''} ${diagnostic?.serverDetail?.detail || ''}`;
  return /ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|Failed to fetch|NetworkError|net::ERR/i.test(haystack);
}

export function describePlan({ strategy, attempt, total, delayMs = 0, kind } = {}) {
  const seconds = delayMs >= 1000
    ? `${(delayMs / 1000).toFixed(delayMs % 1000 === 0 ? 0 : 1)}s`
    : `${delayMs}ms`;
  const next = `attempt ${Math.min(attempt + 1, total)} of ${total}`;
  switch (strategy) {
    case 'offline':
      return `No connection — waiting for it to come back (${next}, retry after ${seconds}).`;
    case 'resume-stream':
      return `Stream dropped — reconnecting (${next} in ${seconds}).`;
    case 'poll-reply':
      return `Stream unavailable — reading the saved reply instead (${next} in ${seconds}).`;
    case 'unknown-send':
      return kind === 'timeout'
        ? `Send timed out — checking whether the server received it (${next} in ${seconds}).`
        : `Connection lost — resending (${next} in ${seconds}).`;
    case 're-send':
      return `Generation failed — asking for a new reply (${next} in ${seconds}).`;
    default:
      return `Retrying (${next} in ${seconds}).`;
  }
}

// ---------------------------------------------------------------------------
// Text reconciliation
// ---------------------------------------------------------------------------

/**
 * Merge what arrived before a stream drop with what arrives after the
 * reconnect.
 *
 * /api/chatstream cannot know what a *previous* connection delivered, so a
 * reconnect either (a) replays the finished reply in one event (nothing was
 * seen on that connection), or (b) streams only the chunks still to come.
 * Distinguishing them from the client's side is exactly this test:
 *
 *   - the new text starts with what we already have → it is the full replay,
 *     keep the new text (it is authoritative and complete);
 *   - what we already have ends with the new text → the same tail arrived
 *     twice (e.g. a reply that finished before we disconnected, then replayed);
 *     keep what we have;
 *   - otherwise the new text is the continuation we missed nothing of → append.
 *     If the gap in the middle matters, pickBestText() replaces it later with
 *     the server's saved copy, which is always complete.
 */
export function mergeStreamText(knownText = '', newText = '') {
  const a = typeof knownText === 'string' ? knownText : '';
  const b = typeof newText === 'string' ? newText : '';
  if (!b) return a;
  if (!a) return b;
  if (b === a) return a;
  if (b.startsWith(a)) return b;   // the full replay subsumes what we had
  if (a.endsWith(b)) return a;     // same tail twice — nothing new arrived
  return `${a}${b}`;               // continuation; pickBestText() can still
                                   // prefer the server's complete saved copy
}

/**
 * Choose the reply text to keep. The server's saved copy (written when
 * generation finishes) beats anything streamed, because a stream that broke
 * mid-reply can be missing a chunk; otherwise the longest candidate wins, which
 * for two live connections means the most text actually received.
 */
export function pickBestText(candidates = []) {
  let best = '';
  let bestIsServerCopy = false;
  for (const candidate of candidates) {
    if (candidate == null) continue;
    const { text, fromServer = false } = typeof candidate === 'string'
      ? { text: candidate, fromServer: false }
      : candidate;
    if (typeof text !== 'string') continue;
    if (fromServer && text) return { text, fromServer: true };
    if (text.length > best.length) {
      best = text;
      bestIsServerCopy = false;
    }
  }
  return { text: best, fromServer: bestIsServerCopy };
}

// ---------------------------------------------------------------------------
// Stripping a failure note the user should not keep
// ---------------------------------------------------------------------------

// A bubble that failed earlier (before this module existed, or on a previous
// message) can carry the appended "⚠️ Failed to send message." summary in its
// content. A successful recovery must not leave that behind, so the recovery
// path replaces the whole content rather than appending to it.

// ---------------------------------------------------------------------------
// Connection monitor (browser)
// ---------------------------------------------------------------------------

/**
 * Track connectivity so the recovery loop can wait on it instead of retrying
 * blind. Uses the `online`/`offline` window events when available and a
 * navigator.onLine poll as the fallback (some webviews fire no events).
 *
 * Injectable `target`/`getOnline` keep this testable without a DOM.
 */
export function createConnectionMonitor({
  target = typeof window !== 'undefined' ? window : null,
  getOnline = () => (typeof navigator !== 'undefined' ? navigator.onLine !== false : true),
  pollMs = RETRY_POLICY.offlinePollMs,
} = {}) {
  let online = getOnline();
  const listeners = new Set();

  const readState = () => {
    try {
      return getOnline();
    } catch {
      return true;
    }
  };

  const setState = (next) => {
    if (online === next) return;
    online = next;
    listeners.forEach((fn) => {
      try { fn(online); } catch { /* a listener must not break the others */ }
    });
  };

  const subscribe = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };

  const onOnline = () => setState(true);
  const onOffline = () => setState(false);
  const bound = target && typeof target.addEventListener === 'function';
  if (bound) {
    target.addEventListener('online', onOnline);
    target.addEventListener('offline', onOffline);
  }
  const timer = setInterval(() => setState(readState()), Math.max(200, pollMs));

  return {
    isOnline: () => online,
    subscribe,
    /**
     * Resolve true as soon as the connection is back, false after timeoutMs.
     * `signal` aborts the wait early (the user pressed Stop).
     */
    waitUntilOnline({ timeoutMs = RETRY_POLICY.offlineWaitMs, signal } = {}) {
      if (online) return Promise.resolve(true);
      return new Promise((resolve) => {
        let settled = false;
        let poll = null;
        let timer = null;
        let unsubscribe = null;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          if (unsubscribe) unsubscribe();
          if (poll) clearInterval(poll);
          if (timer) clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve(value);
        };
        const onAbort = () => finish(false);
        if (signal) {
          if (signal.aborted) return finish(false);
          signal.addEventListener('abort', onAbort, { once: true });
        }
        unsubscribe = subscribe((value) => { if (value) finish(true); });
        poll = setInterval(() => { if (readState()) finish(true); }, Math.max(200, pollMs));
        timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
      });
    },
    dispose() {
      clearInterval(timer);
      if (bound) {
        target.removeEventListener('online', onOnline);
        target.removeEventListener('offline', onOffline);
      }
      listeners.clear();
    },
  };
}
