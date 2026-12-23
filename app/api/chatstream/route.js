import { redis, redisSubscriber } from '@/lib/redis';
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
  // Has any reply chunk actually reached this client? Decides whether a
  // replayed finished reply should be sent in full (nothing seen yet) or
  // only its diagnostic (chunks already streamed live — resending the full
  // content would duplicate the reply in the bubble).
  let dataSeen = false;
  let replayed = false;

  let streamController = null;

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
        const diagnostic = buildDiagnostic({
          stage: 'read-stream',
          endpoint: '/api/chatstream',
          method: 'GET',
          status: null,
          requestId,
          serverRequestId: requestId,
          botMsgId: id,
          durationMs: Date.now() - startedAt,
          error: new Error(`Stream timed out after ${Math.round(STREAM_TIMEOUT_MS / 1000)}s with no [DONE].`),
        });
        logDiagnostic(diagnostic);
        sendDiagnosticEvent(diagnostic);
        cleanup();
      }, STREAM_TIMEOUT_MS);

      redisSubscriber.on('message', handler);
      redisSubscriber.subscribe(targetChannel, (err) => {
        if (err) {
          // Used to be controller.error(err): the client only saw a generic
          // connection failure with no status or reason. Send the structured
          // diagnostic as an SSE error event instead.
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
          });
          logDiagnostic(diagnostic);
          console.error(`Error subscribing to Redis channel ${targetChannel}`, err);
          sendDiagnosticEvent(diagnostic);
          cleanup();
          return;
        }
        subscribed = true;
        if (closed) {
          Promise.resolve(redisSubscriber.unsubscribe(targetChannel)).catch(() => {});
          return;
        }
        // The reply may already be finished (record written, [DONE] missed).
        checkDone().catch(() => {});
      });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, { headers });
}
