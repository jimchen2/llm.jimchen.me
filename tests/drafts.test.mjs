import test from 'node:test';
import assert from 'node:assert/strict';
import {
  conversationDraftKey,
  newChatDraftKey,
  readDraft,
  writeDraft,
  readAllDrafts,
  notifyDraftsChanged,
  draftPreview,
  DRAFT_CHANGED_EVENT,
} from '../lib/drafts.js';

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

// Install a window with the fake store and capture dispatched events.
function withWindow(run) {
  const events = [];
  const previous = globalThis.window;
  globalThis.window = {
    localStorage: fakeStorage(),
    dispatchEvent: (event) => events.push(event.type),
  };
  try {
    return run(events, globalThis.window.localStorage);
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
}

test('draft keys are namespaced per conversation and per mode', () => {
  assert.equal(conversationDraftKey('abc123'), 'conv:abc123');
  assert.equal(newChatDraftKey('grammar'), 'new:grammar');
  // No id / no mode means no draft to save under.
  assert.equal(conversationDraftKey(''), null);
  assert.equal(conversationDraftKey(null), null);
  assert.equal(newChatDraftKey(''), null);
  assert.equal(newChatDraftKey(undefined), null);
});

test('writeDraft stores text and readDraft returns it', () => {
  withWindow(() => {
    writeDraft('conv:one', 'hello world');
    assert.equal(readDraft('conv:one'), 'hello world');
    // Drafts are keyed independently: another chat keeps its own text.
    writeDraft('new:grammar', 'привет');
    assert.equal(readDraft('conv:one'), 'hello world');
    assert.equal(readDraft('new:grammar'), 'привет');
  });
});

test('an empty draft removes the stored one', () => {
  withWindow((_events, store) => {
    writeDraft('conv:one', 'typed but not sent');
    assert.equal(store.getItem('chat-draft:conv:one'), 'typed but not sent');

    writeDraft('conv:one', '');
    assert.equal(readDraft('conv:one'), '');
    assert.equal(store.getItem('chat-draft:conv:one'), null);
  });
});

test('a null draft key is a no-op instead of a crash', () => {
  withWindow(() => {
    writeDraft(null, 'text');
    writeDraft(undefined, 'text');
    assert.equal(readDraft(null), '');
    assert.equal(readDraft(undefined), '');
    assert.deepEqual(readAllDrafts(), {});
  });
});

test('writeDraft pings this tab so the chat list can refresh', () => {
  withWindow((events) => {
    writeDraft('conv:one', 'draft text');
    assert.ok(events.includes(DRAFT_CHANGED_EVENT));
    writeDraft('conv:one', ''); // clearing pings too
    assert.ok(events.includes(DRAFT_CHANGED_EVENT));
  });
});

test('readAllDrafts returns only drafts, ignoring unrelated keys', () => {
  withWindow((_events, store) => {
    store.setItem('db_access_token', 'secret');
    store.setItem('theme', 'telegram');
    writeDraft('conv:one', 'first');
    writeDraft('new:grammar', 'second');
    // An empty stored value is not a draft worth showing.
    store.setItem('chat-draft:conv:empty', '');

    assert.deepEqual(readAllDrafts(), {
      'conv:one': 'first',
      'new:grammar': 'second',
    });
  });
});

test('without a window every helper degrades to empty', () => {
  delete globalThis.window;
  assert.equal(readDraft('conv:one'), '');
  assert.deepEqual(readAllDrafts(), {});
  assert.doesNotThrow(() => writeDraft('conv:one', 'text'));
  assert.doesNotThrow(() => notifyDraftsChanged());
});

test('draftPreview collapses a multi-line draft to one line', () => {
  assert.equal(draftPreview('line one\nline two\t here '), 'line one line two here');
  assert.equal(draftPreview('  spaced   out  '), 'spaced out');
  assert.equal(draftPreview(''), '');
  assert.equal(draftPreview(null), '');
});
