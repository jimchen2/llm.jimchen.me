'use client';

// The per-chat popup menu, the way Telegram reveals a chat's actions: a
// right-click on a computer, a long press on a phone. It reuses the same
// menu bubble as the message actions, so it looks the same in every theme.
//
// A conversation is only ever archived, never deleted from the GUI: Archive
// takes it out of the chat list, and Unarchive in the sidebar archive puts it
// back.

import MessageMenu from './MessageMenu';

const MENU_ICONS = {
  archive: (
    <>
      <rect x="3" y="3.5" width="18" height="4.5" rx="1" />
      <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8" />
      <path d="M12 11.5v5" />
      <path d="M9.5 14l2.5 2.5L14.5 14" />
    </>
  ),
  unarchive: (
    <>
      <rect x="3" y="3.5" width="18" height="4.5" rx="1" />
      <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8" />
      <path d="M12 16.5v-5" />
      <path d="M9.5 14L12 11.5 14.5 14" />
    </>
  ),
};

function MenuIcon({ name }) {
  return (
    <svg className="tg-menu-icon" viewBox="0 0 24 24" focusable="false" aria-hidden="true">
      {MENU_ICONS[name]}
    </svg>
  );
}

export default function ConversationMenu({
  x,
  y,
  archived = false,
  onArchive,
  onUnarchive,
  onClose,
}) {
  return (
    <MessageMenu anchor={{ x, y }} onClose={onClose}>
      {archived ? (
        <button
          type="button"
          role="menuitem"
          className="tg-menu-item"
          onClick={() => { onClose(); onUnarchive(); }}
        >
          <MenuIcon name="unarchive" />
          Unarchive
        </button>
      ) : (
        <button
          type="button"
          role="menuitem"
          className="tg-menu-item"
          onClick={() => { onClose(); onArchive(); }}
        >
          <MenuIcon name="archive" />
          Archive
        </button>
      )}
    </MessageMenu>
  );
}
