// app/api/settings/route.js
import { NextResponse } from 'next/server';
import { redis } from '@/lib/redis';
import {
  SETTINGS_KEY,
  buildSettingsResponse,
  mergeSettingsUpdate,
} from '@/lib/settings';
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
    const rawConfig = await redis.get(SETTINGS_KEY);

    return NextResponse.json({
      settings: buildSettingsResponse(rawConfig),
    });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(request) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await request.json();
    const rawConfig = await redis.get(SETTINGS_KEY);
    const nextSettings = mergeSettingsUpdate(rawConfig, body);

    // The saved mode and theme are global user preferences across devices (one
    // user). Random mode itself is read-only on a phone; that is enforced by
    // the chat UI, not by the settings endpoint.
    //
    // Save general settings persistently (model, thinking level, mode, theme —
    // never system prompts, which live in the environment).
    await redis.set(SETTINGS_KEY, JSON.stringify(nextSettings));

    return NextResponse.json({ success: true, settings: nextSettings });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
