// app/archive/page.jsx
'use client';

// /archive is not a separate page. It opens the same chat UI with the
// archived list already showing in the sidebar — the same view Settings →
// Archived chats switches to.
import App from '../page';

export default function ArchiveRoute() {
  return <App />;
}
