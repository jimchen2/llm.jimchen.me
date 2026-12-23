// Needs real servers, because the point is what a full Redis and a Postgres
// transaction actually do. Skipped unless both are given. It FLUSHES the Redis
// database and empties the archive tables, so point it at throwaway ones:
//
//   TEST_REDIS_URL=redis://localhost:6390 \
//   TEST_DATABASE_URL=postgres://postgres@localhost:5433/postgres \
//   node --test tests/coldStorage.test.mjs
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { TEST_REDIS_URL, TEST_DATABASE_URL } = process.env;
const skip = !TEST_REDIS_URL || !TEST_DATABASE_URL;

const DAY = 24 * 60 * 60 * 1000;
let redis;
let cold;
let pg;

if (!skip) {
  process.env.DATABASE_URL = TEST_DATABASE_URL;
  const { default: Redis } = await import('ioredis');
  redis = new Redis(TEST_REDIS_URL);
  cold = await import('../lib/coldStorage.js');
  pg = await import('../lib/postgres.js');
  await pg.ensureSchema();

  beforeEach(async () => {
    await redis.flushdb();
    await pg.getPool().query('TRUNCATE archived_conversations CASCADE');
  });
  after(async () => {
    await redis.quit();
    await pg.getPool().end();
  });
}

async function seed(id, idleDays, { messages = 3, size = 20 } = {}) {
  const at = Date.now() - idleDays * DAY;
  await redis.hset(`conv:${id}`, { id, title: `Chat ${id}`, mode: 'random', created_at: at, updated_at: at });
  const hash = {};
  for (let i = 0; i < messages; i++) {
    hash[`${id}-m${i}`] = JSON.stringify({ id: `${id}-m${i}`, role: 'user', content: `é😀${'x'.repeat(size)}`, created_at: at + i });
  }
  await redis.hset(`msgs:${id}`, hash);
  await redis.zadd('conversations:index', at, id);
  return hash;
}

const parsed = (hash) => Object.fromEntries(Object.entries(hash).map(([k, v]) => [k, JSON.parse(v)]));

test('moves only chats idle for over a week, and restores them unchanged', { skip }, async () => {
  const old = await seed('old', 8);
  await seed('recent', 6);

  const result = await cold.migrateOldConversationsToPostgres(redis);
  assert.equal(result.migrated, 1);
  assert.deepEqual(result.errors, []);
  assert.equal(await redis.exists('conv:old', 'msgs:old'), 0);
  assert.equal(await redis.exists('conv:recent', 'msgs:recent'), 2);
  assert.deepEqual(parsed((await pg.getConversationFromPostgres('old')).messages), parsed(old));
  assert.deepEqual((await cold.listColdConversations(redis, { offset: 0, limit: 10 })).items.map((c) => c.id), ['old']);

  assert.equal(await cold.restoreConversation(redis, 'old'), true);
  assert.deepEqual(parsed(await redis.hgetall('msgs:old')), parsed(old));
  assert.equal(await pg.getConversationFromPostgres('old'), null);
});

test('a full Redis is relieved early, least recently used first', { skip }, async () => {
  const { max } = await cold.getRedisMemory(redis);
  let count = 0;
  await assert.rejects(async () => {
    // From 6 days idle towards 2, until Redis refuses to take more.
    for (; count < 5000; count++) await seed(`c${String(count).padStart(4, '0')}`, 6 - count / 1250, { messages: 1, size: max / 400 });
  }, /OOM/);
  const probe = 'x'.repeat(max / 400);
  await assert.rejects(() => redis.set('probe', probe), /OOM/);

  await cold.relieveRedis(redis);

  assert.ok((await cold.getRedisMemory(redis)).ratio <= 0.72);
  assert.equal(await redis.exists('conv:c0000'), 0);
  assert.equal(await redis.exists(`conv:c${String(count - 1).padStart(4, '0')}`), 1);
  assert.equal(await redis.set('probe', probe), 'OK');
});

test('overlapping moves never replace a stored chat with an empty one', { skip }, async () => {
  for (let i = 0; i < 40; i++) await seed(`r${i}`, 10, { messages: 5 });
  // Two serverless instances reacting to the same full Redis.
  await Promise.all(Array.from({ length: 4 }, () => cold.migrateOldConversationsToPostgres(redis)));
  for (let i = 0; i < 40; i++) {
    const stored = await pg.getConversationFromPostgres(`r${i}`);
    assert.equal(Object.keys(stored.messages).length, 5, `r${i} lost messages`);
  }
});

test('a message that arrives during the move keeps the chat in Redis', { skip }, async () => {
  await seed('busy', 10);
  const pool = pg.getPool();
  const connect = pool.connect.bind(pool);
  pool.connect = async () => {
    await redis.hset('msgs:busy', 'late', JSON.stringify({ id: 'late', role: 'user', content: 'hi' }));
    return connect();
  };
  try {
    assert.equal((await cold.migrateOldConversationsToPostgres(redis)).migrated, 0);
  } finally {
    pool.connect = connect;
  }
  assert.ok(await redis.hget('msgs:busy', 'late'));
});
