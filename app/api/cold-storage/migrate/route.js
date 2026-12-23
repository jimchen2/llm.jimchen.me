import { NextResponse } from 'next/server';
import { redis } from '../../../../lib/redis.js';
import { isAuthorized } from '../../../../lib/middleware.js';
import { isPostgresConfigured } from '../../../../lib/postgres.js';
import {
  getColdStorageDays,
  migrateOldConversationsToPostgres,
} from '../../../../lib/coldStorage.js';

export async function GET(request) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return NextResponse.json({
    configured: isPostgresConfigured(),
    coldStorageDays: getColdStorageDays(),
  });
}

export async function POST(request) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const result = await migrateOldConversationsToPostgres(redis, {
    afterDays: body.afterDays,
    batchSize: body.batchSize,
  });

  if (result.skipped) {
    return NextResponse.json(result, { status: 503 });
  }

  return NextResponse.json(result);
}
