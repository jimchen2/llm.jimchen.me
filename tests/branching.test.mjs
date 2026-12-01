import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBranchMessages } from '../lib/branching.js';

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
