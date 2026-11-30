// app/api/archive/route.js
//
// The archived conversations, the way Telegram keeps them: out of the chat
// list, under "Archived Chats", and kept around instead of expiring.
//
// GET  /api/archive?offset=0&limit=10  ->  { items, count, autoArchiveAfterMs }
// POST /api/archive  { id, archived }    ->  archive or unarchive a chat
import { NextResponse } from 'next/server';
import { redis } from '@/lib/redis';
import {
  getAutoArchiveAfterMs,
  listArchivedConversations,
  setConversationArchived,
  sweepAutoArchive,
} from '@/lib/archive';

export async function GET(req) {
  const url = new URL(req.url);
  const offset = parseInt(url.searchParams.get('offset') || '0', 10);
  const limit = url.searchParams.has('limit')
    ? parseInt(url.searchParams.get('limit'), 10)
    : 10;

  // Conversations that went idle for more than a day are swept into the
  // archive here too, so the archive is complete even when it is opened
  // before the chat list.
  await sweepAutoArchive(redis);

  const { items, count } = await listArchivedConversations(redis, { offset, limit });

  return NextResponse.json({
    items: items.map((item) => ({
      ...item,
      archived: true,
    })),
    count,
    autoArchiveAfterMs: getAutoArchiveAfterMs(),
  });
}

export async function POST(req) {
  let body;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
  }

  const { id } = body || {};
  if (!id) return NextResponse.json({ error: 'missing_id' }, { status: 400 });

  const archived = body.archived !== false;
  const updated = await setConversationArchived(redis, id, archived);
  if (!updated) {
    return NextResponse.json({ error: 'conversation_not_found' }, { status: 404 });
  }

  return NextResponse.json({ success: true, id, archived });
}
