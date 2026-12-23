import { NextResponse, after } from 'next/server';
import { redis } from '@/lib/redis';
import { execPipelineChecked } from '@/lib/redisPipeline';
import { isRedisOomError } from '@/lib/diagnostics';
import {
  DEFAULT_MODE,
  normalizeMode,
  modeWriteRequiresComputer,
  modePersistsConversation,
} from '@/lib/modes';
import {
  ARCHIVE_INDEX_KEY,
  CONVERSATION_INDEX_KEY,
  getConversationTtlSeconds,
  isArchived,
  sweepAutoArchive,
} from '@/lib/archive';
import { relieveRedis } from '@/lib/coldStorage';
import { deleteConversationFromPostgres, getConversationFromPostgres } from '@/lib/postgres';
import { allowsRandomMode } from '@/lib/desktopGate';
import { isTestMode } from '@/lib/testMode';
import { ensureTestSeed } from '@/lib/testSeed';

export async function GET(req) {
  const url = new URL(req.url);

  // One conversation by ID: `GET /api/conversations?id={id}`. The chat page
  // asks for the row of a chat that the list does not hold — an archived one
  // opened from /archive — so it still knows which mode the conversation
  // belongs to. Archived or not, the row is returned as it is stored.
  const singleId = url.searchParams.get('id');
  if (singleId) {
    let data = await redis.hgetall(`conv:${singleId}`);
    if (!data || !data.id) data = (await getConversationFromPostgres(singleId))?.conv;
    if (!data || !data.id) {
      return NextResponse.json({ error: 'conversation_not_found' }, { status: 404 });
    }
    return NextResponse.json({ ...data, mode: normalizeMode(data.mode) });
  }

  const offset = parseInt(url.searchParams.get('offset') || '0', 10);
  const limit = parseInt(url.searchParams.get('limit') || '10', 10);

  // In test mode, make sure the sample conversations exist before listing them.
  if (isTestMode()) await ensureTestSeed();

  // Conversations that have been idle for more than a day are moved into the
  // archive before the list is built, so the chat list only shows what is
  // still current. Archived conversations are listed by /api/archive.
  await sweepAutoArchive(redis);

  // "conversations:index" is a sorted set of conversation IDs (newest first).
  // Each conversation's data lives in `conv:{id}` with its own TTL, while the
  // index TTL is refreshed by *any* cache-like chat activity — so the index can
  // contain IDs whose hash has already expired. Hydrate every ID and drop the
  // stale ones so the frontend never receives phantom conversations.
  const indexedIds = await redis.zrevrange(CONVERSATION_INDEX_KEY, 0, -1);

  // Random-mode conversations are stored without a TTL, and their writes also
  // persist the shared index. This recovery path covers two cases anyway: an
  // index written before that change (so it still carried a TTL), and an index
  // that is missing entirely. Recover the hashes and put them back, so "never
  // expires" really means never disappears from the sidebar.
  const indexed = new Set(indexedIds);
  const orphanIds = [];
  for (const key of await redis.keys('conv:*')) {
    const id = key.slice('conv:'.length);
    if (id && !indexed.has(id)) orphanIds.push(id);
  }
  const orphanSet = new Set(orphanIds);
  const convIds = [...indexedIds, ...orphanIds];

  if (convIds.length === 0) return NextResponse.json([]);

  const rows = [];
  const staleIds = [];
  const recovered = []; // orphaned conversations re-added to the index
  const archivedOrphans = []; // orphaned archived conversations
  let skip = offset;
  const CHUNK_SIZE = 50; // hydrate in chunks so we don't build one giant pipeline

  for (let i = 0; i < convIds.length && rows.length < limit; i += CHUNK_SIZE) {
    const chunkIds = convIds.slice(i, i + CHUNK_SIZE);
    const pipeline = redis.pipeline();
    chunkIds.forEach((id) => pipeline.hgetall(`conv:${id}`));
    const results = await pipeline.exec();

    for (let j = 0; j < chunkIds.length; j++) {
      const [err, data] = results[j] || [];
      if (err) continue; // Redis error — skip this row, don't delete anything

      // An expired (or missing) hash returns {} — its ID lingers in the index.
      if (!data || !data.id) {
        staleIds.push(chunkIds[j]);
        continue;
      }

      // Archived conversations live in the archive, not in the chat list.
      if (isArchived(data)) {
        if (orphanSet.has(chunkIds[j])) {
          archivedOrphans.push({
            id: chunkIds[j],
            archivedAt: Number(data.archived_at) || Date.now(),
          });
        }
        continue;
      }

      if (orphanSet.has(chunkIds[j])) {
        recovered.push({
          id: chunkIds[j],
          createdAt: Number(data.created_at) || Date.now(),
          mode: normalizeMode(data.mode),
        });
      }

      if (skip > 0) {
        skip -= 1;
        continue;
      }

      rows.push({ ...data, mode: normalizeMode(data.mode) });
    }
  }

  // Remove expired conversations from the index (and their leftover messages)
  // so they can't come back as phantom rows on later requests. Note that this
  // only ever removes IDs and message hashes that are already gone: random-mode
  // conversations have no TTL and are never collected here.
  if (staleIds.length > 0) {
    const pipeline = redis.pipeline();
    pipeline.zrem(CONVERSATION_INDEX_KEY, ...staleIds);
    staleIds.forEach((id) => pipeline.del(`msgs:${id}`));
    await pipeline.exec();
  }

  // Index the recovered conversations again, keeping the usual newest-first
  // order. Persistent (random-mode) ones also have any leftover TTL cleared on
  // their conversation and message hashes. The index itself is persisted as
  // well: it holds at least one never-expiring conversation, so there is no
  // reason to let it expire and rely on this recovery path again later.
  if (recovered.length > 0) {
    const pipeline = redis.pipeline();
    recovered.forEach(({ id, createdAt, mode }) => {
      pipeline.zadd(CONVERSATION_INDEX_KEY, createdAt, id);
      if (modePersistsConversation(mode)) {
        pipeline.persist(`conv:${id}`);
        pipeline.persist(`msgs:${id}`);
      }
    });
    pipeline.persist(CONVERSATION_INDEX_KEY);
    await pipeline.exec();
  }

  // Archived conversations that lost their archive index entry are put back
  // into it, so they keep showing up under "Archived Chats".
  if (archivedOrphans.length > 0) {
    const pipeline = redis.pipeline();
    archivedOrphans.forEach(({ id, archivedAt }) => {
      pipeline.zadd(ARCHIVE_INDEX_KEY, archivedAt, id);
    });
    pipeline.persist(ARCHIVE_INDEX_KEY);
    await pipeline.exec();
  }

  return NextResponse.json(rows);
}

export async function POST(req) {
  const { id, title, mode } = await req.json();
  const now = Date.now();
  const resolvedMode = normalizeMode(mode || DEFAULT_MODE);

  // The computer-only write gate for random mode is currently disabled:
  // allowsRandomMode() accepts every device (its original User-Agent + header
  // check is commented out in lib/desktopGate.js, kept for later), so a phone
  // can create random conversations too. The check is kept here so the gate
  // can be restored later. Reading is never gated (`GET` above lists them for
  // every device).
  if (modeWriteRequiresComputer(resolvedMode) && !allowsRandomMode(req)) {
    return NextResponse.json({ error: 'random_mode_desktop_only' }, { status: 403 });
  }

  const pipeline = redis.pipeline();
  pipeline.zadd(CONVERSATION_INDEX_KEY, now, id);
  pipeline.hset(`conv:${id}`, {
    id,
    title: title || 'New Conversation',
    created_at: now,
    // `updated_at` tracks the last activity in the conversation. It is what
    // the automatic one-day archive rule looks at.
    updated_at: now,
    mode: resolvedMode,
  });

  // Expiration: most conversations are cache-like and expire after
  // CACHE_TTL_SECONDS. Random-mode conversations never expire — PERSIST also
  // clears a TTL if the same ID (or the shared index) was written before. The
  // index is shared by all modes, but a persistent conversation needs it to
  // stay forever too; stale IDs from expired conversations are pruned by GET.
  if (modePersistsConversation(resolvedMode)) {
    pipeline.persist(`conv:${id}`);
    pipeline.persist(CONVERSATION_INDEX_KEY);
  } else {
    const ttl = getConversationTtlSeconds();
    pipeline.expire(`conv:${id}`, ttl);
    pipeline.expire(CONVERSATION_INDEX_KEY, ttl);
  }

  // Checked: a bare exec() resolves even when Redis OOM-rejects the ZADD/
  // HSET, which used to report a created conversation that was never
  // stored (and let the send proceed into a doomed stream). Fail here, at
  // the create-conversation stage whose diagnostic the client renders,
  // with the Redis error as the detail.
  try {
    await execPipelineChecked(pipeline);
  } catch (err) {
    // Full Redis: make room in the background so a retry goes through.
    if (isRedisOomError(err)) after(() => relieveRedis(redis));
    return NextResponse.json(
      {
        error: isRedisOomError(err) ? 'redis_oom' : 'internal_error',
        detail: String(err?.message || err),
      },
      { status: 500 }
    );
  }
  return NextResponse.json({ success: true });
}

export async function DELETE(req) {
  const { id } = await req.json();

  await deleteConversationFromPostgres(id);
  const pipeline = redis.pipeline();
  pipeline.zrem(CONVERSATION_INDEX_KEY, id);
  pipeline.zrem(ARCHIVE_INDEX_KEY, id);
  pipeline.del(`conv:${id}`);
  pipeline.del(`msgs:${id}`);
  await pipeline.exec();

  return NextResponse.json({ success: true });
}
