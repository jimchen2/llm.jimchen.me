'use client';
import { useEffect, useRef, useState } from 'react';
import { Button, ListGroup } from 'react-bootstrap';
import ChatAvatar from './ChatAvatar';
import ConversationMenu from './ConversationMenu';
import { getModeLabel, normalizeMode } from '../lib/modes';
import { isArchived } from '../lib/archiveState';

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

const FolderIcon = () => (
  <svg viewBox="0 0 24 24" focusable="false" aria-hidden="true">
    <path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z" />
  </svg>
);

export default function Sidebar({ 
  conversations, 
  archivedConversations = [],
  archiveOpen = false,
  onOpenArchive,
  onCloseArchive,
  onArchiveConversation,
  onUnarchiveConversation,
  archivedCount = 0,
  activeConversation, 
  handleNewChat, 
  loadMessages, 
  handleDeleteConversation, 
  setShowSettings,
  dbToken,
  loadMore,
  hasMore,
  isLoading,
  loadMoreArchived,
  archivedHasMore,
  isLoadingArchived,
  onCollapse
}) {

  // The row whose popup menu is open (right-click / long press).
  const [menu, setMenu] = useState(null);
  const longPressTimer = useRef(null);
  const longPressFired = useRef(false);

  // Infinite scroll trigger function
  const handleScroll = (e) => {
    const { scrollTop, scrollHeight, clientHeight } = e.target;
    // Buffer of 5 pixels to trigger load
    if (scrollHeight - scrollTop <= clientHeight + 5) {
      if (archiveOpen) {
        if (archivedHasMore && !isLoadingArchived) loadMoreArchived();
      } else if (hasMore && !isLoading) {
        loadMore();
      }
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

  // The list the sidebar is showing: the chat list, or the archive.
  const visibleConversations = archiveOpen ? archivedConversations : conversations;
  const loading = archiveOpen ? isLoadingArchived : isLoading;

  return (
    <div className="chat-sidebar d-flex flex-column h-100 bg-dark text-light border-end border-secondary">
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
            where the original stacked "+ New Chat" header stays as it was.
            The archive has its own title in the bar below, so the chat list
            heading steps aside while it is open. */}
        {!archiveOpen && <div className="chat-sidebar-heading" aria-hidden="true">Chats</div>}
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

      {archiveOpen ? (
        /* The archive has its own header: a back arrow to the chat list and
           the name of the folder, the way Telegram's archived chats work. */
        <div className="chat-archive-bar d-flex align-items-center gap-2 px-3 py-2">
          <Button
            variant="link"
            className="chat-archive-back p-0"
            onClick={onCloseArchive}
            aria-label="Back to chats"
            title="Back to chats"
          >
            <span aria-hidden="true">‹</span>
          </Button>
          <span className="chat-archive-title">Archived Chats</span>
        </div>
      ) : (
        /* The archive folder sits above the chat list. */
        <button
          type="button"
          className="chat-archive-entry d-flex align-items-center gap-2 w-100 border-0 text-start"
          onClick={onOpenArchive}
          aria-label="Open archived chats"
        >
          <span className="chat-archive-entry-icon" aria-hidden="true">
            <FolderIcon />
          </span>
          <span className="chat-archive-entry-label flex-grow-1">Archived Chats</span>
          {archivedCount > 0 && <span className="chat-archive-count">{archivedCount}</span>}
        </button>
      )}
      
      <div className="flex-grow-1 overflow-auto p-2" onScroll={handleScroll}>
        <ListGroup variant="flush">
          {visibleConversations.map(c => {
            // Each conversation carries the mode it was created with, so the
            // Telegram theme can show what kind of conversation the row is.
            const conversationMode = normalizeMode(c.mode);
            const isArchivedRow = isArchived(c);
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
                  <div className="chat-row-mode-label">{getModeLabel(conversationMode)}</div>
                </div>
                <Button 
                  variant="link" 
                  className="p-0 text-white-50 text-decoration-none chat-row-action"
                  title={isArchivedRow ? 'Unarchive' : 'Archive'}
                  aria-label={isArchivedRow ? 'Unarchive this conversation' : 'Archive this conversation'}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (isArchivedRow) onUnarchiveConversation(c.id);
                    else onArchiveConversation(c.id);
                  }}
                >
                  <ArchiveIcon unarchive={isArchivedRow} />
                </Button>
                <Button 
                  variant="link" 
                  className="p-0 text-white-50 text-decoration-none fs-5 chat-row-action" 
                  onClick={(e) => handleDeleteConversation(e, c.id)}
                  title="Delete"
                  aria-label="Delete this conversation"
                >
                  &times;
                </Button>
              </ListGroup.Item>
            );
          })}
        </ListGroup>
        
        {/* Loading Spinner / Text indicator */}
        {loading && (
          <div className="text-center p-3 text-secondary">
            <small>Loading...</small>
          </div>
        )}
      </div>
      
      <div className="p-3 border-top border-secondary">
        <Button variant="dark" className="w-100 text-start" onClick={() => setShowSettings(true)}>
          ⚙ Settings
        </Button>
      </div>

      {menu && (() => {
        const target = visibleConversations.find((c) => c.id === menu.id);
        if (!target) return null;
        return (
          <ConversationMenu
            x={menu.x}
            y={menu.y}
            archived={isArchived(target)}
            onClose={() => setMenu(null)}
            onArchive={() => onArchiveConversation(target.id)}
            onUnarchive={() => onUnarchiveConversation(target.id)}
            onDelete={() => handleDeleteConversation({ stopPropagation: () => {} }, target.id)}
          />
        );
      })()}
    </div>
  );
}
