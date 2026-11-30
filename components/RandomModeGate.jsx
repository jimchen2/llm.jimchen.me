// components/RandomModeGate.jsx
//
// Random mode is available everywhere, exactly like any other conversation:
// /random and /random/chat/[id] render the normal, fully usable chat UI on a
// phone too. The old computer-only read-only gate is disabled — its cursor
// detection is commented out in lib/desktopGate.js, kept for later.
//
// This wrapper only delays the first render until the browser is available,
// keeping the first client render consistent with the server render.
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
