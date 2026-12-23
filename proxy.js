// Password check for the chat API. Next.js only runs this file from the project
// root; the same check used to sit in lib/middleware.js, where it never ran and
// left these routes open to anyone.
import { NextResponse } from 'next/server';
import { isTestMode } from './lib/testMode.js';

export function proxy(req) {
  if (isTestMode()) return NextResponse.next();
  const validToken = process.env.APP_PASSWORD;
  if (!validToken || req.headers.get('x-db-token') !== validToken) {
    return NextResponse.json(
      { error: 'Unauthorized. Check your Database Token in settings.' },
      { status: 401 }
    );
  }
  return NextResponse.next();
}

export const config = {
  matcher: [
    '/api/chat/:path*',
    '/api/chatstream/:path*',
    '/api/messages/:path*',
    '/api/conversations/:path*',
    '/api/archive/:path*',
  ],
};
