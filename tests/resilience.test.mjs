import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RETRY_POLICY,
  normalizePolicy,
  computeBackoffDelay,
  delayMultiplier,
  isRetryableFailure,
  isOfflineWording,
  planRecovery,
  describePlan,
  mergeStreamText,
  pickBestText,
  createConnectionMonitor,
} from '../lib/resilience.js';

const noJitter = { jitter: 0 };
const diag = (props) => ({ stage: 'unknown', kind: 'unknown', message: '', ...props });

test('RETRY_POLICY is bounded and sane', () => {
  assert.ok(RETRY_POLICY.maxAttempts >= 3 && RETRY_POLICY.maxAttempts <= 12);
  assert.ok(RETRY_POLICY.baseDelayMs <= RETRY_POLICY.maxDelayMs);
  assert.ok(RETRY_POLICY.replyPollMs <= RETRY_POLICY.replyWaitMs);
  const merged = normalizePolicy({ maxAttempts: 2 });
  assert.equal(merged.maxAttempts, 2);
  assert.equal(merged.baseDelayMs, RETRY_POLICY.baseDelayMs, 'overrides merge, not replace');
  assert.equal(normalizePolicy(null).maxAttempts, RETRY_POLICY.maxAttempts);
});

test('computeBackoffDelay grows exponentially and caps out', () => {
  assert.equal(computeBackoffDelay(1, noJitter), RETRY_POLICY.baseDelayMs);
  assert.equal(computeBackoffDelay(2, noJitter), RETRY_POLICY.baseDelayMs * 2);
  assert.equal(computeBackoffDelay(3, noJitter), RETRY_POLICY.baseDelayMs * 4);
  assert.equal(computeBackoffDelay(4, noJitter), RETRY_POLICY.baseDelayMs * 8);
  assert.equal(computeBackoffDelay(9, noJitter), RETRY_POLICY.maxDelayMs, 'never above the cap');
  assert.equal(computeBackoffDelay(0, noJitter), RETRY_POLICY.baseDelayMs);
});

test('jitter stays inside its band and is reproducible with an injected rand', () => {
  const lo = computeBackoffDelay(2, { jitter: 0.25 }, () => 0);
  const hi = computeBackoffDelay(2, { jitter: 0.25 }, () => 1);
  const mid = computeBackoffDelay(2, { jitter: 0.25 }, () => 0.5);
  assert.equal(mid, RETRY_POLICY.baseDelayMs * 2);
  assert.ok(lo < mid && hi > mid);
  assert.ok(Math.abs(lo - mid) / mid <= 0.26 && Math.abs(hi - mid) / mid <= 0.26);
});

test('redis_oom, 429 and 503 wait longer than a plain drop', () => {
  assert.equal(delayMultiplier({ kind: 'stream' }), 1);
  assert.equal(delayMultiplier({ kind: 'redis_oom' }), RETRY_POLICY.delayMultipliers.redis_oom);
  assert.equal(delayMultiplier({ status: 429 }), RETRY_POLICY.delayMultipliers[429]);
  const plan = planRecovery({
    diagnostic: diag({ kind: 'redis_oom', stage: 'open-stream', status: 500 }),
    attempt: 1,
    chatAccepted: true,
    rand: () => 0.5,
    policy: { ...noJitter },
  });
  assert.equal(plan.delayMs, RETRY_POLICY.baseDelayMs * RETRY_POLICY.delayMultipliers.redis_oom);
});

test('client-side rejections are never retried; transport failures always are', () => {
  for (const status of [400, 401, 403, 404, 409, 413, 422]) {
    assert.equal(isRetryableFailure(diag({ kind: 'http', status })), false, `HTTP ${status}`);
  }
  for (const kind of ['network', 'timeout', 'stream', 'http', 'redis_oom', 'parse', 'unknown']) {
    assert.equal(isRetryableFailure(diag({ kind, status: 500 })), true, kind);
  }
  assert.equal(isRetryableFailure(diag({ kind: 'cancelled', extra: { cancelled: true } })), false);
});

test('a Gemini failure only retries when it looks transient', () => {
  assert.equal(isRetryableFailure(diag({ kind: 'llm', status: 429 })), true);
  assert.equal(isRetryableFailure(diag({ kind: 'llm', status: 503 })), true);
  assert.equal(
    isRetryableFailure(diag({ kind: 'llm', message: 'API key not valid. Please pass a valid API key.' })),
    false
  );
  assert.equal(
    isRetryableFailure(diag({ kind: 'llm', message: '503 Model is overloaded, please retry.' })),
    true
  );
});

test('the strategy depends on how far the send got', () => {
  const base = { attempt: 1, policy: noJitter, rand: () => 0.5 };
  // Nothing reached the server: we cannot know whether the POST landed.
  assert.equal(
    planRecovery({ ...base, diagnostic: diag({ kind: 'network', stage: 'post-chat' }), chatAccepted: false })
      .strategy,
    'unknown-send'
  );
  // POST accepted, stream died mid-reply: only re-open the stream.
  assert.equal(
    planRecovery({ ...base, diagnostic: diag({ kind: 'stream', stage: 'read-stream' }), chatAccepted: true })
      .strategy,
    'resume-stream'
  );
  // The stream endpoint itself is broken: read the saved reply instead.
  assert.equal(
    planRecovery({
      ...base,
      diagnostic: diag({ kind: 'http', stage: 'open-stream', status: 500 }),
      chatAccepted: true,
      streamOpenFailures: RETRY_POLICY.streamOpenFailureCap,
    }).strategy,
    'poll-reply'
  );
  // The server reported the generation itself failed: a replay would show the
  // same error, so a fresh POST (new generation) is required.
  assert.equal(
    planRecovery({
      ...base,
      diagnostic: diag({ kind: 'llm', stage: 'llm', status: 429 }),
      chatAccepted: true,
      serverReported: true,
    }).strategy,
    're-send'
  );
});

test('offline waits for the connection instead of burning attempts', () => {
  const plan = planRecovery({
    diagnostic: diag({ kind: 'network', stage: 'post-chat', message: 'Failed to fetch' }),
    attempt: 2,
    chatAccepted: false,
    online: false,
    policy: noJitter,
    rand: () => 0.5,
  });
  assert.equal(plan.action, 'wait-online');
  assert.equal(plan.strategy, 'unknown-send');
  assert.equal(plan.waitMs, RETRY_POLICY.offlineWaitMs);
  assert.match(plan.message, /No connection/);
  assert.equal(isOfflineWording(diag({ message: 'net::ERR_INTERNET_DISCONNECTED' })), true);
  assert.equal(isOfflineWording(diag({ message: 'Stream returned status 500' })), false);
});

test('an offline-looking failure still keeps its backoff delay', () => {
  const plan = planRecovery({
    diagnostic: diag({ kind: 'network', stage: 'post-chat', message: 'Failed to fetch' }),
    attempt: 3,
    policy: { ...noJitter },
    rand: () => 0.5,
  });
  assert.equal(plan.action, 'wait-online');
  assert.equal(plan.delayMs, RETRY_POLICY.baseDelayMs * 4, 'navigator said online, so still back off');
});

test('recovery stops at the attempt cap', () => {
  assert.equal(
    planRecovery({
      diagnostic: diag({ kind: 'network', stage: 'post-chat' }),
      attempt: RETRY_POLICY.maxAttempts,
    }),
    null
  );
  assert.equal(planRecovery({ diagnostic: diag({ kind: 'http', status: 413 }), attempt: 1 }), null);
});

test('plan messages say what is happening without leaking internals', () => {
  const plan = planRecovery({
    diagnostic: diag({ kind: 'stream', stage: 'read-stream' }),
    attempt: 1,
    chatAccepted: true,
    policy: noJitter,
    rand: () => 0.5,
  });
  assert.match(plan.message, /Stream dropped — reconnecting \(attempt 2 of 6 in 1s\)/);
  assert.equal(plan.nextAttempt, 2);
  assert.match(describePlan({ strategy: 'poll-reply', attempt: 2, total: 6, delayMs: 2000 }), /reading the saved reply/);
});

test('mergeStreamText handles replay, duplicate tail and continuation', () => {
  assert.equal(mergeStreamText('', 'hello'), 'hello');
  assert.equal(mergeStreamText('hello', ''), 'hello');
  assert.equal(mergeStreamText('hello', 'hello'), 'hello');
  // chatstream replayed the whole reply on the new connection.
  assert.equal(mergeStreamText('hel', 'hello world'), 'hello world');
  // the same tail arrived twice.
  assert.equal(mergeStreamText('hello world', 'world'), 'hello world');
  // genuinely new chunks after a gap.
  assert.equal(mergeStreamText('hello', ' world'), 'hello world');
  assert.equal(mergeStreamText('a', 'b'), 'ab');
});

test('pickBestText prefers the server copy, then the longest', () => {
  assert.deepEqual(pickBestText([{ text: 'partial' }, { text: 'the full reply', fromServer: true }]),
    { text: 'the full reply', fromServer: true });
  assert.deepEqual(pickBestText([{ text: 'short' }, { text: 'longer text' }]),
    { text: 'longer text', fromServer: false });
  assert.deepEqual(pickBestText([]), { text: '', fromServer: false });
  assert.deepEqual(pickBestText(['abc', 'ab']), { text: 'abc', fromServer: false });
  // An empty server copy is not a result — generation had not finished.
  assert.deepEqual(pickBestText([{ text: 'streamed' }, { text: '', fromServer: true }]),
    { text: 'streamed', fromServer: false });
});

test('createConnectionMonitor reacts to online/offline events', async () => {
  const listeners = new Map();
  const target = {
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name) => listeners.delete(name),
  };
  let online = true;
  const monitor = createConnectionMonitor({ target, getOnline: () => online, pollMs: 5 });
  try {
    assert.equal(monitor.isOnline(), true);
    listeners.get('offline')();
    online = false;
    assert.equal(monitor.isOnline(), false);

    const seen = [];
    const unsubscribe = monitor.subscribe((value) => seen.push(value));
    const waiting = monitor.waitUntilOnline({ timeoutMs: 2000 });
    setTimeout(() => {
      online = true;
      listeners.get('online')();
    }, 20);
    assert.equal(await waiting, true);
    assert.deepEqual(seen, [true]);
    unsubscribe();
  } finally {
    monitor.dispose();
  }
});

test('waitUntilOnline gives up after its timeout and on abort', async () => {
  const target = { addEventListener() {}, removeEventListener() {} };
  const monitor = createConnectionMonitor({ target, getOnline: () => false, pollMs: 5 });
  try {
    assert.equal(await monitor.waitUntilOnline({ timeoutMs: 40 }), false);
    const controller = new AbortController();
    const pending = monitor.waitUntilOnline({ timeoutMs: 5000, signal: controller.signal });
    controller.abort();
    assert.equal(await pending, false);
  } finally {
    monitor.dispose();
  }
});

test('waitUntilOnline resolves immediately when already connected', async () => {
  const monitor = createConnectionMonitor({
    target: { addEventListener() {}, removeEventListener() {} },
    getOnline: () => true,
  });
  try {
    assert.equal(await monitor.waitUntilOnline({ timeoutMs: 10 }), true);
  } finally {
    monitor.dispose();
  }
});
