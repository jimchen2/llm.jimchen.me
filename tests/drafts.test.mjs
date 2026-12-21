import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DRAFT_KEY,
  DRAFT_STORAGE_KEY,
  MAX_DRAFT_LENGTH,
  buildDraftEnvelope,
  parseStoredDraft,
  serializeDraft,
  reconcileDrafts,
  normalizeDraft,
  readDraft,
  readDraftEnvelope,
  writeDraft,
  adoptDraft,
  syncDraftToServer,
  flushPendingDraftSync,
  fetchServerDraft,
  notifyDraftsChanged,
  draftPreview,
  DRAFT_CHANGED_EVENT,
} from '../lib/drafts.js';
import { createMemoryRedis } from '../lib/memoryStore.js';

// A minimal localStorage stand-in: same API surface the draft store uses.
function fakeStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key: (index) => [...map.keys()][index] ?? null,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

// Install a window with the fake store, capture dispatched events and
// stubbed fetch calls, and run `run` against them.
function withWindow(run) {
  const events = [];
  const calls = [];
  const previous = globalThis.window;
  const previousFetch = globalThis.fetch;
  globalThis.window = {
    localStorage: fakeStorage(),
    dispatchEvent: (event) => events.push(event.type),
  };
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    return {
      ok: true,
      json: async () => ({ draft: 'from server', updatedAt: 5000 }),
    };
  };
  try {
    return run(events, globalThis.window.localStorage, calls);
  } finally {
    flushPendingDraftSync();
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
    globalThis.fetch = previousFetch;
  }
}

test('normalizeDraft coerces non-strings to empty and caps length', () => {
  assert.equal(normalizeDraft('hello'), 'hello');
  assert.equal(normalizeDraft(''), '');
  assert.equal(normalizeDraft(null), '');
  assert.equal(normalizeDraft(undefined), '');
  assert.equal(normalizeDraft(42), '');
  assert.equal(normalizeDraft({ draft: 'x' }), '');
  const long = 'x'.repeat(MAX_DRAFT_LENGTH + 10);
  assert.equal(normalizeDraft(long).length, MAX_DRAFT_LENGTH);
});

test('parseStoredDraft reads envelopes, plain strings, and junk', () => {
  assert.deepEqual(parseStoredDraft(null), { draft: '', updatedAt: 0 });
  assert.deepEqual(parseStoredDraft(''), { draft: '', updatedAt: 0 });
  assert.deepEqual(parseStoredDraft('not-json'), { draft: 'not-json', updatedAt: 0 });
  assert.deepEqual(
    parseStoredDraft(JSON.stringify({ draft: 'hi', updatedAt: 123 })),
    { draft: 'hi', updatedAt: 123 }
  );
  // Object bodies (API responses) parse the same way.
  assert.deepEqual(parseStoredDraft({ draft: 'hi', updatedAt: 123 }), {
    draft: 'hi',
    updatedAt: 123,
  });
  // Bad fields degrade per-field instead of throwing.
  assert.deepEqual(parseStoredDraft({ draft: 42, updatedAt: 'soon' }), {
    draft: '',
    updatedAt: 0,
  });
  assert.deepEqual(parseStoredDraft(42), { draft: '', updatedAt: 0 });
});

test('serializeDraft round-trips through parseStoredDraft', () => {
  const envelope = { draft: 'multi\nline', updatedAt: 777 };
  assert.deepEqual(parseStoredDraft(serializeDraft(envelope)), envelope);
  assert.deepEqual(parseStoredDraft(serializeDraft(null)), { draft: '', updatedAt: 0 });
});

test('buildDraftEnvelope stamps now by default and keeps an explicit time', () => {
  const before = Date.now();
  const stamped = buildDraftEnvelope('text');
  assert.ok(stamped.updatedAt >= before && stamped.updatedAt <= Date.now());
  assert.deepEqual(buildDraftEnvelope('text', 1234), { draft: 'text', updatedAt: 1234 });
  assert.equal(buildDraftEnvelope(42, 5).draft, '');
});

test('reconcileDrafts takes the newer envelope, server on a tie', () => {
  const local = { draft: 'local', updatedAt: 100 };
  const serverNewer = { draft: 'server', updatedAt: 200 };
  assert.deepEqual(reconcileDrafts(local, serverNewer), serverNewer);
  assert.deepEqual(reconcileDrafts(serverNewer, local), serverNewer);
  // Same timestamp: the server copy wins so devices converge.
  assert.deepEqual(
    reconcileDrafts(local, { draft: 'server', updatedAt: 100 }),
    { draft: 'server', updatedAt: 100 }
  );
  // A newer empty tombstone (sent on another device) beats older text.
  assert.deepEqual(reconcileDrafts(local, { draft: '', updatedAt: 300 }), {
    draft: '',
    updatedAt: 300,
  });
  // Both empty/none: empty.
  assert.deepEqual(reconcileDrafts(null, undefined), { draft: '', updatedAt: 0 });
});

test('writeDraft keeps ONE unified draft in the single cache slot', () => {
  withWindow((_events, store) => {
    writeDraft('hello world', '', { updatedAt: 1000 });
    assert.equal(readDraft(), 'hello world');
    assert.deepEqual(readDraftEnvelope(), { draft: 'hello world', updatedAt: 1000 });

    // Writing again replaces the same slot — there is no per-chat copy.
    writeDraft('replaced everywhere', '', { updatedAt: 2000 });
    assert.equal(readDraft(), 'replaced everywhere');
    assert.equal(store.getItem('chat-draft:unified'), serializeDraft({ draft: 'replaced everywhere', updatedAt: 2000 }));

    // Clearing keeps a tombstone envelope (fresh timestamp, empty text)
    // rather than removing the key, so other devices reconcile to empty.
    writeDraft('', '', { updatedAt: 3000 });
    assert.equal(readDraft(), '');
    assert.deepEqual(readDraftEnvelope(), { draft: '', updatedAt: 3000 });
    assert.notEqual(store.getItem('chat-draft:unified'), null);
  });
});

test('writeDraft pings this tab so the chat list can refresh', () => {
  withWindow((events) => {
    writeDraft('draft text', '');
    assert.ok(events.includes(DRAFT_CHANGED_EVENT));
    writeDraft('', ''); // clearing pings too
    assert.ok(events.includes(DRAFT_CHANGED_EVENT));
  });
});

test('adoptDraft updates the cache (and pings) without any network call', () => {
  withWindow((events, _store, calls) => {
    adoptDraft({ draft: 'from another device', updatedAt: 9000 });
    assert.equal(readDraft(), 'from another device');
    assert.ok(events.includes(DRAFT_CHANGED_EVENT));
    assert.equal(calls.length, 0);
  });
});

test('legacy per-chat drafts migrate into the unified slot once', () => {
  withWindow((_events, store) => {
    store.setItem('chat-draft:conv:abc123', 'unsent in a chat');
    store.setItem('chat-draft:new:grammar', 'другой черновик');
    store.setItem('unrelated', 'keep me');

    // First read adopts a legacy draft as the unified one...
    assert.equal(readDraft(), 'unsent in a chat');
    // ...removes every legacy key...
    assert.equal(store.getItem('chat-draft:conv:abc123'), null);
    assert.equal(store.getItem('chat-draft:new:grammar'), null);
    // ...and leaves unrelated keys and the unified cache in place.
    assert.equal(store.getItem('unrelated'), 'keep me');
    assert.notEqual(store.getItem('chat-draft:unified'), null);

    // Later reads serve the unified slot, not any new legacy leftovers.
    store.setItem('chat-draft:conv:late', 'stale leftover');
    writeDraft('the unified draft', '', { updatedAt: 4242 });
    assert.equal(readDraft(), 'the unified draft');
    assert.equal(store.getItem('chat-draft:conv:late'), null);
  });
});

test('syncDraftToServer posts the envelope with the token header', async () => {
  await withWindow(async (_events, _store, calls) => {
    const envelope = { draft: 'sync me', updatedAt: 1234 };
    syncDraftToServer(envelope, 'secret-token', { immediate: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/draft');
    assert.equal(calls[0].options.method, 'POST');
    assert.equal(calls[0].options.headers['x-db-token'], 'secret-token');
    assert.deepEqual(JSON.parse(calls[0].options.body), envelope);
  });
});

test('debounced syncs collapse to the latest text; flush sends now', () => {
  withWindow((_events, _store, calls) => {
    // No token yet (still on the password prompt): nothing is sent.
    writeDraft('typed before login', '');
    flushPendingDraftSync();
    assert.equal(calls.length, 0);

    // Rapid keystrokes with a token: one pending save, latest text wins.
    writeDraft('a', 'tok', { updatedAt: 10 });
    writeDraft('ab', 'tok', { updatedAt: 20 });
    assert.equal(calls.length, 0); // still debouncing
    flushPendingDraftSync();
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0].options.body), { draft: 'ab', updatedAt: 20 });
    // Flushing again with nothing pending is a no-op.
    flushPendingDraftSync();
    assert.equal(calls.length, 1);
  });
});

test('fetchServerDraft returns the parsed envelope or null', async () => {
  await withWindow(async (_events, _store, calls) => {
    assert.deepEqual(await fetchServerDraft('tok'), { draft: 'from server', updatedAt: 5000 });
    assert.equal(calls[0].options.headers['x-db-token'], 'tok');
    // No token: no request.
    assert.equal(await fetchServerDraft(''), null);
    assert.equal(calls.length, 1);
  });

  // A failed request (offline, 401) yields null so the local draft is kept.
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, json: async () => ({}) });
  try {
    assert.equal(await fetchServerDraft('tok'), null);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('the server draft is one Redis slot shared across devices', async () => {
  const redis = createMemoryRedis();
  await redis.del(DRAFT_KEY);

  // Device A types a draft (stored exactly like the route stores it).
  const fromA = buildDraftEnvelope('typed on my phone', 1000);
  await redis.set(DRAFT_KEY, serializeDraft(fromA));

  // Device B loads and sees the very same draft.
  const onB = parseStoredDraft(await redis.get(DRAFT_KEY));
  assert.deepEqual(onB, fromA);
  assert.deepEqual(reconcileDrafts({ draft: '', updatedAt: 0 }, onB), fromA);

  // Device B sends the message: it stores an empty tombstone with a newer
  // timestamp. Device A's older cached text loses the reconciliation.
  await redis.set(DRAFT_KEY, serializeDraft(buildDraftEnvelope('', 2000)));
  const cleared = parseStoredDraft(await redis.get(DRAFT_KEY));
  assert.deepEqual(reconcileDrafts(fromA, cleared), { draft: '', updatedAt: 2000 });

  await redis.del(DRAFT_KEY);
});

test('without a window every helper degrades to empty', () => {
  const previous = globalThis.window;
  delete globalThis.window;
  try {
    assert.equal(readDraft(), '');
    assert.deepEqual(readDraftEnvelope(), { draft: '', updatedAt: 0 });
    assert.doesNotThrow(() => writeDraft('text', 'tok'));
    assert.doesNotThrow(() => adoptDraft({ draft: 'x', updatedAt: 1 }));
    assert.doesNotThrow(() => notifyDraftsChanged());
    flushPendingDraftSync();
  } finally {
    if (previous !== undefined) globalThis.window = previous;
  }
});

test('draftPreview collapses a multi-line draft to one line', () => {
  assert.equal(draftPreview('line one\nline two\t here '), 'line one line two here');
  assert.equal(draftPreview('  spaced   out  '), 'spaced out');
  assert.equal(draftPreview(''), '');
  assert.equal(draftPreview(null), '');
});
