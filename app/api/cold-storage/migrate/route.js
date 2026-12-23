// GET  /api/cold-storage/migrate  -> how full Redis is, what is due, is Postgres up
// POST /api/cold-storage/migrate  -> move old conversations now
//      optional body: { afterDays, batchSize }
import { NextResponse } from 'next/server';
import { redis } from '@/lib/redis';
import { getColdStorageStatus, migrateOldConversationsToPostgres } from '@/lib/coldStorage';

export const maxDuration = 300;

function isAuthorized(request) {
  const token = request.headers.get('x-db-token');
  const validToken = process.env.APP_PASSWORD;
  return Boolean(validToken && token && token === validToken);
}

export async function GET(request) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return NextResponse.json(await getColdStorageStatus(redis));
}

export async function POST(request) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const body = await request.json().catch(() => ({}));
  const result = await migrateOldConversationsToPostgres(redis, {
    afterDays: body?.afterDays,
    batchSize: body?.batchSize,
  });
  return NextResponse.json(result, { status: result.skipped ? 503 : 200 });
}
