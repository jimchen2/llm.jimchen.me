// lib/chatSend.js
//
// The send pipeline, made resumable.
//
// A reply reaches the browser in four HTTP steps:
//
//   1. POST /api/conversations        (only for a brand-new chat)
//   2. POST /api/chat                 saves both messages, starts generation
//   3. GET  /api/chatstream?id=<bot>  subscribes to msg:<id>:channel
//   4. SSE read                       chunks until [DONE]
//
// Steps 2-4 used to run inline in app/page.jsx with a single try/catch: the
// first hiccup anywhere in that chain ended the message. But most hiccups are
// in the *delivery*, not the request — the phone switches to LTE mid-upload,
// a proxy drops the long-lived SSE connection, a Vercel instance restarts
// between the POST and the stream. Meanwhile the server keeps generating: the
// POST already stored the user message, and when generation finishes /api/chat
// writes the complete reply into `msgs:<conversation>` and a replay record into
// `msgdone:<botMsgId>`. Nothing about the reply is lost; only the browser's
// view of it is.
//
// So this module wraps the same four steps in the recovery loop described by
// lib/resilience.js:
//
//   - a transport failure *before* the POST is accepted → resend (the client
//     generated both message ids, and the server writes them by id, so a
//     re-POST overwrites instead of duplicating);
//   - a failure *after* the POST is accepted → never re-POST. That would start
//     a second Gemini generation publishing to the same channel, and the two
//     chunk streams interleave into garbled text. Re-open the stream instead:
//     chatstream replays the whole reply from `msgdone:<id>` when the new
//     connection has seen nothing, and otherwise continues with live chunks;
//   - a stream endpoint that will not open at all → skip it and read the saved
//     reply from GET /api/messages until generation ends (a non-empty stored
//     bot message is proof it finished, because the server saves it only in
//     onDone);
//   - the tab offline → wait for the `online` event instead of burning attempts.
//
// Whether the POST was accepted is answered by asking the server, not by
// guessing: an ambiguous failure ("internet died while sending") is resolved
// with a cheap GET for the user message before anything is re-sent.
//
// Everything HTTP-adjacent is injectable (fetchImpl, sleep, now, connection,
// signal) so tests can simulate the exact scenarios the policy above handles:
// send then lose the network, send then break the stream mid-reply, stream
// never opens, server-side generation failure.

import {
  buildDiagnostic,
  diagnosticError,
  readErrorBody,
  timedFetch,
  truncate,
} from './diagnostics.js';
import {
  mergeStreamText,
  normalizePolicy,
  pickBestText,
  planRecovery,
  RETRY_POLICY,
} from './resilience.js';

// A user-initiated stop is a distinct outcome, never a retry.
export const CANCELLED = 'cancelled';

// ---------------------------------------------------------------------------
// SSE parsing
// ---------------------------------------------------------------------------

// Split a byte-buffer stream into complete `data:` payloads. Comment frames
// (`: ready`, `: ping`) carry no payload and are skipped — crucially they must
// NOT count as data for the idle timeout, or a server that heartbeats forever
// without generating anything would keep the attempt alive indefinitely.
export function takeSseEvents(buffer) {
  const parts = String(buffer).split('\n\n');
  const rest = parts.pop() || '';
  return { events: parts, rest };
}

// The `event:` field of an SSE block, or null for a plain data frame. The
// server's completion marker is `event: done` with no payload (see
// /api/chatstream), so it must be read from the event name.
export function sseEventName(event) {
  for (const line of String(event).split('\n')) {
    if (line.startsWith('event:')) return line.slice(6).trim();
  }
  return null;
}

export function sseData(event) {
  const dataLines = String(event)
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart());
  return dataLines.length ? dataLines.join('\n') : null;
}

// ---------------------------------------------------------------------------
// Stage 4: read one stream attempt
// ---------------------------------------------------------------------------

async function readStream(response, {
  base,
  onText,
  policy,
  now,
  signal,
  chunksReceived = 0,
  bytesReceived = 0,
  text = '',
}) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let serverDiagnostic = null;
  let finished = false;
  const startedAt = now();
  let lastDataAt = startedAt;

  const readNext = async () => {
    const remaining = Math.max(1, policy.dataIdleTimeoutMs - (now() - lastDataAt));
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(Object.assign(
          new Error(
            `No stream data for ${Math.round(policy.dataIdleTimeoutMs / 1000)}s ` +
            `(last chunk ${chunksReceived}, ${text.length} chars received).`
          ),
          { name: 'AbortError' }
        ));
      }, remaining);
    });
    try {
      return await Promise.race([reader.read(), timeoutPromise]);
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    while (true) {
      if (signal?.aborted) {
        throw diagnosticError(buildDiagnostic({
          ...base,
          stage: 'read-stream',
          durationMs: now() - startedAt,
          extra: { [CANCELLED]: true },
          error: new Error('Recovery cancelled by the user.'),
        }));
      }
      const { done, value } = await readNext();
      if (done) break;
      bytesReceived += value?.byteLength || 0;
      buffer += decoder.decode(value, { stream: true });
      const { events, rest } = takeSseEvents(buffer);
      buffer = rest;

      for (const event of events) {
        if (sseEventName(event) === 'done') {
          finished = true;
          continue;
        }
        const raw = sseData(event);
        if (raw == null) continue;
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (parseErr) {
          throw diagnosticError(buildDiagnostic({
            ...base,
            stage: 'read-stream',
            status: response.status,
            durationMs: now() - startedAt,
            chunksReceived,
            bytesReceived,
            error: parseErr,
            extra: { rawChunk: truncate(raw, 500), streamedChars: text.length },
          }));
        }
        if (parsed && typeof parsed === 'object' && parsed.__done) {
          // The server's completion marker (see /api/chatstream): this reply is
          // finished, so the close that follows is expected and the text does
          // not need verifying against the saved copy.
          finished = true;
          continue;
        }
        if (parsed && typeof parsed === 'object' && parsed.__diagnostic) {
          // A structured failure published by /api/chat (LLM error, subscribe
          // failure) or by chatstream itself (timeout). Kept aside so the rest
          // of the reply already received is not thrown away, and so the
          // recovery planner can tell "the generation failed" from "the
          // transport failed".
          serverDiagnostic = buildDiagnostic({
            error: diagnosticError(parsed.__diagnostic),
            chunksReceived,
            bytesReceived,
            durationMs: now() - startedAt,
            ...base,
            extra: { serverReported: true },
          });
          continue;
        }
        if (parsed && typeof parsed === 'object') {
          throw diagnosticError(buildDiagnostic({
            ...base,
            stage: 'read-stream',
            status: response.status,
            durationMs: now() - startedAt,
            chunksReceived,
            bytesReceived,
            error: new Error('Unexpected non-text stream chunk.'),
            extra: { rawChunk: truncate(raw, 500), streamedChars: text.length },
          }));
        }
        const chunk = typeof parsed === 'string' ? parsed : String(parsed ?? '');
        text += chunk;
        chunksReceived += 1;
        lastDataAt = now();
        onText?.(text, { source: 'stream', chunksReceived });
      }
    }
    return { text, chunksReceived, bytesReceived, serverDiagnostic, finished, cancelled: false };
  } catch (error) {
    try { await reader.cancel(); } catch { /* already closed */ }
    throw error?.diagnostic ? error : diagnosticError(buildDiagnostic({
      ...base,
      stage: 'read-stream',
      status: response.status ?? null,
      durationMs: now() - startedAt,
      chunksReceived,
      bytesReceived,
      error,
      extra: { streamedChars: text.length },
    }));
  }
}

// ---------------------------------------------------------------------------
// Stages 1-3 and the saved-reply fallback
// ---------------------------------------------------------------------------

async function createConversation(spec, base, payload) {
  const startedAt = spec.now();
  const res = await spec.fetchImpl('/api/conversations', {
    method: 'POST',
    headers: spec.headers,
    body: JSON.stringify(payload),
  }, {
    timeoutMs: 30000,
    diagnostic: { ...base, stage: 'create-conversation', endpoint: '/api/conversations', method: 'POST' },
  });
  if (!res.ok) {
    const serverDetail = await readErrorBody(res);
    throw diagnosticError(buildDiagnostic({
      ...base,
      stage: 'create-conversation',
      endpoint: '/api/conversations',
      method: 'POST',
      status: res.status,
      statusText: res.statusText,
      serverDetail,
      serverRequestId: serverDetail?.requestId || res.headers?.get?.('x-request-id'),
      durationMs: spec.now() - startedAt,
      error: new Error(`Server returned status ${res.status}`),
    }));
  }
  return res;
}

async function postChat(spec, base) {
  const startedAt = spec.now();
  const payloadBytes = base.payloadBytes || 0;
  const res = await spec.fetchImpl('/api/chat', {
    method: 'POST',
    headers: spec.headers,
    body: spec.body,
  }, {
    // /api/chat returns as soon as the messages are saved; generation
    // continues in the background and arrives over the stream. Large pastes
    // get longer to upload (30s is plenty for small messages, tight for 1 MB+
    // on a slow connection — and a slow connection is exactly where a retry
    // has to happen rather than a timeout).
    timeoutMs: payloadBytes > 500000 ? 90000 : 30000,
    diagnostic: { ...base, stage: 'post-chat', endpoint: '/api/chat', method: 'POST' },
  });
  if (!res.ok) {
    const serverDetail = await readErrorBody(res);
    throw diagnosticError(buildDiagnostic({
      ...base,
      // An expired conversation the user replied into is a real 404 and is
      // recovered by creating it again below (stage named by the server).
      stage: serverDetail?.parsed?.stage || 'post-chat',
      endpoint: '/api/chat',
      method: 'POST',
      status: res.status,
      statusText: res.statusText,
      serverDetail,
      serverRequestId: serverDetail?.requestId || res.headers?.get?.('x-request-id'),
      durationMs: spec.now() - startedAt,
      error: new Error(`Server returned status ${res.status}`),
    }));
  }
  // The reply was generated with the model currently saved in Redis (the user
  // can change it at any time, including from another device), so that model —
  // not the tab's possibly stale one — belongs on this bot message.
  const chatResult = await res.json().catch(() => null);
  return { model: chatResult?.model || null };
}

async function openStream(spec, base) {
  const startedAt = spec.now();
  const res = await spec.fetchImpl(
    `/api/chatstream?id=${encodeURIComponent(spec.ids.botMsgId)}`,
    { headers: { ...spec.headers, Accept: 'text/event-stream' } },
    {
      timeoutMs: 30000,
      diagnostic: { ...base, stage: 'open-stream', endpoint: '/api/chatstream', method: 'GET' },
    }
  );
  if (!res.ok || !res.body) {
    const serverDetail = res.ok ? null : await readErrorBody(res);
    throw diagnosticError(buildDiagnostic({
      ...base,
      stage: serverDetail?.parsed?.stage || 'open-stream',
      endpoint: '/api/chatstream',
      method: 'GET',
      status: res.status,
      statusText: res.statusText,
      serverDetail,
      serverRequestId: serverDetail?.requestId || res.headers?.get?.('x-request-id'),
      durationMs: spec.now() - startedAt,
      error: new Error(
        res.body
          ? `Stream returned status ${res.status}`
          : `Stream returned status ${res.status} with no response body`
      ),
    }));
  }
  return res;
}

// GET /api/messages — the conversation as stored. Used twice: to find out
// whether an ambiguous POST actually landed (is the user message there?), and
// to read a finished reply when the stream cannot be opened or came back
// incomplete. Both are read-only and idempotent, which is what makes them safe
// to call before deciding whether to re-send.
async function fetchStoredMessages(spec, base) {
  const res = await spec.fetchImpl(
    `/api/messages?conversationId=${encodeURIComponent(spec.ids.conversationId)}`,
    { headers: spec.headers },
    {
      timeoutMs: 15000,
      diagnostic: { ...base, stage: 'verify-send', endpoint: '/api/messages', method: 'GET' },
    }
  );
  if (!res.ok) {
    const serverDetail = await readErrorBody(res);
    // 404 conversation_expired is a legitimate answer ("nothing was stored"),
    // not a failure of the verification itself.
    if (res.status === 404 && serverDetail?.error === 'conversation_expired') return [];
    throw diagnosticError(buildDiagnostic({
      ...base,
      stage: 'verify-send',
      endpoint: '/api/messages',
      method: 'GET',
      status: res.status,
      serverDetail,
      error: new Error(`Failed to load messages (${res.status})`),
    }));
  }
  const data = await res.json().catch(() => null);
  return Array.isArray(data) ? data : [];
}

// ---------------------------------------------------------------------------
// The pipeline
// ---------------------------------------------------------------------------

/**
 * Send a message and keep it alive until it either arrives or the policy says
 * to stop.
 *
 * @param {object} spec
 *   ids            { requestId, conversationId, userMsgId, botMsgId }
 *   context        { model, mode, payloadBytes, messageChars }
 *   body           JSON string for POST /api/chat
 *   headers        shared request headers (x-db-token, x-request-id, mode gate)
 *   conversation   payload for POST /api/conversations, or null when the chat exists
 *   onContent(text, meta)      streamed/recovered reply text, as it settles
 *   onRecovery(status|null)    retry status for the bubble (null = recovered)
 *   onDiagnostic(diag, meta)   every failed attempt, for the console/server log
 *   resumeOnly     watch a reply that is already generating: no POST at all
 *                  (used when a chat is opened while its reply is still coming)
 *   partialText    text the bubble already holds, for resumeOnly
 *   fetchImpl      timedFetch(url, options, { timeoutMs, diagnostic })
 *   connection     { isOnline(), waitUntilOnline({ timeoutMs, signal }) }
 *   signal         AbortSignal — user pressed Stop
 *   policy         overrides for lib/resilience.js RETRY_POLICY
 * @returns { ok, text, model, attempts, recovered, diagnostic, cancelled }
 */
export async function deliverSend(spec) {
  const policy = normalizePolicy(spec.policy);
  const now = spec.now || (() => Date.now());
  const sleep = spec.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const fetchImpl = spec.fetchImpl || timedFetch;
  const base = {
    requestId: spec.ids.requestId,
    conversationId: spec.ids.conversationId,
    botMsgId: spec.ids.botMsgId,
    userMsgId: spec.ids.userMsgId,
    model: spec.context?.model || null,
    mode: spec.context?.mode || null,
    payloadBytes: spec.context?.payloadBytes ?? null,
    messageChars: spec.context?.messageChars ?? null,
  };
  const resolved = { ...spec, now, sleep, fetchImpl, policy };

  const state = {
    attempt: 0,
    // A resumed view of a reply that is already generating (`resumeOnly`) never
    // POSTs: opening the stream is the whole job, and chatstream replays the
    // finished reply from `msgdone:<id>` if it completed while nobody watched.
    chatAccepted: spec.resumeOnly === true,
    // Consecutive failures to open the stream. Two of them and the endpoint
    // itself is the problem, so switch to reading the saved reply.
    streamOpenFailures: 0,
    model: spec.context?.model || null,
    // Cleared once the conversation exists, so a retry never re-POSTs it (the
    // server would answer 409/overwrite) — `resolved` above is a snapshot.
    conversation: spec.conversation || null,
    candidates: [],          // reply texts seen so far, best last
    text: spec.partialText || '',
    plan: null,
  };

  const reportText = (text, meta) => {
    state.text = text;
    spec.onContent?.(text, { attempt: state.attempt, ...meta });
  };

  const runAttempt = async (strategy) => {
    // 'unknown-send' — did the previous POST land? Ask before duplicating a
    // generation. This is the difference between a retry and a double reply.
    if (strategy === 'unknown-send') {
      const stored = await fetchStoredMessages(resolved, {
        ...base,
        stage: 'verify-send',
        endpoint: '/api/messages',
        method: 'GET',
      });
      const storedUser = stored.find((m) => m?.id === spec.ids.userMsgId);
      const storedReply = stored.find((m) => m?.id === spec.ids.botMsgId);
      // Generation finished while the tab was offline: take the stored reply
      // whole — no stream needed at all.
      if (storedReply?.content) {
        state.candidates.push({ text: storedReply.content, fromServer: true });
        return { text: storedReply.content, fromServer: true, done: true };
      }
      if (storedUser) {
        state.chatAccepted = true;
        strategy = 'resume-stream';
      } else {
        strategy = 're-send';
      }
    }

    if (strategy === 'poll-reply') {
      const deadline = now() + policy.replyWaitMs;
      while (now() < deadline) {
        if (spec.signal?.aborted) throw cancelledError(base, now);
        const stored = await fetchStoredMessages(resolved, {
          ...base,
          stage: 'poll-reply',
          endpoint: '/api/messages',
          method: 'GET',
        });
        const storedReply = stored.find((m) => m?.id === spec.ids.botMsgId);
        if (storedReply?.content) {
          state.candidates.push({ text: storedReply.content, fromServer: true });
          return { text: storedReply.content, fromServer: true, done: true };
        }
        await sleep(policy.replyPollMs);
      }
      throw diagnosticError(buildDiagnostic({
        ...base,
        stage: 'poll-reply',
        endpoint: '/api/messages',
        method: 'GET',
        error: new Error('The reply has not been saved yet — generation is still running or never started.'),
      }));
    }

    if (!state.chatAccepted) {
      if (state.conversation) {
        await createConversation(resolved, base, state.conversation);
        state.conversation = null;
      }
      const { model } = await postChat(resolved, base);
      if (model) state.model = model;
      state.chatAccepted = true;
    }

    let response;
    try {
      response = await openStream(resolved, base);
      state.streamOpenFailures = 0;
    } catch (error) {
      // Counted so two failed opens in a row switch the recovery to reading the
      // saved reply: if the endpoint itself is broken, re-opening it is a waste
      // of attempts while generation proceeds happily in the background.
      state.streamOpenFailures += 1;
      throw error;
    }

    // What the previous attempts delivered. The new connection does not know
    // about it, so every chunk it reports is merged against this prefix (see
    // mergeStreamText): a replay of the finished reply replaces it, the chunks
    // still to come are appended to it.
    const before = state.text;
    const outcome = await readStream(response, {
      base,
      policy,
      now,
      signal: spec.signal,
      onText: (attemptText, meta) => {
        reportText(before ? mergeStreamText(before, attemptText) : attemptText, meta);
      },
      text: '',
    });

    if (outcome.serverDiagnostic) {
      // The server itself reported this generation failed. Keep the partial
      // text as a candidate — a later attempt or the saved copy may beat it —
      // and throw so the planner runs (with serverReported set, which forces a
      // genuine re-POST rather than a replay of the same stored failure).
      if (outcome.text) state.candidates.push({ text: outcome.text });
      const diagnostic = buildDiagnostic({
        ...base,
        ...outcome.serverDiagnostic,
        chunksReceived: outcome.chunksReceived,
        bytesReceived: outcome.bytesReceived,
        extra: {
          ...(outcome.serverDiagnostic.extra || {}),
          serverReported: true,
          partialChars: outcome.text.length,
        },
      });
      const error = diagnosticError(diagnostic);
      error.serverReported = true;
      throw error;
    }

    const merged = before ? mergeStreamText(before, outcome.text) : outcome.text;
    if (merged) {
      state.candidates.push({ text: merged });
      reportText(merged, { source: 'stream', chunksReceived: outcome.chunksReceived });
    }

    // Did the server actually finish? A stream whose body simply ended, with no
    // completion marker and no error event, was cut short — a proxy idle timeout
    // or a platform limit closes it quietly, and accepting that as the whole
    // answer is how truncated replies used to reach the bubble looking complete.
    const cutShort = !outcome.finished && !outcome.serverDiagnostic;

    // Verify against the saved reply whenever the streamed text might not be the
    // whole thing: after a cut-short close, after any reconnect (chunks published
    // while the tab was away are gone and cannot be replayed by a live stream),
    // or when resuming. `/api/chat` saves the bot message only in onDone, so a
    // non-empty stored content is proof the reply is complete — and it also
    // covers an older deployment that never sends the marker.
    const needsVerify = cutShort || state.attempt > 1 || Boolean(before) || spec.resumeOnly;
    let savedCopy = null;
    if (needsVerify) {
      try {
        const stored = await fetchStoredMessages(resolved, {
          ...base,
          stage: 'verify-reply',
          endpoint: '/api/messages',
          method: 'GET',
        });
        const storedReply = stored.find((m) => m?.id === spec.ids.botMsgId);
        if (storedReply?.content) {
          savedCopy = storedReply.content;
          state.candidates.push({ text: storedReply.content, fromServer: true });
        }
      } catch {
        // A verification failure must not lose a reply we already streamed.
      }
    }

    if (cutShort && !savedCopy) {
      throw diagnosticError(buildDiagnostic({
        ...base,
        stage: 'read-stream',
        endpoint: '/api/chatstream',
        method: 'GET',
        chunksReceived: outcome.chunksReceived,
        bytesReceived: outcome.bytesReceived,
        error: new Error(
          `The stream closed after ${outcome.chunksReceived} chunks without completing the reply.`
        ),
        extra: { streamCutShort: 'yes — resumed; the reply had not been saved yet', streamedChars: merged.length },
      }));
    }

    return { text: merged || before, done: true };
  };

  while (true) {
    if (spec.signal?.aborted) {
      return finishCancelled(spec, state, base, now);
    }
    state.attempt += 1;
    const strategy = state.plan?.strategy
      || (state.attempt === 1 && !spec.resumeOnly ? 'send' : 'resume-stream');
    try {
      const outcome = await runAttempt(strategy);
      const best = pickBestText(state.candidates.length ? state.candidates : [{ text: outcome.text }]);
      const text = best.text || outcome.text || '';
      if (text) reportText(text, { source: best.fromServer ? 'server' : 'stream', final: true });
      return {
        ok: true,
        text,
        fromServer: best.fromServer,
        model: state.model,
        attempts: state.attempt,
        recovered: state.attempt > 1,
        diagnostic: null,
        cancelled: false,
      };
    } catch (error) {
      if (spec.signal?.aborted || error?.cancelled) {
        return finishCancelled(spec, state, base, now);
      }
      // Whatever arrived on this attempt is still the best view of the reply —
      // kept as a candidate so a later recovery (or the final report) can show
      // it instead of losing the text that did stream through.
      if (state.text) state.candidates.push({ text: state.text });

      const diagnostic = buildDiagnostic({
        ...base,
        ...(error?.diagnostic || {}),
        error: error?.diagnostic ? error : new Error(error?.message || 'Send failed'),
        stage: error?.diagnostic?.stage || strategy,
        durationMs: error?.diagnostic?.durationMs ?? null,
      });
      spec.onDiagnostic?.(diagnostic, { attempt: state.attempt });

      const online = spec.connection ? spec.connection.isOnline() !== false : true;
      const plan = planRecovery({
        diagnostic,
        attempt: state.attempt,
        chatAccepted: state.chatAccepted,
        streamOpenFailures: state.streamOpenFailures,
        serverReported: Boolean(error?.serverReported || diagnostic.extra?.serverReported),
        online,
        policy,
      });

      if (!plan) {
        return {
          ok: false,
          text: state.text,
          model: state.model,
          attempts: state.attempt,
          recovered: false,
          diagnostic,
          cancelled: false,
        };
      }

      spec.onRecovery?.({
        phase: plan.action === 'wait-online' ? 'waiting-online' : 'retrying',
        strategy: plan.strategy,
        attempt: plan.attempt,
        nextAttempt: plan.nextAttempt,
        total: plan.total,
        delayMs: plan.delayMs,
        kind: plan.kind,
        status: plan.status,
        stage: plan.stage,
        message: plan.message,
        at: now(),
        partialChars: state.text.length,
      });

      // Wait for connectivity first (bounded), then honour the backoff delay,
      // so a reconnect attempt never fires the instant the link flickers.
      if (plan.action === 'wait-online' && spec.connection) {
        const cameBack = await spec.connection.waitUntilOnline({
          timeoutMs: plan.waitMs,
          signal: spec.signal,
        });
        if (!cameBack && spec.signal?.aborted) {
          return finishCancelled(spec, state, base, now);
        }
        if (!cameBack) {
          const expired = buildDiagnostic({
            ...base,
            stage: diagnostic.stage,
            endpoint: diagnostic.endpoint,
            method: diagnostic.method,
            error: new Error('Still offline after the connection wait ended.'),
            extra: { offlineWaitMs: plan.waitMs },
          });
          return {
            ok: false,
            text: state.text,
            model: state.model,
            attempts: state.attempt,
            recovered: false,
            diagnostic: expired,
            cancelled: false,
          };
        }
      }
      if (plan.delayMs > 0) await waitOrAbort(sleep, plan.delayMs, spec.signal);
      if (spec.signal?.aborted) return finishCancelled(spec, state, base, now);
      if (plan.strategy === 're-send') {
        // The previous generation ended in a *server-reported* failure, and its
        // replay record (`msgdone:<id>`) now holds that failure: re-opening the
        // stream would replay the same error instead of producing anything new.
        // Clearing the flag makes the next attempt a genuine re-POST, which
        // starts a fresh generation (and overwrites the stale record — see the
        // DEL in app/api/chat/route.js).
        state.chatAccepted = false;
        state.streamOpenFailures = 0;
        // The text streamed by the failed generation is not a prefix of the new
        // one — it is a different answer. Drop it rather than concatenate two
        // replies into one bubble.
        state.text = '';
        state.candidates = [];
        spec.onContent?.('', { attempt: state.attempt, source: 'reset' });
      }
      state.plan = plan;
    }
  }
}

// Sleep that ends early when the user stops recovery, so pressing Stop does not
// have to wait out the backoff before the loop notices.
function waitOrAbort(sleep, ms, signal) {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => finish();
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(sleep(ms)).then(finish, finish);
  });
}

function cancelledError(base, now) {
  const error = diagnosticError(buildDiagnostic({
    ...base,
    stage: 'read-stream',
    error: new Error('Recovery cancelled by the user.'),
    extra: { [CANCELLED]: true },
  }));
  error.cancelled = true;
  return error;
}

function finishCancelled(spec, state, base, now) {
  const diagnostic = buildDiagnostic({
    ...base,
    stage: 'recovery',
    error: new Error('Recovery cancelled.'),
    extra: { [CANCELLED]: true },
  });
  spec.onRecovery?.(null);
  return {
    ok: false,
    text: state.text,
    model: state.model,
    attempts: state.attempt,
    recovered: false,
    diagnostic,
    cancelled: true,
  };
}

export { RETRY_POLICY };
