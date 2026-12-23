import { NextResponse } from 'next/server';
import { redis } from '@/lib/redis';
import { modePersistsConversation } from '@/lib/modes';
import { getConversationTtlSeconds, isArchived } from '@/lib/archive';
import { restoreConversation } from '@/lib/coldStorage';
import { findColdConversationIdByMessage, getConversationFromPostgres } from '@/lib/postgres';

// The `msgs:{id}` key holding a message. Edits and deletes only send the
// message ID, so every conversation is checked. One that was moved to Postgres
// is brought back to Redis first, where the change is then made as usual.
async function findMessageKey(id) {
  const keys = await redis.keys('msgs:*');
  const CHUNK_SIZE = 200;
  for (let i = 0; i < keys.length; i += CHUNK_SIZE) {
    const chunk = keys.slice(i, i + CHUNK_SIZE);
    const pipeline = redis.pipeline();
    chunk.forEach((key) => pipeline.hget(key, id));
    const results = await pipeline.exec();
    const hit = results.findIndex(([err, raw]) => !err && raw);
    if (hit !== -1) return chunk[hit];
  }
  const coldId = await findColdConversationIdByMessage(id);
  if (!coldId) return null;
  await restoreConversation(redis, coldId);
  return `msgs:${coldId}`;
}

export async function GET(req) {
  const conversationId = req.nextUrl.searchParams.get('conversationId');
  if (!conversationId) return NextResponse.json([]);

  // If the conversation itself has already expired (its hash is gone), tell
  // the client so it can remove the phantom entry from its sidebar instead of
  // opening an empty chat. A conversation that exists but simply has no
  // messages yet is still a valid, empty conversation.
  const convExists = await redis.exists(`conv:${conversationId}`);
  // Older conversations live in Postgres. A Postgres failure throws (500)
  // rather than being reported as an expired conversation.
  const cold = convExists ? null : await getConversationFromPostgres(conversationId);
  if (!convExists && !cold) {
    return NextResponse.json(
      { error: 'conversation_expired', conversationId },
      { status: 404 }
    );
  }

  const rawMessages = cold ? cold.messages : await redis.hgetall(`msgs:${conversationId}`);
  if (!rawMessages) return NextResponse.json([]);

  const rows = Object.values(rawMessages)
    .map(m => typeof m === 'string' ? JSON.parse(m) : m)
    .sort((a, b) => a.created_at - b.created_at);

  return NextResponse.json(rows);
}

export async function DELETE(req) {
  const { id } = await req.json();
  
  const key = await findMessageKey(id);
  if (key) {
    const rawMsg = await redis.hget(key, id);
    if (rawMsg) {
      const msg = typeof rawMsg === 'string' ? JSON.parse(rawMsg) : rawMsg;
      const parentId = msg.parent_id;

      // Re-parent children
      const allMsgs = await redis.hgetall(key);
      const pipeline = redis.pipeline();
      
      for (const [mId, mRaw] of Object.entries(allMsgs)) {
        const m = typeof mRaw === 'string' ? JSON.parse(mRaw) : mRaw;
        if (m.parent_id === id) {
          m.parent_id = parentId;
          pipeline.hset(key, mId, JSON.stringify(m));
        }
      }
      
      pipeline.hdel(key, id);
      await pipeline.exec();
    }
  }
  
  return NextResponse.json({ success: true });
}

export async function PUT(req) {
  const { id, content } = await req.json();
  const key = await findMessageKey(id);
  if (key) {
    const rawMsg = await redis.hget(key, id);
    if (rawMsg) {
      const msg = typeof rawMsg === 'string' ? JSON.parse(rawMsg) : rawMsg;
      msg.content = content;
      await redis.hset(key, id, JSON.stringify(msg));
    }
  }
  return NextResponse.json({ success: true });
}

export async function POST(req) {
  const { messages } = await req.json();
  if (Array.isArray(messages) && messages.length > 0) {
    const convId = messages[0].conversation_id;
    const key = `msgs:${convId}`;
    await restoreConversation(redis, convId);
    const pipeline = redis.pipeline();
    
    for (const m of messages) {
      pipeline.hset(key, m.id, JSON.stringify(m));
    }

    // Random-mode conversations are kept in Redis forever, so their messages get
    // no TTL either (this is the branch/duplicate path in the UI). The mode is
    // read from the stored conversation, not from the request. The conversation
    // hash and the shared index are persisted too, so a random conversation is
    // never left with a partially expiring state.
    const conversation = await redis.hgetall(`conv:${convId}`);
    // Random-mode conversations and archived conversations are kept forever;
    // everything else follows the normal cache expiry.
    if (
      modePersistsConversation(conversation && conversation.mode) ||
      isArchived(conversation)
    ) {
      pipeline.persist(key);
      pipeline.persist(`conv:${convId}`);
      pipeline.persist('conversations:index');
    } else {
      pipeline.expire(key, getConversationTtlSeconds());
    }
    await pipeline.exec();
  }
  return NextResponse.json({ success: true });
}
