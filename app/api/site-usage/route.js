import { NextResponse } from 'next/server';
import { redis } from '@/lib/redis';
import { isTestMode } from '@/lib/testMode';

const SITES = new Set(['huaren.us', 'zombsroyale.io']);
const validDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);

function allowedOrigin(origin) {
  try {
    const h = new URL(origin).hostname.toLowerCase();
    return SITES.has(h) || [...SITES].some(s => h.endsWith('.' + s));
  } catch { return false; }
}

function corsHeaders(request, extra = {}) {
  const origin = request.headers.get('origin') || '';
  return {
    'Access-Control-Allow-Origin': allowedOrigin(origin) ? origin : '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-db-token',
    ...extra,
  };
}

export async function OPTIONS(request) {
  return new NextResponse(null, { status: 204, headers: corsHeaders(request) });
}

// Idempotent per browser installation/day/site: periodic retries overwrite the
// latest cumulative total rather than adding the same seconds twice.
export async function POST(request) {
  let body;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers: corsHeaders(request) }); }
  const { installId, date, site, seconds } = body || {};
  if (typeof installId !== 'string' || !/^[\w-]{1,80}$/.test(installId) || !validDate(date) || !SITES.has(site) || !Number.isFinite(seconds) || seconds < 0 || seconds > 86400) {
    return NextResponse.json({ error: 'invalid_usage' }, { status: 400, headers: corsHeaders(request) });
  }
  try {
    await redis.hset(`site-usage:${date}`, `${installId}:${site}`, String(Math.floor(seconds)));
    return NextResponse.json({ ok: true }, { headers: corsHeaders(request) });
  } catch (error) {
    console.error('Failed to save site usage', error);
    return NextResponse.json({ error: 'save_failed' }, { status: 500, headers: corsHeaders(request) });
  }
}

export async function GET(request) {
  if (!isTestMode() && request.headers.get('x-db-token') !== (process.env.APP_PASSWORD || 'your-default-password')) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: corsHeaders(request) });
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
    return NextResponse.json({ days }, { headers: { ...corsHeaders(request), 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('Failed to load site usage', error);
    return NextResponse.json({ error: 'load_failed' }, { status: 500, headers: corsHeaders(request) });
  }
}
