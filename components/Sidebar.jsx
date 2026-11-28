'use client';
import { Button, ListGroup } from 'react-bootstrap';
import ChatAvatar from './ChatAvatar';
import { getModeLabel, normalizeMode } from '../lib/modes';

export default function Sidebar({ 
  conversations, 
  activeConversation, 
  handleNewChat, 
  loadMessages, 
  handleDeleteConversation, 
  setShowSettings,
  dbToken,
  loadMore,
  hasMore,
  isLoading,
  onCollapse
}) {

  // Infinite scroll trigger function
  const handleScroll = (e) => {
    const { scrollTop, scrollHeight, clientHeight } = e.target;
    // Buffer of 5 pixels to trigger load
    if (scrollHeight - scrollTop <= clientHeight + 5 && hasMore && !isLoading) {
      loadMore();
    }
  };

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
            where the original stacked "+ New Chat" header stays as it was. */}
        <div className="chat-sidebar-heading" aria-hidden="true">Chats</div>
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
        <ListGroup variant="flush">
          {conversations.map(c => {
            // Each conversation carries the mode it was created with, so the
            // Telegram theme can show what kind of conversation the row is.
            const conversationMode = normalizeMode(c.mode);
            return (
              <ListGroup.Item 
                as="div"
                key={c.id} 
                action 
                onClick={() => loadMessages(dbToken, c.id)}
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
                  className="p-0 text-white-50 text-decoration-none fs-5" 
                  onClick={(e) => handleDeleteConversation(e, c.id)}
                >
                  &times;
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
      
      <div className="p-3 border-top border-secondary">
        <Button variant="dark" className="w-100 text-start" onClick={() => setShowSettings(true)}>
          ⚙ Settings
        </Button>
      </div>
    </div>
  );
}
