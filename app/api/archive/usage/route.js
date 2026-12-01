import { NextResponse } from 'next/server';
import { redis } from '@/lib/redis';
import { isTestMode } from '@/lib/testMode';
import { getRandomMessageCounts } from '@/lib/randomUsage';

export async function GET(request) {
  // Match the settings password check; lib/middleware.js is not a root Next
  // middleware file, so this endpoint must enforce authentication itself.
  if (!isTestMode() && request.headers.get('x-db-token') !== (process.env.APP_PASSWORD || 'your-default-password')) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const days = await getRandomMessageCounts(redis);
    return NextResponse.json({ days }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('Failed to load random mode usage', error);
    return NextResponse.json({ error: 'Failed to load usage' }, { status: 500 });
  }
}
