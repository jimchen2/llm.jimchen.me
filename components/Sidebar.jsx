'use client';
import { useEffect, useRef, useState } from 'react';
import { Button, ListGroup } from 'react-bootstrap';
import ChatAvatar from './ChatAvatar';
import ConversationMenu from './ConversationMenu';
import RandomUsageChart from './RandomUsageChart';
import SiteUsage from './SiteUsage';
import { getModeLabel, normalizeMode } from '../lib/modes';
import { isArchived } from '../lib/archiveState';
import {
  conversationDraftKey,
  draftPreview,
  readAllDrafts,
  DRAFT_CHANGED_EVENT,
} from '../lib/drafts';

// The box-with-a-lid icon Telegram uses for "archive" / "unarchive".
const ArchiveIcon = ({ unarchive = false }) => (
  <svg viewBox="0 0 24 24" focusable="false" aria-hidden="true">
    {unarchive ? (
      <path d="M20.55 5.22l-1.39-1.68A1.47 1.47 0 0 0 17.9 3H6.1a1.47 1.47 0 0 0-1.26.54L3.46 5.22A1.99 1.99 0 0 0 3 6.5V19a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6.5c0-.46-.16-.91-.45-1.28zM12 9.5l5.5 5.5H14v2h-4v-2H6.5L12 9.5zM5.12 5l.81-1h11.94l.81 1H5.12z" />
    ) : (
      <path d="M20.54 5.23l-1.39-1.68A1.45 1.45 0 0 0 17.9 3H6.1a1.47 1.47 0 0 0-1.26.55L3.46 5.23A1.99 1.99 0 0 0 3 6.5V19a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6.5a1.99 1.99 0 0 0-.46-1.27zM12 17.5L6.5 12H10v-2h4v2h3.5L12 17.5zM5.12 5l.81-1h11.94l.81 1H5.12z" />
    )}
  </svg>
);

// The chat list, or the archived list when showArchive is on. Archived
// conversations are not mixed into the current chats; they are reached from
// Settings → Archived chats (or /archive), so a chat that is archived simply
// leaves this list until it is unarchived there.
export default function Sidebar({
  conversations,
  onArchiveConversation,
  onUnarchiveConversation,
  activeConversation, 
  handleNewChat, 
  loadMessages, 
  setShowSettings,
  dbToken,
  loadMore,
  hasMore,
  isLoading,
  onCollapse,
  showArchive = false,
  setShowArchive = () => {},
}) {

  // The row whose popup menu is open (right-click / long press).
  const [menu, setMenu] = useState(null);
  const [archivedItems, setArchivedItems] = useState([]);
  // Telegram-style drafts: every row shows "Draft: ..." while its
  // conversation has unsent text in the composer. Kept as its own small
  // state (fed by draft events) so typing in the composer updates just
  // this list, not the whole app. `storage` covers drafts typed into
  // another tab.
  const [drafts, setDrafts] = useState(() => readAllDrafts());
  useEffect(() => {
    const sync = () => {
      const next = readAllDrafts();
      setDrafts((prev) => {
        const keys = Object.keys(next);
        const same =
          keys.length === Object.keys(prev).length &&
          keys.every((key) => prev[key] === next[key]);
        return same ? prev : next;
      });
    };
    window.addEventListener(DRAFT_CHANGED_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(DRAFT_CHANGED_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  useEffect(() => {
    if (!showArchive || !dbToken) return;
    fetch('/api/archive?offset=0&limit=1000', { headers: { 'x-db-token': dbToken } })
      .then((response) => response.ok ? response.json() : { items: [] })
      .then((data) => setArchivedItems(Array.isArray(data.items) ? data.items : []))
      .catch(() => setArchivedItems([]));
  }, [showArchive, dbToken]);
  const longPressTimer = useRef(null);
  const longPressFired = useRef(false);

  // Infinite scroll trigger function
  const handleScroll = (e) => {
    const { scrollTop, scrollHeight, clientHeight } = e.target;
    // Buffer of 5 pixels to trigger load
    if (scrollHeight - scrollTop <= clientHeight + 5) {
      if (hasMore && !isLoading) loadMore();
    }
  };

  // The popup menu is opened at the pointer, but never outside the window.
  const openMenu = (x, y, conversation) => {
    const width = typeof window !== 'undefined' ? window.innerWidth : 800;
    const height = typeof window !== 'undefined' ? window.innerHeight : 600;
    setMenu({
      id: conversation.id,
      x: Math.max(8, Math.min(x, width - 220)),
      y: Math.max(8, Math.min(y, height - 150)),
    });
  };

  // Close the menu on Escape.
  useEffect(() => {
    if (!menu) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setMenu(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [menu]);

  // Long press opens the same menu on a touch screen.
  const startLongPress = (e, conversation) => {
    const touch = e.touches?.[0];
    if (!touch) return;
    longPressFired.current = false;
    clearTimeout(longPressTimer.current);
    longPressTimer.current = setTimeout(() => {
      longPressFired.current = true;
      openMenu(touch.clientX, touch.clientY, conversation);
    }, 500);
  };

  const cancelLongPress = () => {
    clearTimeout(longPressTimer.current);
  };

  return (
    <div className={`chat-sidebar d-flex flex-column h-100 bg-dark text-light border-end border-secondary${showArchive ? ' chat-sidebar-archive' : ''}`}>
      <div className="chat-sidebar-header p-3 border-bottom border-secondary d-grid gap-2">
        {onCollapse && (
          <div className="chat-sidebar-collapse-wrap d-flex justify-content-end">
            <Button
              variant="outline-light"
              size="sm"
              className="chat-sidebar-collapse"
              onClick={onCollapse}
              aria-label="Collapse sidebar"
              title="Collapse sidebar"
            >
              <span aria-hidden="true">‹</span>
            </Button>
          </div>
        )}
        {/* Telegram-only heading. Hidden by globals.css outside that theme,
            where the original stacked "+ New Chat" header stays as it was. */}
        <div className="chat-sidebar-heading" aria-hidden="true">{showArchive ? 'Archived chats' : 'Chats'}</div>
        {showArchive && (
          <Button
            variant="outline-light"
            className="chat-sidebar-back"
            onClick={() => setShowArchive(false)}
            aria-label="Back to chats"
            title="Back to chats"
          >
            <span className="chat-sidebar-back-arrow" aria-hidden="true">←</span>
            Back to chats
          </Button>
        )}
        <Button
          variant="outline-light"
          className="w-100 fw-bold chat-new-chat"
          onClick={handleNewChat}
          aria-label="New chat"
        >
          <svg className="chat-new-chat-icon" viewBox="0 0 24 24" focusable="false" aria-hidden="true">
            <path d="M3 17.25V21h3.75L17.8 9.94l-3.75-3.75L3 17.25zM20.7 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z" />
          </svg>
          <span className="chat-new-chat-text">+ New Chat</span>
        </Button>
      </div>

      <div className="flex-grow-1 overflow-auto p-2" onScroll={handleScroll}>
        {showArchive && <><RandomUsageChart token={dbToken} /><SiteUsage token={dbToken} /></>}
        <ListGroup variant="flush">
          {(showArchive ? archivedItems : conversations).map(c => {
            // Each conversation carries the mode it was created with, so the
            // Telegram theme can show what kind of conversation the row is.
            const conversationMode = normalizeMode(c.mode);
            // A row here is normally not archived: archiving takes it out of
            // this list. The flag is still read so a row that arrives archived
            // (another tab, a stale list) offers to put it back instead.
            const isArchivedRow = isArchived(c);
            // Telegram's second line: while the conversation has unsent
            // text in the composer it reads "Draft: ..." instead of the
            // mode label, and goes back to the mode once sent.
            const rowDraft = drafts[conversationDraftKey(c.id)];
            return (
              <ListGroup.Item 
                as="div"
                key={c.id} 
                action 
                onClick={() => {
                  // A long press opened the menu: do not open the chat too.
                  if (longPressFired.current) {
                    longPressFired.current = false;
                    return;
                  }
                  loadMessages(dbToken, c.id);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  openMenu(e.clientX, e.clientY, c);
                }}
                onTouchStart={(e) => startLongPress(e, c)}
                onTouchEnd={cancelLongPress}
                onTouchMove={cancelLongPress}
                onTouchCancel={cancelLongPress}
                className={`chat-row chat-row-${conversationMode} d-flex justify-content-between align-items-center rounded mb-1 text-light border-0 ${
                  c.id === activeConversation ? 'bg-secondary' : 'bg-dark'
                }`}
                style={{ cursor: 'pointer' }}
              >
                <ChatAvatar mode={conversationMode} className="chat-row-avatar" />
                <div className="chat-row-text flex-grow-1 me-2">
                  <div className="chat-row-title text-truncate">{c.title}</div>
                  <div
                    className="chat-row-mode-label text-truncate"
                    title={rowDraft || undefined}
                  >
                    {rowDraft ? (
                      <>
                        <span className="chat-row-draft-tag">Draft:</span>{' '}
                        {draftPreview(rowDraft)}
                      </>
                    ) : (
                      getModeLabel(conversationMode)
                    )}
                  </div>
                </div>
                <Button 
                  variant="link" 
                  className="p-0 text-white-50 text-decoration-none chat-row-action"
                  title={isArchivedRow ? 'Unarchive' : 'Archive'}
                  aria-label={isArchivedRow ? 'Unarchive this conversation' : 'Archive this conversation'}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (isArchivedRow) {
                      onUnarchiveConversation(c.id);
                      setArchivedItems((items) => items.filter((item) => item.id !== c.id));
                    } else onArchiveConversation(c.id);
                  }}
                >
                  <ArchiveIcon unarchive={isArchivedRow} />
                </Button>
              </ListGroup.Item>
            );
          })}
        </ListGroup>
        
        {/* Loading Spinner / Text indicator */}
        {isLoading && (
          <div className="text-center p-3 text-secondary">
            <small>Loading...</small>
          </div>
        )}
      </div>
      
      <div className="chat-sidebar-footer p-3 border-top border-secondary d-grid gap-2">
        {showArchive && (
          <Button
            variant="outline-light"
            className="chat-sidebar-back chat-sidebar-back-footer w-100"
            onClick={() => setShowArchive(false)}
            aria-label="Back to chats"
            title="Back to chats"
          >
            <span className="chat-sidebar-back-arrow" aria-hidden="true">←</span>
            Back to chats
          </Button>
        )}
        <Button variant="dark" className="w-100 text-start" onClick={() => setShowSettings(true)}>
          ⚙ Settings
        </Button>
      </div>

      {menu && (() => {
        const target = (showArchive ? archivedItems : conversations).find((c) => c.id === menu.id);
        if (!target) return null;
        return (
          <ConversationMenu
            x={menu.x}
            y={menu.y}
            archived={showArchive || isArchived(target)}
            onClose={() => setMenu(null)}
            onArchive={() => onArchiveConversation(target.id)}
            onUnarchive={() => {
              onUnarchiveConversation(target.id);
              setArchivedItems((items) => items.filter((item) => item.id !== target.id));
            }}
          />
        );
      })()}
    </div>
  );
}
