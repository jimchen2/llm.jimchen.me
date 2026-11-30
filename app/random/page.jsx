// app/random/page.jsx
//
// Random mode: no system prompt at all. Available on every device, phones and
// tablets included — the mode can be picked from the Mode dropdown anywhere and
// the chat is fully writable there (the old read-only-on-a-phone gate is
// disabled; its cursor/pointer detection is kept in lib/desktopGate.js).
'use client';

import App from '../page';

export default function RandomModePage() {
  return <App routeMode="random" />;
}
