// app/random/page.jsx
//
// Random mode: no system prompt at all. Available and fully usable on every
// device — the mode can be picked from the Mode dropdown anywhere, and a phone
// gets the same composer and edit/branch/delete actions as a computer (the old
// read-only gate is disabled; its code is commented out in lib/desktopGate.js).
'use client';

import App from '../page';
import RandomModeGate from '../../components/RandomModeGate';

export default function RandomModePage() {
  return (
    <RandomModeGate>
      <App routeMode="random" />
    </RandomModeGate>
  );
}
