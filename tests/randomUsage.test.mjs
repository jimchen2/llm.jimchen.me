import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRedis } from '../lib/memoryStore.js';
import { buildBranchMessages } from '../lib/branching.js';
import { buildUsageBuckets, calendarDate, getRandomMessageCounts } from '../lib/randomUsage.js';

test('counts stored random user and assistant messages, including active and archived chats', async () => {
  const redis = createMemoryRedis();
  const prefix = `usage-test-${Date.now()}`;
  const ids = ['active', 'archived', 'other'].map((id) => `${prefix}-${id}`);
  const message = (role, created_at) => JSON.stringify({ role, created_at });
  // Days are cut at US Central midnight: 03:00Z on Jan 2 is still the evening
  // of Jan 1 in Chicago, while 07:00Z is already Jan 2.
  const jan1Evening = Date.parse('2001-01-02T03:00:00Z');
  const jan2SmallHours = Date.parse('2001-01-02T07:00:00Z');
  try {
    await redis.hset(`conv:${ids[0]}`, { id: ids[0], mode: 'random' });
    await redis.hset(`conv:${ids[1]}`, { id: ids[1], mode: 'random', archived: '1' });
    await redis.hset(`conv:${ids[2]}`, { id: ids[2], mode: 'default' });
    await redis.hset(`msgs:${ids[0]}`, { a: message('user', jan1Evening), b: message('assistant', jan2SmallHours), bad: '{', noDate: message('user', 'invalid') });
    await redis.hset(`msgs:${ids[1]}`, { a: message('user', jan1Evening), system: message('system', jan1Evening) });
    await redis.hset(`msgs:${ids[2]}`, { a: message('user', jan1Evening) });
    const counts = await getRandomMessageCounts(redis);
    assert.deepEqual(counts.filter((row) => row.date.startsWith('2001-')), [{ date: '2001-01-01', count: 2 }, { date: '2001-01-02', count: 1 }]);
    await redis.del(`conv:${ids[1]}`, `msgs:${ids[1]}`);
    const afterDelete = await getRandomMessageCounts(redis);
    assert.equal(afterDelete.find((row) => row.date === '2001-01-01').count, 1);
  } finally {
    await redis.del(...ids.flatMap((id) => [`conv:${id}`, `msgs:${id}`]));
  }
});

test('branching 20 stored messages does not add 20 new usage messages', async () => {
  const redis = createMemoryRedis();
  const prefix = `branch-usage-test-${Date.now()}`;
  const sourceId = `${prefix}-source`;
  const branchId = `${prefix}-branch`;
  const firstDay = Date.parse('2001-02-01T12:00:00Z');
  const secondDay = Date.parse('2001-02-02T12:00:00Z');
  let parentId = null;
  const original = Array.from({ length: 20 }, (_, index) => {
    const id = `${prefix}-message-${index}`;
    const message = {
      id,
      conversation_id: sourceId,
      parent_id: parentId,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `Message ${index}`,
      created_at: firstDay + index,
    };
    parentId = id;
    return message;
  });
  let copyIndex = 0;
  const copies = buildBranchMessages(original, branchId, () => `${prefix}-copy-${copyIndex++}`);

  try {
    // Insert the branch first to prove that counting does not depend on Redis
    // key order. Simulate one just-sent local message that had no timestamp
    // when it was copied; the earlier source timestamp must still win.
    await redis.hset(`conv:${branchId}`, { id: branchId, mode: 'random' });
    await redis.hset(`conv:${sourceId}`, { id: sourceId, mode: 'random' });
    await redis.hset(`msgs:${branchId}`, Object.fromEntries(copies.map((message) => [message.id, JSON.stringify(message)])));
    await redis.hset(`msgs:${sourceId}`, Object.fromEntries(original.map((message) => [message.id, JSON.stringify(message)])));
    await redis.hset(`msgs:${branchId}`, copies[0].id, JSON.stringify({ ...copies[0], created_at: secondDay }));

    const afterBranch = await getRandomMessageCounts(redis);
    assert.deepEqual(afterBranch.filter((row) => row.date.startsWith('2001-')), [{ date: '2001-02-01', count: 20 }]);

    // A turn written after the branch is genuinely new and counts normally.
    await redis.hset(`msgs:${branchId}`, {
      'new-user': JSON.stringify({ id: 'new-user', role: 'user', created_at: secondDay }),
      'new-assistant': JSON.stringify({ id: 'new-assistant', role: 'assistant', created_at: secondDay + 1 }),
    });
    const afterNewTurn = await getRandomMessageCounts(redis);
    assert.deepEqual(afterNewTurn.filter((row) => row.date.startsWith('2001-')), [
      { date: '2001-02-01', count: 20 },
      { date: '2001-02-02', count: 2 },
    ]);
  } finally {
    await redis.del(`conv:${sourceId}`, `msgs:${sourceId}`, `conv:${branchId}`, `msgs:${branchId}`);
  }
});

test('fills empty Central time days and groups Monday weeks and calendar months across year boundaries', () => {
  const now = Date.parse('2026-01-05T12:00:00Z');
  const rows = [{ date: '2025-12-31', count: 3 }, { date: '2026-01-01', count: 2 }, { date: '2026-01-05', count: 1 }, { date: '2026-01-06', count: 99 }];
  assert.deepEqual(buildUsageBuckets(rows, 'day', 3, now), [{ date: '2026-01-03', count: 0 }, { date: '2026-01-04', count: 0 }, { date: '2026-01-05', count: 1 }]);
  assert.deepEqual(buildUsageBuckets(rows, 'week', 2, now), [{ date: '2025-12-29', count: 5 }, { date: '2026-01-05', count: 1 }]);
  assert.deepEqual(buildUsageBuckets(rows, 'month', 2, now), [{ date: '2025-12-01', count: 3 }, { date: '2026-01-01', count: 3 }]);
  assert.deepEqual(buildUsageBuckets([], 'month', 2, now), [{ date: '2025-12-01', count: 0 }, { date: '2026-01-01', count: 0 }]);
  // 03:00Z on Jan 6 is still the evening of Jan 5 in Central time, so Jan 5 is
  // today and the Jan 6 row is treated as being in the future.
  assert.deepEqual(buildUsageBuckets(rows, 'day', 1, Date.parse('2026-01-06T03:00:00Z')), [{ date: '2026-01-05', count: 1 }]);
});

test('places instants on the US Central calendar date across DST changes', () => {
  // Winter: UTC-5 offsets still belong to the previous Central day.
  assert.equal(calendarDate(Date.parse('2001-01-02T03:00:00Z')), '2001-01-01');
  assert.equal(calendarDate(Date.parse('2001-01-02T07:00:00Z')), '2001-01-02');
  // Summer (CDT, UTC-5): midnight is 05:00Z.
  assert.equal(calendarDate(Date.parse('2001-07-01T03:00:00Z')), '2001-06-30');
  assert.equal(calendarDate(Date.parse('2001-07-01T05:00:00Z')), '2001-07-01');
  // Spring forward on 2026-03-08: 02:00 CST jumps to 03:00 CDT (08:00Z).
  assert.equal(calendarDate(Date.parse('2026-03-09T04:59:00Z')), '2026-03-08');
  assert.equal(calendarDate(Date.parse('2026-03-09T05:00:00Z')), '2026-03-09');
  // Fall back on 2026-11-01: 02:00 CDT returns to 01:00 CST, so midnight is 06:00Z.
  assert.equal(calendarDate(Date.parse('2026-11-02T05:59:00Z')), '2026-11-01');
  assert.equal(calendarDate(Date.parse('2026-11-02T06:00:00Z')), '2026-11-02');
});

test('conversations moved to Postgres still count, without double-counting branch copies', async () => {
  const redis = createMemoryRedis();
  const id = `usage-cold-${Date.now()}`;
  const at = Date.parse('2002-03-04T18:00:00Z');
  try {
    await redis.hset(`conv:${id}`, { id, mode: 'random' });
    await redis.hset(`msgs:${id}`, {
      copy: JSON.stringify({ id: 'copy', usage_id: 'original', role: 'user', created_at: at }),
    });
    // Shaped like getColdRandomUsageMessages(): created_at arrives as text.
    const cold = [
      { conv_id: 'c', msg_id: 'original', id: 'original', usage_id: null, role: 'user', created_at: String(at) },
      { conv_id: 'c', msg_id: 'reply', id: 'reply', usage_id: null, role: 'assistant', created_at: String(at + 1) },
    ];
    const days = await getRandomMessageCounts(redis, cold);
    assert.equal(days.find((day) => day.date === '2002-03-04')?.count, 2);
  } finally {
    await redis.del(`conv:${id}`, `msgs:${id}`);
  }
});
