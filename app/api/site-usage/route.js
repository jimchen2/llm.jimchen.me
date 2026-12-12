import { NextResponse } from 'next/server';
import { redis } from '@/lib/redis';
import { isTestMode } from '@/lib/testMode';

const SITES = new Set(['huaren.us', 'zombsroyale.io']);
const validDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);

// Idempotent per browser installation/day/site: periodic retries overwrite the
// latest cumulative total rather than adding the same seconds twice.
export async function POST(request) {
  let body;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'invalid_request' }, { status: 400 }); }
  const { installId, date, site, seconds } = body || {};
  if (typeof installId !== 'string' || !/^[\w-]{1,80}$/.test(installId) || !validDate(date) || !SITES.has(site) || !Number.isFinite(seconds) || seconds < 0 || seconds > 86400) {
    return NextResponse.json({ error: 'invalid_usage' }, { status: 400 });
  }
  try {
    await redis.hset(`site-usage:${date}`, `${installId}:${site}`, String(Math.floor(seconds)));
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('Failed to save site usage', error);
    return NextResponse.json({ error: 'save_failed' }, { status: 500 });
  }
}

export async function GET(request) {
  if (!isTestMode() && request.headers.get('x-db-token') !== (process.env.APP_PASSWORD || 'your-default-password')) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const keys = await redis.keys('site-usage:*');
    const days = [];
    for (const key of keys) {
      const date = key.slice('site-usage:'.length);
      if (!validDate(date)) continue;
      const values = await redis.hgetall(key);
      const totals = { huaren: 0, zombsroyale: 0 };
      for (const [field, value] of Object.entries(values || {})) {
        const seconds = Number(value);
        if (!Number.isFinite(seconds) || seconds < 0) continue;
        if (field.endsWith(':huaren.us')) totals.huaren += seconds;
        if (field.endsWith(':zombsroyale.io')) totals.zombsroyale += seconds;
      }
      days.push({ date, ...totals });
    }
    days.sort((a, b) => a.date.localeCompare(b.date));
    return NextResponse.json({ days }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('Failed to load site usage', error);
    return NextResponse.json({ error: 'load_failed' }, { status: 500 });
  }
}
