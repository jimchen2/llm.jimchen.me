// The daily job from vercel.json. Vercel sends CRON_SECRET as a bearer token.
import { NextResponse } from 'next/server';
import { redis } from '@/lib/redis';
import { migrateOldConversationsToPostgres } from '@/lib/coldStorage';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function GET(request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const result = await migrateOldConversationsToPostgres(redis);
  console.log('Cold storage run', JSON.stringify(result));
  return NextResponse.json(result, { status: result.skipped || result.errors.length ? 500 : 200 });
}
