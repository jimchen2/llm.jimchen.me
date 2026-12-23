// lib/coldStorage.js
//
// Moves conversations older than COLD_STORAGE_DAYS (default 7 days) out of
// Redis and into PostgreSQL to keep Redis under its memory limit (e.g. 250MB).
// A conversation is only deleted from Redis AFTER the Postgres transaction
// commits successfully.

import { ARCHIVE_INDEX_KEY, CONVERSATION_INDEX_KEY, getLastActivityAt } from './archive.js';
import { archiveConversationToPostgres, isPostgresConfigured } from './postgres.js';

export const DEFAULT_COLD_STORAGE_DAYS = 7;

export function getColdStorageDays() {
  const parsed = Number(process.env.COLD_STORAGE_DAYS);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return DEFAULT_COLD_STORAGE_DAYS;
}

export function getColdStorageAfterMs(days = getColdStorageDays()) {
  return days * 24 * 60 * 60 * 1000;
}

export async function migrateOldConversationsToPostgres(redis, options = {}) {
  if (!isPostgresConfigured()) {
    return {
      skipped: true,
      reason: 'postgres_not_configured',
      migrated: 0,
      errors: [],
      ids: [],
    };
  }

  const now = options.now ?? Date.now();
  const days = options.afterDays ?? getColdStorageDays();
  const cutoffMs = now - getColdStorageAfterMs(days);
  const batchSize = Math.max(1, Number(options.batchSize) || 25);

  const [archivedIds, activeIds] = await Promise.all([
    redis.zrange(ARCHIVE_INDEX_KEY, 0, -1),
    redis.zrange(CONVERSATION_INDEX_KEY, 0, -1),
  ]);

  const seen = new Set();
  const candidates = [];
  for (const id of [...archivedIds, ...activeIds]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    candidates.push(id);
  }

  const migratedIds = [];
  const errors = [];

  for (const id of candidates) {
    if (migratedIds.length >= batchSize) break;
    try {
      const convData = await redis.hgetall(`conv:${id}`);
      if (!convData || !convData.id) {
        // Stale index entry — clean it up without touching Postgres.
        await redis.zrem(ARCHIVE_INDEX_KEY, id);
        await redis.zrem(CONVERSATION_INDEX_KEY, id);
        continue;
      }

      const lastActivity = getLastActivityAt(convData) || Number(convData.archived_at) || 0;
      if (!lastActivity || lastActivity > cutoffMs) {
        continue;
      }

      const messagesHash = await redis.hgetall(`msgs:${id}`);

      // Commit to Postgres FIRST. If this throws, Redis is untouched.
      await archiveConversationToPostgres(id, convData, messagesHash);

      // Safe to remove from Redis now to reclaim memory.
      await redis.del(`conv:${id}`, `msgs:${id}`);
      await redis.zrem(ARCHIVE_INDEX_KEY, id);
      await redis.zrem(CONVERSATION_INDEX_KEY, id);

      migratedIds.push(id);
    } catch (err) {
      errors.push({ id, error: err?.message || String(err) });
    }
  }

  return {
    skipped: false,
    afterDays: days,
    cutoffIso: new Date(cutoffMs).toISOString(),
    migrated: migratedIds.length,
    ids: migratedIds,
    errors,
  };
}
