import { redis, redisSubscriber } from '@/lib/redis';
import { subscribeRetryDelayMs } from '@/lib/redisPipeline';
import {
  buildDiagnostic,
  logDiagnostic,
  resolveRequestId,
  serverErrorBody,
} from '@/lib/diagnostics';

export const dynamic = 'force-dynamic';

// The LLM call times out at 180s (lib/llm.js); a stream gets generous slack
// past that, then fails loudly with a diagnostic instead of hanging until
// the platform kills it with an opaque 500/504.
const STREAM_TIMEOUT_MS = 300_000;
const HEARTBEAT_MS = 15_000;
// How often to check for a finished reply whose [DONE] was published before
// this client subscribed (fast LLM errors especially — they can complete in
// tens of ms, before the browser has even opened this stream). Without this
// the client waits on a stream that will never send [DONE] again.
const DONE_POLL_MS = 2_000;

export async function GET(req) {
  const requestId = resolveRequestId(
    req.headers.get('x-request-id') || req.headers.get('x-client-request-id'),
    'stream'
  );
  const headers = {
    'x-request-id': requestId,
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  };
  const id = req.nextUrl.searchParams.get('id');
  if (!id) {
    const err = new Error('Missing message ID (?id=… is required).');
    logDiagnostic(
      buildDiagnostic({ stage: 'open-stream', endpoint: '/api/chatstream', method: 'GET', status: 400, requestId, serverRequestId: requestId, error: err }),
      { level: 'warn' }
    );
    return new Response(JSON.stringify(serverErrorBody({ requestId, stage: 'open-stream', errorCode: 'missing_message_id', error: err, status: 400 })), { status: 400, headers: { ...headers, 'Content-Type': 'application/json' } });
  }

  const encoder = new TextEncoder();
  const targetChannel = `msg:${id}:channel`;
  const startedAt = Date.now();
  let closed = false;
  let subscribed = false;
  let heartbeatTimer = null;
  let timeoutTimer = null;
  let donePollTimer = null;
  let subscribeRetryTimer = null;
  let subscribeAttempts = 0;
  let lastSubscribeError = null;
  let subscribeFailureLogged = false;
  // Has any reply chunk actually reached this client? Decides whether a
  // replayed finished reply should be sent in full (nothing seen yet) or
  // only its diagnostic (chunks already streamed live — resending the full
  // content would duplicate the reply in the bubble).
  let dataSeen = false;
  let replayed = false;

  let streamController = null;

  // Completion marker. Without it the client cannot tell a reply that finished
  // from a connection that a proxy, a platform timeout or a network change
  // closed quietly: both look like a clean end of the response body, so a
  // truncated reply used to be accepted as the whole answer. lib/chatSend.js
  // treats a stream that ended without this event as dropped and resumes it.
  // The frame carries no `data:` on purpose: the client deployed before this
  // change throws on an unexpected JSON object in the stream, and it ignores an
  // event with no payload. A tab that survives a deployment therefore keeps
  // working, it just cannot tell a quiet close from a finished reply.
  const sendDoneEvent = () => {
    try {
      streamController?.enqueue(encoder.encode('event: done\n\n'));
    } catch {
      /* stream already gone */
    }
  };

  const sendDiagnosticEvent = (diagnostic) => {
    try {
      streamController?.enqueue(
        encoder.encode(`event: error\ndata: ${JSON.stringify({ __diagnostic: diagnostic })}\n\n`)
      );
    } catch {
      /* stream already gone */
    }
  };

  const handler = (incomingChannel, message) => {
    if (closed || incomingChannel !== targetChannel) return;

    if (message === '[DONE]') {
      sendDoneEvent();
      cleanup();
      return;
    }

    // The data from redis is already JSON stringified (a text chunk, or a
    // { __diagnostic } object published by /api/chat on LLM failure).
    dataSeen = true;
    try {
      streamController.enqueue(encoder.encode(`data: ${message}\n\n`));
    } catch {
      cleanup();
    }
  };

  // /api/chat writes `msgdone:<id>` = { content, diagnostic } right before
  // publishing [DONE]. If that publish already happened before we
  // subscribed, replay from the record instead of hanging: full content
  // when this client saw nothing, diagnostic-only when chunks already
  // streamed. Polled because the record can also appear while we wait.
  const checkDone = async () => {
    if (closed || replayed) return;
    let raw = null;
    try {
      raw = await redis.get(`msgdone:${id}`);
    } catch {
      return; // Redis hiccup: the live subscription / timeout still applies.
    }
    if (!raw || closed || replayed) return;
    let record = null;
    try {
      record = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      return;
    }
    if (!record || typeof record !== 'object') return;
    // Re-check after the await: a live chunk may have landed meanwhile.
    replayed = true;
    try {
      if (!dataSeen && typeof record.content === 'string' && record.content) {
        streamController?.enqueue(encoder.encode(`data: ${JSON.stringify(record.content)}\n\n`));
      }
      if (record.diagnostic) {
        sendDiagnosticEvent(record.diagnostic);
      } else {
        sendDoneEvent();
      }
    } catch {
      /* stream already gone */
    }
    cleanup();
  };

  const onAbort = () => {
    cleanup();
    console.log(`Stream for ${id} aborted.`);
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (donePollTimer) clearInterval(donePollTimer);
    if (subscribeRetryTimer) clearTimeout(subscribeRetryTimer);
    req.signal.removeEventListener('abort', onAbort);
    redisSubscriber.removeListener('message', handler);
    if (subscribed) {
      subscribed = false;
      Promise.resolve(redisSubscriber.unsubscribe(targetChannel)).catch(() => {});
    }
    try {
      streamController?.close();
    } catch {
      // Stream may already be closed or errored by the client
    }
  };

  // Subscribe with retry instead of failing the stream on the first error.
  // A full Redis rejects SUBSCRIBE with "OOM command not allowed when used
  // memory > 'maxmemory'" in ~2ms — long before the LLM (started by the
  // matching POST /api/chat) has produced anything — and the old code sent
  // that as a terminal 500 diagnostic and closed the stream. But generation
  // is still running and checkDone() polls the replay record (a GET, which
  // OOM does not reject) every DONE_POLL_MS regardless of subscription
  // state, so keeping the stream open — retrying the subscribe with
  // backoff, heartbeat running — lets a transient rejection (memory freed
  // by an expiring/evicted key, a Redis restart finishing) recover into a
  // normal reply instead of forcing the user to resend. Only the overall
  // stream timeout below gives up, and its diagnostic then names the last
  // subscribe error.
  const handleSubscribeError = (err) => {
    if (closed) return;
    lastSubscribeError = err;
    subscribeAttempts += 1;
    if (!subscribeFailureLogged) {
      subscribeFailureLogged = true;
      const diagnostic = buildDiagnostic({
        stage: 'open-stream',
        endpoint: '/api/chatstream',
        method: 'GET',
        status: 500,
        requestId,
        serverRequestId: requestId,
        botMsgId: id,
        durationMs: Date.now() - startedAt,
        error: err,
        extra: { subscribingRetry: 'yes — stream kept open; subscribe retries with backoff and the replay-record poll continues' },
      });
      logDiagnostic(diagnostic, { level: 'warn' });
      console.error(`Error subscribing to Redis channel ${targetChannel} (retrying)`, err);
    }
    subscribeRetryTimer = setTimeout(() => {
      subscribeRetryTimer = null;
      trySubscribe();
    }, subscribeRetryDelayMs(subscribeAttempts));
  };

  const trySubscribe = () => {
    if (closed || subscribed) return;
    // ioredis invokes the callback with any error; the returned promise
    // (and the in-memory test store, whose subscribe rejects without ever
    // calling back) can also reject. The settled flag collapses both into
    // one outcome per attempt.
    let settled = false;
    const onSubscribe = (err) => {
      if (settled) return;
      settled = true;
      if (err) {
        handleSubscribeError(err);
        return;
      }
      subscribed = true;
      subscribeAttempts = 0;
      lastSubscribeError = null;
      if (closed) {
        Promise.resolve(redisSubscriber.unsubscribe(targetChannel)).catch(() => {});
        return;
      }
      // The reply may already be finished (record written, [DONE] missed).
      checkDone().catch(() => {});
    };
    try {
      Promise.resolve(redisSubscriber.subscribe(targetChannel, onSubscribe)).catch(onSubscribe);
    } catch (err) {
      onSubscribe(err);
    }
  };

  const stream = new ReadableStream({
    start(controller) {
      streamController = controller;

      // Handle client disconnect
      req.signal.addEventListener('abort', onAbort, { once: true });

      // Comment frames keep proxies/platforms from closing an idle stream
      // and prove liveness to the client's idle-timeout logic.
      try {
        controller.enqueue(encoder.encode(': ready\n\n'));
      } catch {
        /* client already gone */
      }
      heartbeatTimer = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(': ping\n\n'));
        } catch {
          cleanup();
        }
      }, HEARTBEAT_MS);

      donePollTimer = setInterval(() => {
        checkDone().catch(() => {});
      }, DONE_POLL_MS);

      timeoutTimer = setTimeout(() => {
        if (closed) return;
        // If we never got subscribed, name that (e.g. Redis OOM) instead of
        // a bare timeout — classifyFailure turns the OOM wording into the
        // redis_oom kind/hint either way, but the message keeps the cause.
        const error = lastSubscribeError
          ? new Error(
              `Stream timed out after ${Math.round(STREAM_TIMEOUT_MS / 1000)}s with no [DONE]; ` +
              `never subscribed to Redis channel ${targetChannel}: ${lastSubscribeError?.message || lastSubscribeError}`
            )
          : new Error(`Stream timed out after ${Math.round(STREAM_TIMEOUT_MS / 1000)}s with no [DONE].`);
        const diagnostic = buildDiagnostic({
          stage: lastSubscribeError ? 'open-stream' : 'read-stream',
          endpoint: '/api/chatstream',
          method: 'GET',
          status: lastSubscribeError ? 500 : null,
          requestId,
          serverRequestId: requestId,
          botMsgId: id,
          durationMs: Date.now() - startedAt,
          error,
        });
        logDiagnostic(diagnostic);
        sendDiagnosticEvent(diagnostic);
        cleanup();
      }, STREAM_TIMEOUT_MS);

      redisSubscriber.on('message', handler);
      // Check the replay record immediately too: it does not depend on the
      // subscription succeeding, so a fast-finished (or subscribe-rejected)
      // reply is delivered by the poll even before/without a subscription.
      checkDone().catch(() => {});
      trySubscribe();
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, { headers });
}
