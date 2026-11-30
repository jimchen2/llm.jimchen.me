// app/random/chat/[id]/page.jsx
//
// Random mode (no system prompt), available on every device. Kept as its own
// route so a reload, bookmark or shared link reopens the same conversation in
// the same mode; a phone can read and write it just like a computer.
'use client';

import App from '../../../page';
import RandomModeGate from '../../../../components/RandomModeGate';

export default function RandomChatRoute() {
  return (
    <RandomModeGate>
      <App routeMode="random" />
    </RandomModeGate>
  );
}
