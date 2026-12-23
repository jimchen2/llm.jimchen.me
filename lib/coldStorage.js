// lib/coldStorage.js
//
// Keeps Redis under its memory limit by moving old conversations to Postgres.
//
//   * Idle for COLD_STORAGE_DAYS (7 by default): moved by the daily cron job.
//   * Redis nearly full: the least recently used conversations are moved early,
//     until there is room again. Anything used within a day is left alone.
//
// Moved conversations stay in the archive and open as usual (read straight from
// Postgres). Writing to one — a reply, an edit, unarchiving — brings it back to
// Redis first. When both hold a copy, Redis is the live one.

import { ARCHIVE_INDEX_KEY, CONVERSATION_INDEX_KEY, getLastActivityAt, isArchived } from './archive.js';
import {
  archiveConversationToPostgres,
  deleteConversationFromPostgres,
  getConversationFromPostgres,
  isPostgresConfigured,
  listColdConversationsFromPostgres,
} from './postgres.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MB = 1024 * 1024;

export const DEFAULT_COLD_STORAGE_DAYS = 7;
const DEFAULT_REDIS_MAX_MB = 250;
const PRESSURE_START = 0.85;
const PRESSURE_STOP = 0.7;
const PRESSURE_MIN_IDLE_MS = DAY_MS;
// Stay clear of the 300 s function limit; the next run picks up the rest.
const TIME_BUDGET_MS = 240_000;

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getColdStorageDays() {
  return positiveNumber(process.env.COLD_STORAGE_DAYS, DEFAULT_COLD_STORAGE_DAYS);
}

export async function getRedisMemory(redis) {
  const info = await redis.info('memory');
  const read = (name) => Number(info.match(new RegExp(`^${name}:(\\d+)`, 'm'))?.[1]) || 0;
  const used = read('used_memory');
  // Managed Redis often leaves out maxmemory, or reports 0.
  const max = read('maxmemory') || positiveNumber(process.env.REDIS_MAX_MB, DEFAULT_REDIS_MAX_MB) * MB;
  return { used, max, ratio: used / max };
}

// Every conversation in Redis with its last activity, least recently used first.
async function listByLastActivity(redis) {
  const keys = await redis.keys('conv:*');
  const rows = [];
  const CHUNK_SIZE = 200;
  for (let i = 0; i < keys.length; i += CHUNK_SIZE) {
    const chunk = keys.slice(i, i + CHUNK_SIZE);
    const pipeline = redis.pipeline();
    chunk.forEach((key) => pipeline.hgetall(key));
    const results = await pipeline.exec();
    results.forEach(([err, data], j) => {
      const lastActivity = err ? 0 : getLastActivityAt(data);
      if (lastActivity) rows.push({ id: chunk[j].slice('conv:'.length), lastActivity });
    });
  }
  return rows.sort((a, b) => a.lastActivity - b.lastActivity);
}

// Both steps are scripts rather than WATCH/MULTI because a full Redis rejects
// every command inside MULTI, deletes included.
const READ_WITH_FINGERPRINT = `
local data, parts = {}, {}
for i = 1, 2 do
  local fields = redis.call('HGETALL', KEYS[i])
  local pairs_ = {}
  for j = 1, #fields, 2 do
    pairs_[#pairs_ + 1] = redis.sha1hex(fields[j]) .. redis.sha1hex(fields[j + 1])
  end
  table.sort(pairs_)
  data[i] = fields
  parts[i] = redis.sha1hex(table.concat(pairs_))
end
local fingerprint = parts[1] .. parts[2]
`;

// The conversation and its messages have to be read in one step. Read one after
// the other, an overlapping move (cron job, or a second server instance) could
// delete the messages in between, and the empty result would then replace the
// good copy in Postgres.
const SNAPSHOT = `${READ_WITH_FINGERPRINT}
return { fingerprint, data[1], data[2] }
`;

// Deletes a conversation only if it is still exactly what was copied, so a
// message that arrives mid-move is never lost.
const COMPARE_AND_DELETE = `${READ_WITH_FINGERPRINT}
if ARGV[1] ~= fingerprint then return 0 end
redis.call('DEL', KEYS[1], KEYS[2])
redis.call('ZREM', KEYS[3], ARGV[2])
redis.call('ZREM', KEYS[4], ARGV[2])
return 1
`;

// Scripts return a hash as a flat [field, value, field, value, ...] list.
function toObject(fields) {
  const hash = {};
  for (let i = 0; i < fields.length; i += 2) hash[fields[i]] = fields[i + 1];
  return hash;
}

async function moveConversation(redis, id, now) {
  const keys = [`conv:${id}`, `msgs:${id}`, ARCHIVE_INDEX_KEY, CONVERSATION_INDEX_KEY];
  const [fingerprint, convFields, messageFields] = await redis.eval(SNAPSHOT, 2, keys[0], keys[1]);
  const conv = toObject(convFields);
  if (!conv.id) return false;
  const archived = isArchived(conv)
    ? conv
    : { ...conv, archived: '1', archived_at: String(now), archived_reason: 'auto' };

  // Commit to Postgres FIRST. If this throws, Redis is untouched.
  await archiveConversationToPostgres(id, archived, toObject(messageFields));

  return (await redis.eval(COMPARE_AND_DELETE, keys.length, ...keys, fingerprint, id)) === 1;
}

export async function migrateOldConversationsToPostgres(redis, options = {}) {
  if (!isPostgresConfigured()) {
    return { skipped: true, reason: 'postgres_not_configured', migrated: 0, remaining: 0, errors: [] };
  }

  const startedAt = Date.now();
  const now = options.now ?? startedAt;
  const days = positiveNumber(options.afterDays, getColdStorageDays());
  const cutoffMs = now - days * DAY_MS;
  const batchSize = positiveNumber(options.batchSize, Infinity);
  const timeBudgetMs = options.timeBudgetMs ?? TIME_BUDGET_MS;

  const before = await getRedisMemory(redis);
  let underPressure = before.ratio >= PRESSURE_START;
  const rows = await listByLastActivity(redis);

  const errors = [];
  let migrated = 0;
  let migratedEarly = 0;
  let next = 0;
  for (; next < rows.length; next++) {
    if (migrated >= batchSize || Date.now() - startedAt >= timeBudgetMs) break;
    const { id, lastActivity } = rows[next];
    const early = lastActivity > cutoffMs;
    if (early) {
      if (!underPressure || now - lastActivity < PRESSURE_MIN_IDLE_MS) break;
      if (migratedEarly % 10 === 0) {
        underPressure = (await getRedisMemory(redis)).ratio > PRESSURE_STOP;
        if (!underPressure) break;
      }
    }
    try {
      if (await moveConversation(redis, id, now)) {
        migrated += 1;
        if (early) migratedEarly += 1;
      }
    } catch (err) {
      errors.push({ id, error: err?.message || String(err) });
      // Postgres itself is failing: do not grind through every chat.
      if (errors.length >= 10 && migrated === 0) break;
    }
  }

  const after = await getRedisMemory(redis);
  return {
    skipped: false,
    afterDays: days,
    migrated,
    migratedEarly,
    remaining: rows.slice(next).filter((row) => row.lastActivity <= cutoffMs).length,
    redisMb: { before: Math.round(before.used / MB), after: Math.round(after.used / MB), max: Math.round(after.max / MB) },
    errors,
  };
}

// Called after Redis rejected a write for lack of memory. One at a time.
let relief = null;
export function relieveRedis(redis) {
  relief ??= migrateOldConversationsToPostgres(redis)
    .then((result) => console.warn('Redis was full; moved conversations to Postgres', JSON.stringify(result)))
    .catch((err) => console.error('Failed to relieve a full Redis', err))
    .finally(() => {
      relief = null;
    });
  return relief;
}

// Brings a conversation back to Redis so it can be changed. Does nothing when
// Redis already has it. Postgres keeps its copy unless Redis took all of it.
export async function restoreConversation(redis, id) {
  if (!id || !isPostgresConfigured()) return false;
  if (await redis.exists(`conv:${id}`)) return false;
  const cold = await getConversationFromPostgres(id);
  if (!cold) return false;

  const multi = redis.multi();
  multi.hset(`conv:${id}`, cold.conv);
  if (Object.keys(cold.messages).length > 0) multi.hset(`msgs:${id}`, cold.messages);
  multi.zadd(ARCHIVE_INDEX_KEY, Number(cold.conv.archived_at) || Date.now(), id);
  try {
    const results = await multi.exec();
    const failed = results.find(([err]) => err);
    if (failed) throw failed[0];
  } catch (err) {
    // A full Redis aborts the transaction; report the OOM, not "EXECABORT".
    throw err.previousErrors?.[0] || err;
  }
  await deleteConversationFromPostgres(id);
  return true;
}

export async function listColdConversations(redis, { offset, limit }) {
  if (!isPostgresConfigured()) return { items: [], count: 0 };
  const keys = await redis.keys('conv:*');
  const excludeIds = keys.map((key) => key.slice('conv:'.length));
  return listColdConversationsFromPostgres({ offset, limit, excludeIds });
}

export async function getColdStorageStatus(redis) {
  const days = getColdStorageDays();
  const cutoffMs = Date.now() - days * DAY_MS;
  const [memory, rows] = await Promise.all([getRedisMemory(redis), listByLastActivity(redis)]);
  const status = {
    configured: isPostgresConfigured(),
    coldStorageDays: days,
    redis: {
      usedMb: Math.round(memory.used / MB),
      maxMb: Math.round(memory.max / MB),
      conversations: rows.length,
      dueForMove: rows.filter((row) => row.lastActivity <= cutoffMs).length,
    },
    postgres: { ok: false, conversations: 0 },
  };
  try {
    const { count } = await listColdConversationsFromPostgres({ limit: 0 });
    status.postgres = { ok: status.configured, conversations: count };
  } catch (err) {
    status.postgres.error = err.message;
  }
  return status;
}
