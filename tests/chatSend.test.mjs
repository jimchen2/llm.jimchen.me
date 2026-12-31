import test from 'node:test';
import assert from 'node:assert/strict';
import { deliverSend } from '../lib/chatSend.js';
import { buildDiagnostic, diagnosticError } from '../lib/diagnostics.js';
import { RETRY_POLICY } from '../lib/resilience.js';

// ---------------------------------------------------------------------------
// A scripted fake of the four endpoints a send touches, so the failure modes
// the user asked to simulate can be reproduced deterministically:
//
//   "send, then the internet is lost temporarily"  → chat: ['offline']
//   "send, then the stream broke"                  → streams: [{ break: true }]
//   "the stream never opens"                       → streams: [{ status: 500 }]
//   "the server itself failed the generation"      → streams: [{ diagnostic: … }]
//
// Requests consume their queue entry and fall back to the last one, so a test
// only describes what differs from a normal successful send. Virtual time is
// driven by the injected sleep(), which makes backoff and reply polling free.
// ---------------------------------------------------------------------------

const REPLY = 'Hello, world! This is the full reply.';

function encodeEvent(value) {
  return `data: ${typeof value === 'string' ? JSON.stringify(value) : JSON.stringify(value)}\n\n`;
}

function createWorld(options = {}) {
  const world = {
    t: 0,
    calls: [],
    // When a test scripts /api/messages rows they win; otherwise the POST below
    // installs the state a real server would have after accepting the turn.
    messagesExplicit: Boolean(options.messages),
    online: true,
    comesBackAt: null,
    conversation: ['ok'],
    chat: ['ok'],
    streams: [{ chunks: [REPLY] }],
    messages: [[]],
    model: 'gemini-2.5-flash',
    ...options,
  };

  // Consume one scripted entry per call; the last entry repeats, so a test only
  // has to describe the attempts it cares about.
  const index = {};
  const take = (queue, name) => {
    const i = index[name] || 0;
    const value = queue[Math.min(i, queue.length - 1)];
    if (i < queue.length - 1) index[name] = i + 1;
    return value;
  };
  const record = (key, extra = {}) => world.calls.push({ key, at: world.t, ...extra });
  const response = (status, body, opts = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: opts.statusText || '',
    headers: { get: (name) => (name.toLowerCase() === 'x-request-id' ? 'srv-1' : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
    ...opts,
  });

  const failure = (kind, diagnostic) => {
    const error = kind === 'offline'
      ? new TypeError('Failed to fetch')
      : kind === 'timeout'
        ? Object.assign(new Error('Timed out'), { name: 'AbortError' })
        : new Error(String(kind));
    throw diagnosticError(buildDiagnostic({ ...diagnostic, error, status: typeof kind === 'number' ? kind : null }));
  };

  const fetchImpl = async (url, options = {}, opts = {}) => {
    const method = options.method || 'GET';
    const path = url.split('?')[0];
    const key = `${method} ${path}`;
    record(key, { url, body: options.body, stage: opts?.diagnostic?.stage });

    if (key === 'POST /api/conversations') {
      const outcome = take(world.conversation, 'conversation');
      if (outcome === 'ok') {
        world.creates = (world.creates || 0) + 1;
        return response(200, { success: true });
      }
      failure(outcome, opts?.diagnostic || {});
    }

    if (key === 'POST /api/chat') {
      world.chatAttempts = (world.chatAttempts || 0) + 1;
      const outcome = take(world.chat, 'chat');
      if (outcome === 'ok') {
        // One generation per accepted POST — the number the retry policy must
        // never inflate, since two generations share one Redis channel.
        world.generations = (world.generations || 0) + 1;
        // The server stores both rows and starts generating.
        if (!world.messagesExplicit) {
          world.stored = [
            { id: 'user-1', role: 'user', content: 'the question', parent_id: null },
            { id: 'bot-1', role: 'assistant', content: '', parent_id: 'user-1' },
          ];
        }
        return response(200, { success: true, model: world.model });
      }
      if (typeof outcome === 'number') {
        throw diagnosticError(buildDiagnostic({
          ...(opts?.diagnostic || {}),
          status: outcome,
          serverDetail: { error: 'server_error', detail: `HTTP ${outcome}`, requestId: 'srv-1', raw: '' },
          error: new Error(`Server returned status ${outcome}`),
        }));
      }
      failure(outcome, opts?.diagnostic || {});
    }

    if (key === 'GET /api/chatstream') {
      world.streamAttempts = (world.streamAttempts || 0) + 1;
      const spec = take(world.streams, 'stream');
      if (typeof spec === 'number') {
        throw diagnosticError(buildDiagnostic({
          ...(opts?.diagnostic || {}),
          stage: 'open-stream',
          status: spec,
          error: new Error(`Stream returned status ${spec}`),
        }));
      }
      const events = [];
      for (const chunk of spec.chunks || []) events.push(encodeEvent(chunk));
      if (spec.done !== false && !spec.break) {
        // /api/chatstream closes a finished reply with this marker; a proxy that
        // cut the body short sends nothing, which is the case that must not be
        // mistaken for a complete answer.
        events.push('event: done\n\n');
      }
      if (spec.diagnostic) {
        events.push(`event: error\ndata: ${JSON.stringify({ __diagnostic: spec.diagnostic })}\n\n`);
      }
      // Pulled one frame at a time, so a broken stream really does deliver the
      // chunks queued before it dies — controller.error() would discard them.
      const frames = [': ready\n\n', ...events];
      const encoder2 = new TextEncoder();
      const body = new ReadableStream({
        pull(controller) {
          if (frames.length) {
            controller.enqueue(encoder2.encode(frames.shift()));
            return;
          }
          if (spec.break) {
            // The classic "HTTP stream lost": a proxy timeout, a network change,
            // a deployment restart — after the reply had partly arrived.
            controller.error(new TypeError('network error'));
            return;
          }
          controller.close();
        },
      });
      return { ...response(200, null), body };
    }

    if (key === 'GET /api/messages') {
      const rows = take(world.messages, 'messages');
      if (rows === 404) {
        // The real route's answer for a conversation the server has never
        // heard of — which is information ("nothing was stored"), not a
        // verification failure.
        return response(404, { error: 'conversation_expired', detail: 'conversation_expired', requestId: 'srv-1' });
      }
      if (typeof rows === 'number') {
        throw diagnosticError(buildDiagnostic({
          ...(opts?.diagnostic || {}),
          stage: 'verify-send',
          status: rows,
          error: new Error(`Failed to load messages (${rows})`),
        }));
      }
      return response(200, world.stored ?? rows);
    }

    throw new Error(`Unexpected request: ${key}`);
  };

  const connection = {
    isOnline: () => world.online,
    waitUntilOnline: async () => {
      if (world.online) return true;
      if (!world.comesBackAt) return false;
      world.t = Math.max(world.t, world.comesBackAt);
      world.online = true;
      return true;
    },
  };

  const spec = (overrides = {}) => ({
    ids: { requestId: 'chat-test-1', conversationId: 'conv-1', userMsgId: 'user-1', botMsgId: 'bot-1' },
    context: { model: world.model, mode: 'default', payloadBytes: 120, messageChars: 14 },
    headers: { 'x-db-token': 'token' },
    body: JSON.stringify({ messages: [] }),
    conversation: null,
    fetchImpl,
    connection,
    policy: { baseDelayMs: 1000, jitter: 0, maxDelayMs: 8000 },
    now: () => world.t,
    sleep: async (ms) => { world.t += ms; },
    ...overrides,
  });

  return { world, fetchImpl, connection, spec };
}

const keys = (world) => world.calls.map((c) => c.key);

// ---------------------------------------------------------------------------

test('a healthy send completes in one attempt and verifies nothing', async () => {
  const { world, spec } = createWorld();
  const result = await deliverSend(spec());

  assert.equal(result.ok, true);
  assert.equal(result.text, REPLY);
  assert.equal(result.attempts, 1);
  assert.equal(result.recovered, false);
  assert.equal(result.model, 'gemini-2.5-flash');
  assert.deepEqual(keys(world), ['POST /api/chat', 'GET /api/chatstream']);
  assert.equal(world.calls.find((c) => c.key === 'POST /api/chat').stage, 'post-chat');
});

test('a new conversation is created once and never re-created by a retry', async () => {
  const { world, spec } = createWorld({
    conversation: ['ok'],
    chat: ['offline', 'ok'],
    streams: [{ chunks: [REPLY] }],
    // The offline POST never landed: the user message is not stored.
    messages: [[]],
  });
  const result = await deliverSend(spec({ conversation: { id: 'conv-1', title: 'hi', mode: 'default' } }));

  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.deepEqual(
    keys(world),
    [
      'POST /api/conversations',
      'POST /api/chat',        // died in transit
      'GET /api/messages',     // did it land? no
      'POST /api/chat',        // re-send
      'GET /api/chatstream',
      'GET /api/messages',     // final verification after a retry
    ]
  );
});

// The scenario the user described: "send, then internet lost temporarily".
test('send, then the internet goes out mid-upload — resends when it returns', async () => {
  const { world, spec } = createWorld({
    chat: ['offline', 'ok'],
    streams: [{ chunks: [REPLY] }],
    messages: [[]],
  });
  world.online = false;
  world.comesBackAt = 12_000;

  const statuses = [];
  const result = await deliverSend(spec({ onRecovery: (s) => statuses.push(s) }));

  assert.equal(result.ok, true, 'the message recovered without a refresh');
  assert.equal(result.text, REPLY);
  assert.equal(result.attempts, 2);
  assert.equal(world.t >= 12_000, true, 'waited for the connection, then retried');
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].phase, 'waiting-online');
  assert.match(statuses[0].message, /No connection/);
  // Exactly one /api/chat reached the server: no duplicate generation.
  assert.equal(world.generations, 1, 'one generation, not two');
});

test('an offline wait that never ends fails with a clear diagnostic', async () => {
  const { world, spec } = createWorld({ chat: ['offline'], messages: [[]] });
  world.online = false;
  world.comesBackAt = null;

  const result = await deliverSend(spec());
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 1, 'no attempts are burned while offline');
  assert.match(result.diagnostic.message, /Still offline/);
  assert.deepEqual(keys(world), ['POST /api/chat']);
});

// The second scenario: "send, then the stream broke".
test('send, then the stream breaks mid-reply — resumes and keeps one copy', async () => {
  const { world, spec } = createWorld({
    streams: [
      { chunks: ['Hello, ', 'world'], break: true }, // died after two chunks
      { chunks: [REPLY] },                            // reconnect replays the reply
    ],
    messages: [[{ id: 'bot-1', role: 'assistant', content: REPLY }]],
  });

  const texts = [];
  const statuses = [];
  const result = await deliverSend(spec({
    onContent: (text) => texts.push(text),
    onRecovery: (s) => statuses.push(s),
  }));

  assert.equal(result.ok, true);
  assert.equal(result.recovered, true);
  assert.equal(result.text, REPLY, 'no duplicated prefix');
  assert.equal(world.generations, 1, 'never re-POSTs an accepted send');
  assert.equal(keys(world).filter((k) => k === 'GET /api/chatstream').length, 2);
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].phase, 'retrying');
  assert.equal(statuses[0].strategy, 'resume-stream');
  assert.match(statuses[0].message, /Stream dropped/);
  // The partial text stayed visible while recovering, then settled on the full reply.
  assert.deepEqual(texts.slice(0, 2), ['Hello, ', 'Hello, world']);
});

test('a resumed stream that misses chunks is repaired from the saved reply', async () => {
  const { world, spec } = createWorld({
    streams: [
      { chunks: ['Once upon'], break: true },
      { chunks: [' a time'], break: true },    // only part of the tail came through
      { chunks: [] },                          // the third connection sees it finish
    ],
    // The authoritative copy the server wrote when generation finished — longer
    // and different from anything this browser managed to receive.
    messages: [[{ id: 'bot-1', role: 'assistant', content: 'Once upon a time, in a short reply.' }]],
  });

  const result = await deliverSend(spec({ policy: { maxAttempts: 6, baseDelayMs: 100, jitter: 0 } }));
  assert.equal(result.ok, true);
  assert.equal(result.text, 'Once upon a time, in a short reply.');
  assert.equal(result.fromServer, true, 'the saved copy wins over a holey stream');
});

test('a mid-reply gap with no saved copy still keeps what arrived', async () => {
  const { world, spec } = createWorld({
    streams: [
      { chunks: ['Once upon'], break: true },
      { chunks: [' a time.'], break: true },
      { chunks: [] },
    ],
    messages: [[{ id: 'bot-1', role: 'assistant', content: '' }]],
  });
  const result = await deliverSend(spec({ policy: { maxAttempts: 6, baseDelayMs: 100, jitter: 0 } }));
  assert.equal(result.ok, true);
  assert.equal(result.text, 'Once upon a time.');
  assert.equal(result.fromServer, false);
});

test('a POST that landed while the response was lost is not re-sent', async () => {
  const { world, spec } = createWorld({
    chat: ['offline', 'ok'],
    // The server did store the turn and generation finished while offline.
    messages: [[
      { id: 'user-1', role: 'user', content: 'the question' },
      { id: 'bot-1', role: 'assistant', content: REPLY },
    ]],
  });
  world.online = true;

  const result = await deliverSend(spec());
  assert.equal(result.ok, true);
  assert.equal(result.text, REPLY);
  assert.deepEqual(keys(world), ['POST /api/chat', 'GET /api/messages'],
    'the saved reply was read instead of generating a second one');
});

test('stream endpoint down: falls back to reading the saved reply', async () => {
  const { world, spec } = createWorld({
    streams: [500, 500, { chunks: [REPLY] }],
    messages: [[{ id: 'bot-1', role: 'assistant', content: REPLY }]],
  });
  const statuses = [];
  const result = await deliverSend(spec({
    policy: { baseDelayMs: 100, jitter: 0, streamOpenFailureCap: 2 },
    onRecovery: (s) => statuses.push(s),
  }));

  assert.equal(result.ok, true);
  assert.equal(result.text, REPLY);
  assert.equal(result.fromServer, true);
  assert.equal(statuses.some((s) => s.strategy === 'poll-reply'), true,
    `strategies: ${statuses.map((s) => s.strategy).join(',')}`);
});

test('poll-reply waits for generation to finish before returning', async () => {
  const { world, spec } = createWorld({
    streams: [500, 500],
    // First two reads: still generating. Afterwards: the finished reply.
    messages: [[{ id: 'bot-1', content: '' }], [{ id: 'bot-1', content: '' }], [{ id: 'bot-1', content: REPLY }]],
  });
  const result = await deliverSend(spec({
    policy: { baseDelayMs: 100, jitter: 0, streamOpenFailureCap: 2, replyPollMs: 2000, replyWaitMs: 20000 },
  }));
  assert.equal(result.ok, true);
  assert.equal(result.text, REPLY);
  assert.equal(result.fromServer, true);
});

test('a server-reported generation failure forces a fresh generation', async () => {
  const { world, spec } = createWorld({
    streams: [
      { chunks: ['Partial…'], diagnostic: buildDiagnostic({
        stage: 'llm',
        endpoint: '/api/chat',
        method: 'POST',
        status: 429,
        error: new Error('Resource exhausted. Please try again later.'),
      }) },
      { chunks: [REPLY] },   // the retried generation
    ],
    messages: [[{ id: 'bot-1', role: 'assistant', content: '' }], [{ id: 'bot-1', role: 'assistant', content: REPLY }]],
  });
  const statuses = [];
  const result = await deliverSend(spec({ onRecovery: (s) => statuses.push(s) }));

  assert.equal(result.ok, true);
  assert.equal(result.text, REPLY);
  assert.equal(world.generations, 2,
    'a re-POST is what regenerates; replaying the stream would return the same error');
  assert.equal(statuses[0].strategy, 're-send');
});

test('permanent failures give up after the attempt cap and keep diagnostics', async () => {
  const { world, spec } = createWorld({ chat: ['offline'] });
  const diagnostics = [];
  const statuses = [];
  const result = await deliverSend(spec({
    policy: { maxAttempts: 3, baseDelayMs: 100, jitter: 0 },
    onDiagnostic: (d) => diagnostics.push(d),
    onRecovery: (s) => statuses.push(s),
  }));

  assert.equal(result.ok, false);
  assert.equal(result.attempts, 3);
  assert.equal(result.diagnostic.stage, 'post-chat');
  assert.equal(result.diagnostic.kind, 'network');
  assert.equal(diagnostics.length, 3, 'every attempt is reported, not just the last');
  assert.equal(statuses.length, 2, 'the last failure has no retry after it');
  // Backoff actually grew between attempts (1s, 2s) instead of hammering.
  assert.deepEqual(world.calls.map((c) => c.key), [
    'POST /api/chat', 'GET /api/messages',
    'POST /api/chat', 'GET /api/messages',
    'POST /api/chat',
  ]);
});

test('non-retryable failures surface immediately', async () => {
  for (const [status, label] of [[413, 'payload too large'], [401, 'wrong password'], [409, 'chat full']]) {
    const { world, spec } = createWorld({ chat: [status] });
    const result = await deliverSend(spec());
    assert.equal(result.ok, false, label);
    assert.equal(result.attempts, 1, label);
    assert.equal(result.diagnostic.status, status, label);
    assert.deepEqual(keys(world), ['POST /api/chat'], label);
  }
});

test('Stop cancels recovery and reports it as cancelled, not failed', async () => {
  const { world, spec } = createWorld({ chat: ['offline', 'offline', 'offline'], messages: [[]] });
  const controller = new AbortController();
  let attemptsSeen = 0;
  const result = await deliverSend(spec({
    signal: controller.signal,
    policy: { maxAttempts: 9, baseDelayMs: 100, jitter: 0 },
    sleep: async (ms) => {
      world.t += ms;
      attemptsSeen += 1;
      if (attemptsSeen === 2) controller.abort();
    },
  }));
  assert.equal(result.cancelled, true);
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 2, 'stopped as soon as the user asked');
});

test('the conversation creation failure is retryable and recoverable', async () => {
  const { world, spec } = createWorld({
    conversation: ['offline', 'ok'],
    chat: ['ok'],
    messages: [[]],
  });
  const result = await deliverSend(spec({
    conversation: { id: 'conv-1', title: 'hi', mode: 'default' },
    policy: { baseDelayMs: 100, jitter: 0 },
  }));
  assert.equal(result.ok, true);
  assert.equal(world.creates, 1, 'a conversation that was created is not created again');
});

test('a 404 from /api/messages means nothing was stored, not a broken verification', async () => {
  const { world, spec } = createWorld({
    chat: ['offline', 'ok'],
    messages: [404],
  });
  const result = await deliverSend(spec({ policy: { baseDelayMs: 100, jitter: 0 } }));
  assert.equal(result.ok, true);
  assert.equal(result.text, REPLY);
  assert.equal(keys(world).filter((k) => k === 'POST /api/chat').length, 2);
});

test('SSE helpers: comment frames carry no data and events split on blank lines', async () => {
  const { takeSseEvents, sseData, sseEventName } = await import('../lib/chatSend.js');
  assert.equal(sseEventName('event: done'), 'done');
  assert.equal(sseEventName('data: "hi"'), null);
  const { events, rest } = takeSseEvents(': ready\n\ndata: "a"\n\ndata: "b"\n\ndata: "tr');
  assert.equal(rest, 'data: "tr');
  assert.deepEqual(events, [': ready', 'data: "a"', 'data: "b"']);
  assert.equal(sseData(': ping'), null);
  assert.equal(sseData('event: error\ndata: {"__diagnostic":1}'), '{"__diagnostic":1}');
  assert.equal(sseData('event: done'), null, 'the completion marker has no payload');
});

test('heartbeat-only streams are abandoned by the idle timeout', async () => {
  const encoder = new TextEncoder();
  const { world, spec } = createWorld();
  const wedgedBody = () => new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(': ping\n\n'));
      // never closes, never sends data — a wedged generator
    },
  });
  const result = await deliverSend(spec({
    fetchImpl: async () => ({
      ok: true, status: 200, statusText: '', headers: { get: () => null },
      json: async () => ({ model: 'gemini-2.5-flash' }), text: async () => '', body: wedgedBody(),
    }),
    policy: { baseDelayMs: 100, jitter: 0, dataIdleTimeoutMs: 500, maxAttempts: 2 },
  }));
  assert.equal(result.ok, false);
  assert.equal(result.diagnostic.kind, 'timeout');
  assert.match(result.diagnostic.message, /No stream data/);
  assert.equal(result.attempts, 2);
  assert.ok(world.t >= 250, 'the wait between attempts went through the injected sleep');
});

test('malformed stream chunks are reported instead of silently dropped', async () => {
  const encoder = new TextEncoder();
  const { spec } = createWorld();
  const badBody = () => new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {not json\n\n'));
      controller.close();
    },
  });
  const result = await deliverSend(spec({
    fetchImpl: async () => ({
      ok: true, status: 200, statusText: '', headers: { get: () => null },
      json: async () => ({ model: 'gemini-2.5-flash' }), text: async () => '', body: badBody(),
    }),
    policy: { baseDelayMs: 50, jitter: 0, maxAttempts: 1 },
  }));
  assert.equal(result.ok, false);
  assert.equal(result.diagnostic.stage, 'read-stream');
  assert.match(result.diagnostic.message, /JSON|json|Unexpected|parse|token/i);
});

// Opening a chat whose reply is still being generated (a refresh, a second tab)
// must fill that bubble in on its own — no POST, and no reload either.
test('resuming a reply that is already finished streams it without a POST', async () => {
  const { world, spec } = createWorld({
    streams: [{ chunks: [REPLY] }],
    messages: [[{ id: 'bot-1', role: 'assistant', content: REPLY }]],
  });
  const result = await deliverSend(spec({ resumeOnly: true }));

  assert.equal(result.ok, true);
  assert.equal(result.text, REPLY);
  assert.equal(result.attempts, 1);
  assert.deepEqual(keys(world), ['GET /api/chatstream', 'GET /api/messages']);
});

test('resuming a reply still generating follows it to the end', async () => {
  const { world, spec } = createWorld({
    streams: [
      { chunks: ['Half a ', 'reply'], break: true },   // the connection drops again
      { chunks: ['Half a reply, completed.'] },        // and is picked up
    ],
    messages: [[{ id: 'bot-1', role: 'assistant', content: 'Half a reply, completed.' }]],
  });
  const result = await deliverSend(spec({ resumeOnly: true, policy: { baseDelayMs: 100, jitter: 0 } }));

  assert.equal(result.ok, true);
  assert.equal(result.text, 'Half a reply, completed.');
  assert.equal(keys(world).filter((k) => k === 'POST /api/chat').length, 0, 'a resume never re-sends');
  assert.equal(keys(world).filter((k) => k === 'GET /api/chatstream').length, 2);
});

test('a reply that never arrives stops after its own shorter cap', async () => {
  // Both connections close quietly with nothing saved — a generation that died
  // with its server instance. Recovery tries twice and then reports it.
  const { world, spec } = createWorld({
    streams: [{ chunks: [], done: false }],
    messages: [[{ id: 'bot-1', role: 'assistant', content: '' }]],
  });
  const result = await deliverSend(spec({
    resumeOnly: true,
    policy: { maxAttempts: 2, baseDelayMs: 100, jitter: 0, dataIdleTimeoutMs: 60 },
  }));
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 2);
  assert.equal(result.text, '');
});

test('a stream that closes quietly mid-reply is recognised as truncated', async () => {
  const { world, spec } = createWorld({
    // No completion marker and nothing saved yet: the reply is still running.
    streams: [{ chunks: ['Only the first half'], done: false, break: false }, { chunks: [REPLY] }],
    messages: [[{ id: 'bot-1', role: 'assistant', content: '' }], [{ id: 'bot-1', role: 'assistant', content: REPLY }]],
  });
  const statuses = [];
  const result = await deliverSend(spec({ onRecovery: (s) => statuses.push(s) }));

  assert.equal(result.ok, true);
  assert.equal(result.text, REPLY, 'the quiet close was not accepted as a finished reply');
  assert.equal(statuses[0].strategy, 'resume-stream');
});

test('the policy defaults are exported for the UI copy', () => {
  assert.ok(RETRY_POLICY.maxAttempts >= 3);
  assert.equal(typeof deliverSend, 'function');
});
