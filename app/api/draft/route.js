// app/api/draft/route.js
//
// The one unified composer draft, shared by every device (one user). Any
// chat or mode opens with this text in the composer; typing anywhere
// replaces it and sending clears it. Saved in Redis under DRAFT_KEY with
// no expiry, like the settings; an empty draft is stored as a tombstone
// envelope (fresh updatedAt, empty text) rather than deleted, so a clear
// on one device wins over older cached text on another.
import { NextResponse } from 'next/server';
import { redis } from '@/lib/redis';
import {
  DRAFT_KEY,
  parseStoredDraft,
  serializeDraft,
  normalizeDraft,
  normalizeUpdatedAt,
} from '@/lib/drafts';
import { isTestMode } from '@/lib/testMode';

function isAuthorized(request) {
  // Test mode (TEST_MODE=true) needs no password.
  if (isTestMode()) return true;
  const token = request.headers.get('x-db-token');
  const validToken = process.env.APP_PASSWORD || 'your-default-password';
  return token === validToken;
}

export async function GET(request) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const rawDraft = await redis.get(DRAFT_KEY);
    return NextResponse.json(parseStoredDraft(rawDraft));
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(request) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await request.json().catch(() => ({}));
    // The client's updatedAt carries the last-write-wins ordering across
    // devices; a missing/invalid one is stamped with server time.
    const envelope = {
      draft: normalizeDraft(body?.draft),
      updatedAt: normalizeUpdatedAt(body?.updatedAt) || Date.now(),
    };
    await redis.set(DRAFT_KEY, serializeDraft(envelope));

    return NextResponse.json({ success: true, ...envelope });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
