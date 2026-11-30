// app/random/chat/[id]/page.jsx
//
// Random mode (no system prompt), available on every device. Kept as its own
// route so a reload, bookmark or shared link reopens the same conversation in
// the same mode; the chat is fully writable on phones and tablets too.
'use client';

import App from '../../../page';

export default function RandomChatRoute() {
  return <App routeMode="random" />;
}
