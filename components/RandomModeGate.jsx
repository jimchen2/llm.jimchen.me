// components/RandomModeGate.jsx
//
// Random mode is available everywhere, exactly like any other conversation:
// /random and /random/chat/[id] render the normal, writable chat UI on a phone
// too.
//
// This wrapper only delays the first render until the browser is available. It
// used to exist so the computer/phone decision came from real pointer and
// User-Agent data rather than from the server render (which cannot inspect
// either); with the device gate disabled (lib/desktopGate.js) it keeps the same
// mounting behaviour, so restoring that gate needs no change here.
'use client';

import { useEffect, useState } from 'react';

export default function RandomModeGate({ children }) {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted) {
    // Same empty frame the chat fills; no redirect and no "blocked" message.
    return <div style={{ height: '100dvh' }} aria-busy="true" />;
  }

  return children;
}
