import { redisSubscriber } from '@/lib/redis';

export const dynamic = 'force-dynamic';

export async function GET(req) {
  const id = req.nextUrl.searchParams.get('id');
  if (!id) return new Response('Missing message ID', { status: 400 });

  const encoder = new TextEncoder();
  const targetChannel = `msg:${id}:channel`;
  let closed = false;
  let subscribed = false;

  const handler = (incomingChannel, message) => {
    if (closed || incomingChannel !== targetChannel) return;

    if (message === '[DONE]') {
      cleanup();
      return;
    }

    // The data from redis is already JSON stringified
    try {
      streamController.enqueue(encoder.encode(`data: ${message}\n\n`));
    } catch {
      cleanup();
    }
  };

  let streamController = null;

  const onAbort = () => {
    cleanup();
    console.log(`Stream for ${id} aborted.`);
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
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

      redisSubscriber.on('message', handler);
      redisSubscriber.subscribe(targetChannel, (err) => {
        if (err) {
          console.error(`Error subscribing to Redis channel ${targetChannel}`, err);
          if (!closed) {
            closed = true;
            req.signal.removeEventListener('abort', onAbort);
            redisSubscriber.removeListener('message', handler);
            try {
              controller.error(err);
            } catch {
              // ignore
            }
          }
          return;
        }
        subscribed = true;
        if (closed) {
          Promise.resolve(redisSubscriber.unsubscribe(targetChannel)).catch(() => {});
        }
      });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    },
  });
}
