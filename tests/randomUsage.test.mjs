import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRedis } from '../lib/memoryStore.js';
import { buildUsageBuckets, getRandomMessageCounts } from '../lib/randomUsage.js';

test('counts stored random user and assistant messages, including active and archived chats', async () => {
  const redis = createMemoryRedis();
  const prefix = `usage-test-${Date.now()}`;
  const ids = ['active', 'archived', 'other'].map((id) => `${prefix}-${id}`);
  const message = (role, created_at) => JSON.stringify({ role, created_at });
  try {
    await redis.hset(`conv:${ids[0]}`, { id: ids[0], mode: 'random' });
    await redis.hset(`conv:${ids[1]}`, { id: ids[1], mode: 'random', archived: '1' });
    await redis.hset(`conv:${ids[2]}`, { id: ids[2], mode: 'default' });
    await redis.hset(`msgs:${ids[0]}`, { a: message('user', Date.parse('2001-01-01T23:00:00Z')), b: message('assistant', Date.parse('2001-01-02T01:00:00Z')), bad: '{', noDate: message('user', 'invalid') });
    await redis.hset(`msgs:${ids[1]}`, { a: message('user', Date.parse('2001-01-01T03:00:00Z')), system: message('system', Date.parse('2001-01-01T03:00:00Z')) });
    await redis.hset(`msgs:${ids[2]}`, { a: message('user', Date.parse('2001-01-01T03:00:00Z')) });
    const counts = await getRandomMessageCounts(redis);
    assert.deepEqual(counts.filter((row) => row.date.startsWith('2001-')), [{ date: '2001-01-01', count: 2 }, { date: '2001-01-02', count: 1 }]);
    await redis.del(`conv:${ids[1]}`, `msgs:${ids[1]}`);
    const afterDelete = await getRandomMessageCounts(redis);
    assert.equal(afterDelete.find((row) => row.date === '2001-01-01').count, 1);
  } finally {
    await redis.del(...ids.flatMap((id) => [`conv:${id}`, `msgs:${id}`]));
  }
});

test('fills empty UTC days and groups Monday weeks and calendar months across year boundaries', () => {
  const now = Date.parse('2026-01-05T12:00:00Z');
  const rows = [{ date: '2025-12-31', count: 3 }, { date: '2026-01-01', count: 2 }, { date: '2026-01-05', count: 1 }, { date: '2026-01-06', count: 99 }];
  assert.deepEqual(buildUsageBuckets(rows, 'day', 3, now), [{ date: '2026-01-03', count: 0 }, { date: '2026-01-04', count: 0 }, { date: '2026-01-05', count: 1 }]);
  assert.deepEqual(buildUsageBuckets(rows, 'week', 2, now), [{ date: '2025-12-29', count: 5 }, { date: '2026-01-05', count: 1 }]);
  assert.deepEqual(buildUsageBuckets(rows, 'month', 2, now), [{ date: '2025-12-01', count: 3 }, { date: '2026-01-01', count: 3 }]);
  assert.deepEqual(buildUsageBuckets([], 'month', 2, now), [{ date: '2025-12-01', count: 0 }, { date: '2026-01-01', count: 0 }]);
});
