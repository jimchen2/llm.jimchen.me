import test from 'node:test';
import assert from 'node:assert/strict';

// The archive helpers talk to a Redis-compatible client, so the in-memory
// store (test mode) is used here: the test needs no Redis server. TEST_MODE
// is set before the modules are loaded, because that is when the store is
// chosen.
process.env.TEST_MODE = 'true';

const { createMemoryRedis } = await import('../lib/memoryStore.js');
const {
  ARCHIVE_INDEX_KEY,
  CONVERSATION_INDEX_KEY,
  countArchivedConversations,
  listArchivedConversations,
  setConversationArchived,
  sweepAutoArchive,
} = await import('../lib/archive.js');
const {
  formatArchivedAt,
  getAutoArchiveAfterMs,
  getConversationTtlSeconds,
  isArchived,
  isAutoArchiveDue,
} = await import('../lib/archiveState.js');

const HOUR = 60 * 60 * 1000;

function makeConversation(redis, id, ageMs, extra = {}) {
  const now = Date.now();
  const createdAt = now - ageMs;
  const pipeline = redis.pipeline();
  pipeline.zadd(CONVERSATION_INDEX_KEY, createdAt, id);
  pipeline.hset(`conv:${id}`, {
    id,
    title: `Conversation ${id}`,
    created_at: createdAt,
    updated_at: createdAt,
    mode: 'default',
    ...extra,
  });
  pipeline.expire(`conv:${id}`, 86400);
  pipeline.expire(`msgs:${id}`, 86400);
  return pipeline.exec();
}

test('the automatic rule archives conversations idle for more than a day', async () => {
  const redis = createMemoryRedis();
  await makeConversation(redis, 'idle-two-days', 26 * HOUR);

  const archived = await sweepAutoArchive(redis);
  assert.ok(archived.includes('idle-two-days'));

  const conv = await redis.hgetall('conv:idle-two-days');
  assert.equal(isArchived(conv), true);
  assert.equal(conv.archived_reason, 'auto');

  // It left the chat list and is in the archive instead.
  const mainList = await redis.zrevrange(CONVERSATION_INDEX_KEY, 0, -1);
  assert.equal(mainList.includes('idle-two-days'), false);
  const archiveList = await redis.zrevrange(ARCHIVE_INDEX_KEY, 0, -1);
  assert.equal(archiveList.includes('idle-two-days'), true);

  // An archived conversation is kept around instead of expiring.
  assert.equal(await redis.ttl('conv:idle-two-days'), -1);

  await redis.del('conv:idle-two-days', 'msgs:idle-two-days');
  await redis.zrem(CONVERSATION_INDEX_KEY, 'idle-two-days');
  await redis.zrem(ARCHIVE_INDEX_KEY, 'idle-two-days');
});

test('a conversation used today stays in the chat list', async () => {
  const redis = createMemoryRedis();
  await makeConversation(redis, 'fresh-one-hour', 1 * HOUR);

  const archived = await sweepAutoArchive(redis);
  assert.equal(archived.includes('fresh-one-hour'), false);

  const mainList = await redis.zrevrange(CONVERSATION_INDEX_KEY, 0, -1);
  assert.equal(mainList.includes('fresh-one-hour'), true);

  await redis.del('conv:fresh-one-hour', 'msgs:fresh-one-hour');
  await redis.zrem(CONVERSATION_INDEX_KEY, 'fresh-one-hour');
});

test('archiving by hand moves a conversation into the archive and keeps it', async () => {
  const redis = createMemoryRedis();
  await makeConversation(redis, 'hand-archived', 5 * 60 * 1000);

  const updated = await setConversationArchived(redis, 'hand-archived', true);
  assert.equal(updated.archived, '1');

  const conv = await redis.hgetall('conv:hand-archived');
  assert.equal(isArchived(conv), true);
  assert.equal(conv.archived_reason, 'manual');

  const mainList = await redis.zrevrange(CONVERSATION_INDEX_KEY, 0, -1);
  assert.equal(mainList.includes('hand-archived'), false);

  const { items, count } = await listArchivedConversations(redis, { offset: 0, limit: 50 });
  assert.ok(items.some((c) => c.id === 'hand-archived'));
  assert.ok(count >= 1);

  // Kept forever: the archive outlives the cache window.
  assert.equal(await redis.ttl('conv:hand-archived'), -1);

  await redis.del('conv:hand-archived', 'msgs:hand-archived');
  await redis.zrem(CONVERSATION_INDEX_KEY, 'hand-archived');
  await redis.zrem(ARCHIVE_INDEX_KEY, 'hand-archived');
});

test('unarchiving puts the conversation back and restarts the one-day rule', async () => {
  const redis = createMemoryRedis();
  await makeConversation(redis, 'to-unarchive', 30 * 60 * 1000);
  await setConversationArchived(redis, 'to-unarchive', true);

  await setConversationArchived(redis, 'to-unarchive', false);

  const conv = await redis.hgetall('conv:to-unarchive');
  assert.equal(isArchived(conv), false);
  assert.equal(conv.archived, undefined);

  const mainList = await redis.zrevrange(CONVERSATION_INDEX_KEY, 0, -1);
  assert.equal(mainList.includes('to-unarchive'), true);
  const archiveList = await redis.zrevrange(ARCHIVE_INDEX_KEY, 0, -1);
  assert.equal(archiveList.includes('to-unarchive'), false);

  // It counts as "just used" again, so it is not archived right away.
  assert.equal(isAutoArchiveDue(conv), false);
  // And it gets the normal cache expiry back.
  assert.equal(await redis.ttl('conv:to-unarchive'), getConversationTtlSeconds());

  await redis.del('conv:to-unarchive', 'msgs:to-unarchive');
  await redis.zrem(CONVERSATION_INDEX_KEY, 'to-unarchive');
});

test('the archive count matches the archive index', async () => {
  const redis = createMemoryRedis();
  const before = await countArchivedConversations(redis);
  await makeConversation(redis, 'counted', 10 * 60 * 1000);
  await setConversationArchived(redis, 'counted', true);
  assert.equal(await countArchivedConversations(redis), before + 1);

  await redis.del('conv:counted', 'msgs:counted');
  await redis.zrem(CONVERSATION_INDEX_KEY, 'counted');
  await redis.zrem(ARCHIVE_INDEX_KEY, 'counted');
});

// The /archive page says how long a chat has been sitting in the archive.
test('the archive page phrases how long ago a chat was archived', () => {
  const now = Date.parse('2026-03-10T12:00:00Z');
  const ago = (ms) => now - ms;

  assert.equal(formatArchivedAt(ago(20 * 1000), { now }), 'just now');
  assert.equal(formatArchivedAt(ago(60 * 1000), { now }), '1 minute ago');
  assert.equal(formatArchivedAt(ago(5 * 60 * 1000), { now }), '5 minutes ago');
  assert.equal(formatArchivedAt(ago(HOUR), { now }), '1 hour ago');
  assert.equal(formatArchivedAt(ago(3 * HOUR), { now }), '3 hours ago');
  assert.equal(formatArchivedAt(ago(24 * HOUR), { now }), '1 day ago');
  assert.equal(formatArchivedAt(ago(3 * 24 * HOUR), { now }), '3 days ago');

  // Past a week the date is clearer than a growing number of days.
  const overAWeek = formatArchivedAt(ago(10 * 24 * HOUR), { now });
  assert.ok(overAWeek.length > 0);
  assert.equal(overAWeek.includes('ago'), false);

  // No usable timestamp: the row leaves the line out.
  assert.equal(formatArchivedAt(undefined, { now }), '');
  assert.equal(formatArchivedAt(0, { now }), '');
});

test('the automatic window is one day by default', () => {
  assert.equal(getAutoArchiveAfterMs(), 24 * HOUR);
  // A conversation has to outlive the archive window, otherwise it would be
  // gone before it could be archived.
  assert.equal(getConversationTtlSeconds(), 48 * 60 * 60); // seconds
});
