import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBranchMessages, getBranchMode } from '../lib/branching.js';

test('branch copies remap ids but retain original timestamps and usage identity', () => {
  const original = [
    { id: 'first', parent_id: null, role: 'user', content: 'Hello', created_at: 1000 },
    { id: 'answer', parent_id: 'first', role: 'assistant', content: 'Hi', created_at: 2000 },
  ];
  let nextId = 0;
  const copies = buildBranchMessages(original, 'branch', () => `copy-${++nextId}`, 9999);

  assert.deepEqual(copies, [
    {
      id: 'copy-1', conversation_id: 'branch', parent_id: null,
      role: 'user', content: 'Hello', created_at: 1000, usage_id: 'first',
    },
    {
      id: 'copy-2', conversation_id: 'branch', parent_id: 'copy-1',
      role: 'assistant', content: 'Hi', created_at: 2000, usage_id: 'answer',
    },
  ]);
  // The source is not mutated and remains independent from the copied branch.
  assert.equal(original[1].parent_id, 'first');
  assert.equal(original[0].usage_id, undefined);
});

test('nested branches keep the root usage identity and old records get a fallback time', () => {
  const firstCopy = [{
    id: 'copy', parent_id: null, role: 'user', content: 'Hello',
    created_at: 1000, usage_id: 'original',
  }];
  const secondCopy = buildBranchMessages(firstCopy, 'nested', () => 'nested-copy', 5000);
  assert.equal(secondCopy[0].usage_id, 'original');
  assert.equal(secondCopy[0].created_at, 1000);

  const legacy = buildBranchMessages([
    { id: 'legacy', parent_id: null, role: 'user', content: 'No timestamp' },
  ], 'branch', () => 'legacy-copy', 7000);
  assert.equal(legacy[0].created_at, 7000);
  assert.equal(legacy[0].usage_id, 'legacy');
});

// A branch keeps the mode of the conversation it was forked from. This matters
// most for archived chats: their rows are not in the chat list, so the source
// row can be missing when Branch is pressed. It must not silently fall back to
// the default (coding) mode then — the page's own mode is the next best guess.
test('a branch inherits the source conversation mode, archived or not', () => {
  // Ordinary rows, including the non-default modes.
  assert.equal(getBranchMode({ id: 'a', mode: 'random' }, 'default'), 'random');
  assert.equal(getBranchMode({ id: 'a', mode: 'grammar' }, 'default'), 'grammar');
  assert.equal(getBranchMode({ id: 'a', mode: 'practical' }, 'default'), 'practical');
  // Archived rows carry the same mode as the chat that was archived.
  assert.equal(getBranchMode({ id: 'a', mode: 'random', archived: true }, 'default'), 'random');
  // An unknown or invalid stored mode is normalized rather than trusted.
  assert.equal(getBranchMode({ id: 'a', mode: 'nonsense' }, 'practical'), 'default');
});

test('a missing source row falls back to the page mode, not to coding mode', () => {
  assert.equal(getBranchMode(undefined, 'random'), 'random');
  assert.equal(getBranchMode(null, 'grammar'), 'grammar');
  assert.equal(getBranchMode({ id: 'a' }, 'practical'), 'practical');
  // Only when nothing is known at all does the default mode apply.
  assert.equal(getBranchMode(undefined, undefined), 'default');
  assert.equal(getBranchMode({ id: 'a', mode: '' }, ''), 'default');
});

// Every bot message keeps the model that produced it; a branch is a copy of
// the history, so the copied replies carry their original model labels — not
// the model currently selected when the branch was made.
test('branch copies keep the model that produced each original reply', () => {
  const original = [
    { id: 'q1', parent_id: null, role: 'user', content: 'One', created_at: 1000 },
    { id: 'a1', parent_id: 'q1', role: 'assistant', content: 'First', created_at: 2000, model: 'gemini-3.8-flash' },
    { id: 'q2', parent_id: 'a1', role: 'user', content: 'Two', created_at: 3000 },
    { id: 'a2', parent_id: 'q2', role: 'assistant', content: 'Second', created_at: 4000, model: 'gemini-3.1-pro' },
  ];
  let nextId = 0;
  const copies = buildBranchMessages(original, 'branch', () => `copy-${++nextId}`, 9999);
  assert.equal(copies[0].model, undefined); // user turns carry no model
  assert.equal(copies[1].model, 'gemini-3.8-flash');
  assert.equal(copies[2].model, undefined);
  assert.equal(copies[3].model, 'gemini-3.1-pro');
});
