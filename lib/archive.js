// lib/archive.js
//
// Telegram-style archiving for conversations.
//
// A conversation reaches the archive in two ways:
//
//   * by hand — the user archives it from the chat list (right-click / long
//     press → "Archive", or the archive button on the row);
//   * automatically — the conversation has been idle for more than a day
//     (ARCHIVE_AUTO_AFTER_HOURS, 24 hours by default) and is swept into the
//     archive the next time the chat list is read.
//
// Archived conversations leave the main chat list and are listed under
// "Archived Chats" instead. They also stop expiring: archiving persists the
// conversation, its messages and the indexes, so the archive is a durable
// place to keep old chats rather than a 24-hour cache window. Unarchiving
// gives the conversation back its normal cache expiry and makes it "fresh"
// again, so the automatic one-day rule counts from that moment.
//
// The flag lives on the conversation hash itself (`conv:{id}`), and the
// archived conversations are ordered by the time they were archived in the
// `conversations:archived:index` sorted set.

import { modePersistsConversation } from './modes.js';
import {
  DEFAULT_AUTO_ARCHIVE_HOURS,
  getAutoArchiveAfterMs,
  getConversationTtlSeconds,
  getLastActivityAt,
  isArchived,
  isAutoArchiveDue,
} from './archiveState.js';

// The pure helpers are re-exported so the server routes can import them from
// one place.
export {
  DEFAULT_AUTO_ARCHIVE_HOURS,
  getAutoArchiveAfterMs,
  getConversationTtlSeconds,
  getLastActivityAt,
  isArchived,
  isAutoArchiveDue,
};

// Sorted set holding the archived conversation IDs, newest archive first.
export const ARCHIVE_INDEX_KEY = 'conversations:archived:index';

// The main conversation index. Archived conversations are moved out of it.
export const CONVERSATION_INDEX_KEY = 'conversations:index';

// Moves every conversation that has been idle for too long into the archive.
// Runs on every chat-list read, so no background job is needed. Returns the
// IDs that were archived by this sweep.
export async function sweepAutoArchive(redis, options = {}) {
  const now = options.now ?? Date.now();
  const afterMs = options.afterMs ?? getAutoArchiveAfterMs();

  const indexedIds = await redis.zrevrange(CONVERSATION_INDEX_KEY, 0, -1);
  if (!indexedIds.length) return [];

  const due = [];
  const CHUNK_SIZE = 50;
  for (let i = 0; i < indexedIds.length; i += CHUNK_SIZE) {
    const chunk = indexedIds.slice(i, i + CHUNK_SIZE);
    const pipeline = redis.pipeline();
    chunk.forEach((id) => pipeline.hgetall(`conv:${id}`));
    const results = await pipeline.exec();

    chunk.forEach((id, j) => {
      const [err, data] = results[j] || [];
      if (err || !data || !data.id) return;
      if (!isAutoArchiveDue(data, { now, afterMs })) return;
      due.push(id);
    });
  }

  if (!due.length) return [];

  const pipeline = redis.pipeline();
  for (const id of due) {
    pipeline.hset(`conv:${id}`, {
      archived: '1',
      archived_at: now,
      archived_reason: 'auto',
    });
    // An archived conversation is kept around, so it no longer expires.
    pipeline.persist(`conv:${id}`);
    pipeline.persist(`msgs:${id}`);
    pipeline.zrem(CONVERSATION_INDEX_KEY, id);
    pipeline.zadd(ARCHIVE_INDEX_KEY, now, id);
  }
  pipeline.persist(ARCHIVE_INDEX_KEY);
  pipeline.persist(CONVERSATION_INDEX_KEY);
  await pipeline.exec();

  return due;
}

// Archives or unarchives a single conversation.
export async function setConversationArchived(redis, id, archived, options = {}) {
  const now = options.now ?? Date.now();
  const data = await redis.hgetall(`conv:${id}`);
  if (!data || !data.id) return null;

  const pipeline = redis.pipeline();

  if (archived) {
    pipeline.hset(`conv:${id}`, {
      archived: '1',
      archived_at: now,
      archived_reason: 'manual',
    });
    pipeline.zrem(CONVERSATION_INDEX_KEY, id);
    pipeline.zadd(ARCHIVE_INDEX_KEY, now, id);
    // Archived conversations are kept in Redis without an expiry.
    pipeline.persist(`conv:${id}`);
    pipeline.persist(`msgs:${id}`);
    pipeline.persist(ARCHIVE_INDEX_KEY);
    pipeline.persist(CONVERSATION_INDEX_KEY);
  } else {
    pipeline.hdel(`conv:${id}`, 'archived', 'archived_at', 'archived_reason');
    pipeline.zrem(ARCHIVE_INDEX_KEY, id);
    // Back to the main chat list, in its original place.
    const createdAt = Number(data.created_at) || now;
    pipeline.zadd(CONVERSATION_INDEX_KEY, createdAt, id);
    // The conversation counts as "just used" again, so the automatic one-day
    // rule starts counting from now.
    pipeline.hset(`conv:${id}`, 'updated_at', now);

    if (modePersistsConversation(data.mode)) {
      // Random-mode conversations never expire, archived or not.
      pipeline.persist(`conv:${id}`);
      pipeline.persist(`msgs:${id}`);
    } else {
      const ttl = getConversationTtlSeconds();
      pipeline.expire(`conv:${id}`, ttl);
      pipeline.expire(`msgs:${id}`, ttl);
      // The index may also hold conversations that never expire (random mode),
      // so it is kept rather than given a TTL here.
      pipeline.persist(CONVERSATION_INDEX_KEY);
    }
    pipeline.persist(ARCHIVE_INDEX_KEY);
  }

  await pipeline.exec();
  return { ...data, archived: archived ? '1' : '0' };
}

// Lists the archived conversations, newest archived first.
export async function listArchivedConversations(redis, options = {}) {
  const offset = Math.max(0, Number(options.offset) || 0);
  // A limit of 0 asks for the count only (no rows are hydrated).
  const limit =
    options.limit === undefined ? 10 : Math.max(0, Number(options.limit) || 0);

  const archivedIds = await redis.zrevrange(ARCHIVE_INDEX_KEY, 0, -1);
  const indexed = new Set(archivedIds);

  // Conversations that were archived but lost their index entry (for example
  // because the index was pruned) are recovered from the conversation hashes.
  const recovered = [];
  const orphanIds = [];
  for (const key of await redis.keys('conv:*')) {
    const id = key.slice('conv:'.length);
    if (!id || indexed.has(id)) continue;
    orphanIds.push(id);
  }
  if (orphanIds.length) {
    const pipeline = redis.pipeline();
    orphanIds.forEach((id) => pipeline.hgetall(`conv:${id}`));
    const results = await pipeline.exec();
    orphanIds.forEach((id, j) => {
      const [err, data] = results[j] || [];
      if (err || !data || !data.id) return;
      if (!isArchived(data)) return;
      recovered.push({ id, archivedAt: Number(data.archived_at) || Date.now() });
    });
  }

  const allIds = [...archivedIds, ...recovered];
  const rows = [];
  const staleIds = [];
  const CHUNK_SIZE = 50;
  const wanted = offset + limit;

  // Only as many conversations as the requested page needs are hydrated.
  for (let i = 0; i < allIds.length && rows.length < wanted; i += CHUNK_SIZE) {
    const chunk = allIds.slice(i, i + CHUNK_SIZE);
    const pipeline = redis.pipeline();
    chunk.forEach((id) => pipeline.hgetall(`conv:${id}`));
    const results = await pipeline.exec();

    for (let j = 0; j < chunk.length; j++) {
      const [err, data] = results[j] || [];
      if (err) continue;
      // An expired (or missing) hash returns {} — its ID lingers in the index.
      if (!data || !data.id) {
        staleIds.push(chunk[j]);
        continue;
      }
      // The conversation was unarchived in another tab: it is not in the
      // archive any more.
      if (!isArchived(data)) continue;
      rows.push(data);
    }
  }

  // Drop IDs whose conversation hash is gone, so they cannot come back as
  // phantom rows later.
  if (staleIds.length > 0) {
    const pipeline = redis.pipeline();
    pipeline.zrem(ARCHIVE_INDEX_KEY, ...staleIds);
    await pipeline.exec();
  }

  // Put the recovered conversations back into the archive index.
  if (recovered.length > 0) {
    const pipeline = redis.pipeline();
    for (const { id, archivedAt } of recovered) {
      pipeline.zadd(ARCHIVE_INDEX_KEY, archivedAt, id);
    }
    await pipeline.exec();
  }

  return {
    items: rows.slice(offset, offset + limit),
    // The full number of archived conversations, so the sidebar can show a
    // badge even when the list itself is paginated.
    count: await countArchivedConversations(redis),
  };
}

// How many conversations are in the archive. The archive index is the
// source of truth, so this is a cheap lookup.
export async function countArchivedConversations(redis) {
  const count = await redis.zcard(ARCHIVE_INDEX_KEY);
  return Number(count) || 0;
}
