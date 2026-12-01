// app/archive/page.jsx
"use client";

// The archived chats, on a page of their own: /archive.
//
// The archive is deliberately out of the way. Nothing in the chat list points
// at it any more — no folder above the chats, no badge counting what is inside
// — so the sidebar stays a plain list of current conversations. The only way
// in is Settings → Archived chats (or typing the address), and a chat that is
// archived simply disappears from the list until it is unarchived here.
//
// What the page shows is the same archive the server keeps: chats put away by
// hand and chats swept in automatically after a day without activity. Each row
// opens the chat, puts it back into the chat list (Unarchive) or deletes it.

import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Container, Form, ListGroup, Modal } from "react-bootstrap";
import ChatAvatar from "../../components/ChatAvatar";
import ConversationMenu from "../../components/ConversationMenu";
import RandomUsageChart from "../../components/RandomUsageChart";
import { formatArchivedAt } from "../../lib/archiveState";
import {
  getModeChatPath,
  getModeHomePath,
  getModeLabel,
  normalizeMode,
} from "../../lib/modes";
import { applyThemePreference, normalizeTheme } from "../../lib/theme";

// Placeholder sent in x-db-token while the server runs in test mode (TEST_MODE=true).
const TEST_MODE_TOKEN = "test-mode";

// One page of archived chats, the same size the chat list asks for.
const PAGE_SIZE = 10;

// The box-with-a-lid icon Telegram uses for "unarchive".
const UnarchiveIcon = () => (
  <svg viewBox="0 0 24 24" focusable="false" aria-hidden="true">
    <path d="M20.55 5.22l-1.39-1.68A1.47 1.47 0 0 0 17.9 3H6.1a1.47 1.47 0 0 0-1.26.54L3.46 5.22A1.99 1.99 0 0 0 3 6.5V19a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6.5c0-.46-.16-.91-.45-1.28zM12 9.5l5.5 5.5H14v2h-4v-2H6.5L12 9.5zM5.12 5l.81-1h11.94l.81 1H5.12z" />
  </svg>
);

export default function ArchivePage() {
  // Authentication, exactly like the chat page: test mode needs no password,
  // otherwise the saved token is validated against /api/settings.
  const [dbToken, setDbToken] = useState("");
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [inputPassword, setInputPassword] = useState("");
  const [authError, setAuthError] = useState("");

  const [items, setItems] = useState([]);
  const [count, setCount] = useState(0);
  const [usageRefresh, setUsageRefresh] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoaded, setIsLoaded] = useState(false);
  // "Back to chats" goes to the home page of the mode saved in settings.
  const [homePath, setHomePath] = useState("/");

  // The row whose popup menu is open (right-click / long press).
  const [menu, setMenu] = useState(null);
  const longPressTimer = useRef(null);
  const longPressFired = useRef(false);
  // Guards against a scroll burst asking for the same page twice.
  const loadingRef = useRef(false);

  // Reads the saved mode (for the way home) and the saved theme, and doubles
  // as the password check: /api/settings answers 401 for a wrong token.
  const loadSettings = useCallback(async (token) => {
    try {
      const res = await fetch("/api/settings", { headers: { "x-db-token": token } });
      if (!res.ok) return false;
      const data = await res.json();
      if (data?.settings) {
        setHomePath(getModeHomePath(normalizeMode(data.settings.mode)));
        if (data.settings.theme) {
          applyThemePreference(normalizeTheme(data.settings.theme));
        }
      }
      return true;
    } catch {
      return false;
    }
  }, []);

  const loadArchive = useCallback(async (token, offset = 0) => {
    if (!token || loadingRef.current) return;
    loadingRef.current = true;
    setIsLoading(true);
    try {
      const res = await fetch(`/api/archive?offset=${offset}&limit=${PAGE_SIZE}`, {
        headers: { "x-db-token": token },
      });
      if (!res.ok) throw new Error(`Failed to load archived chats (${res.status})`);
      const data = await res.json();
      const rows = Array.isArray(data?.items) ? data.items.filter((c) => c && c.id) : [];
      if (typeof data?.count === "number") setCount(data.count);
      setItems((prev) => {
        if (offset === 0) return rows;
        // A page is appended only once, even if the same offset is asked twice.
        const known = new Set(prev.map((c) => c.id));
        return [...prev, ...rows.filter((row) => !known.has(row.id))];
      });
      setHasMore(rows.length === PAGE_SIZE);
    } catch (err) {
      console.error(err);
      if (offset === 0) setHasMore(false);
    } finally {
      loadingRef.current = false;
      setIsLoading(false);
      setIsLoaded(true);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      const { testMode } = await fetch("/api/test-mode")
        .then((r) => (r.ok ? r.json() : { testMode: false }))
        .catch(() => ({ testMode: false }));

      const savedToken = testMode
        ? TEST_MODE_TOKEN
        : localStorage.getItem("db_access_token");

      if (cancelled) return;
      if (!savedToken) {
        setShowAuthModal(true);
        setIsLoaded(true);
        return;
      }

      const authorized = await loadSettings(savedToken);
      if (cancelled) return;
      if (!authorized && !testMode) {
        localStorage.removeItem("db_access_token");
        setShowAuthModal(true);
        setIsLoaded(true);
        return;
      }

      setDbToken(savedToken);
      loadArchive(savedToken, 0);
    })();

    return () => {
      cancelled = true;
    };
  }, [loadArchive, loadSettings]);

  const handleAuthSubmit = async (e) => {
    e.preventDefault();
    setAuthError("");
    const authorized = await loadSettings(inputPassword);
    if (!authorized) {
      setAuthError("Invalid access password");
      return;
    }
    localStorage.setItem("db_access_token", inputPassword);
    setShowAuthModal(false);
    setDbToken(inputPassword);
    loadArchive(inputPassword, 0);
  };

  const goHome = () => {
    window.location.href = homePath;
  };

  const loadMore = () => loadArchive(dbToken, items.length);

  // Infinite scroll, the same trigger the chat list uses: within 5px of the
  // bottom, ask for the next page.
  const handleScroll = (e) => {
    const { scrollTop, scrollHeight, clientHeight } = e.target;
    if (scrollHeight - scrollTop <= clientHeight + 5 && hasMore && !isLoading) {
      loadMore();
    }
  };

  // The popup menu is opened at the pointer, but never outside the window.
  const openMenu = (x, y, conversation) => {
    const width = typeof window !== "undefined" ? window.innerWidth : 800;
    const height = typeof window !== "undefined" ? window.innerHeight : 600;
    setMenu({
      id: conversation.id,
      x: Math.max(8, Math.min(x, width - 220)),
      y: Math.max(8, Math.min(y, height - 150)),
    });
  };

  useEffect(() => {
    if (!menu) return;
    const onKeyDown = (e) => {
      if (e.key === "Escape") setMenu(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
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

  // Open the chat on the route of the mode it belongs to, so the header, the
  // placeholder and the URL all match the conversation.
  const openConversation = (conversation) => {
    window.location.href = getModeChatPath(normalizeMode(conversation.mode), conversation.id);
  };

  const dropRow = (id) => {
    setItems((prev) => prev.filter((c) => c.id !== id));
    setCount((prev) => Math.max(0, prev - 1));
  };

  // Back to the chat list: the server gives the conversation its normal cache
  // expiry again and restarts the automatic one-day rule from now.
  const handleUnarchive = async (id) => {
    if (!dbToken) return;
    try {
      const res = await fetch("/api/archive", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-db-token": dbToken },
        body: JSON.stringify({ id, archived: false }),
      });
      if (!res.ok) throw new Error(`Failed to unarchive conversation (${res.status})`);
      dropRow(id);
    } catch (err) {
      console.error(err);
      // Fall back to the server's list so the page matches the truth again.
      loadArchive(dbToken, 0);
    }
  };

  const handleDelete = async (id) => {
    if (!dbToken) return;
    if (!confirm("Delete this entire conversation?")) return;
    try {
      const res = await fetch("/api/conversations", {
        method: "DELETE",
        headers: { "Content-Type": "application/json", "x-db-token": dbToken },
        body: JSON.stringify({ id }),
      });
      if (!res.ok) throw new Error(`Failed to delete conversation (${res.status})`);
      dropRow(id);
      setUsageRefresh((value) => value + 1);
    } catch (err) {
      console.error(err);
      loadArchive(dbToken, 0);
    }
  };

  const isEmpty = isLoaded && !isLoading && items.length === 0;

  return (
    <Container
      fluid
      className="chat-app-root archive-page p-0 overflow-hidden d-flex justify-content-center"
      style={{ height: "100dvh" }}
    >
      {/* Access Password Prompt Modal */}
      <Modal show={showAuthModal} backdrop="static" keyboard={false} centered>
        <Modal.Header>
          <Modal.Title>Access Required</Modal.Title>
        </Modal.Header>
        <Form onSubmit={handleAuthSubmit}>
          <Modal.Body>
            <Form.Group className="mb-3">
              <Form.Label>Access Password</Form.Label>
              <Form.Control
                type="password"
                placeholder="Enter access password"
                value={inputPassword}
                onChange={(e) => setInputPassword(e.target.value)}
                autoFocus
                required
              />
              {authError && <div className="text-danger mt-2 small">{authError}</div>}
            </Form.Group>
          </Modal.Body>
          <Modal.Footer>
            <Button variant="primary" type="submit">
              Authenticate
            </Button>
          </Modal.Footer>
        </Form>
      </Modal>

      {/* The archive pane reuses the chat list's look (chat-sidebar), so a row
          here is the same row as in the sidebar in every theme. */}
      <div className="chat-sidebar archive-pane d-flex flex-column h-100 bg-dark text-light border-end border-secondary">
        <div className="chat-archive-bar d-flex align-items-center gap-2 px-3 py-2">
          <Button
            variant="link"
            className="chat-archive-back p-0"
            onClick={goHome}
            aria-label="Back to chats"
            title="Back to chats"
          >
            <span aria-hidden="true">‹</span>
          </Button>
          <span className="chat-archive-title">Archived Chats</span>
          {count > 0 && <span className="chat-archive-count ms-auto">{count}</span>}
        </div>

        <div className="archive-hint px-3 pb-2">
          Hidden away from the chat list. A chat idle for more than a day is
          archived automatically; unarchive one to put it back.
        </div>

        <div className="flex-grow-1 overflow-auto p-2" onScroll={handleScroll}>
          <RandomUsageChart token={dbToken} refreshKey={usageRefresh} />
          <h2 className="archive-list-heading">Archived chats</h2>
          {isEmpty ? (
            <div className="archive-empty text-center px-3 py-5">
              <p className="mb-1 fw-bold">No archived chats</p>
              <p className="mb-3 small">
                Right-click a chat in the list — or long-press it on a phone — and
                choose Archive to put it here.
              </p>
              <Button variant="outline-light" size="sm" onClick={goHome}>
                Back to chats
              </Button>
            </div>
          ) : (
            <ListGroup variant="flush">
              {items.map((c) => {
                const conversationMode = normalizeMode(c.mode);
                const archivedLabel = formatArchivedAt(c.archived_at);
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
                      openConversation(c);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      openMenu(e.clientX, e.clientY, c);
                    }}
                    onTouchStart={(e) => startLongPress(e, c)}
                    onTouchEnd={cancelLongPress}
                    onTouchMove={cancelLongPress}
                    onTouchCancel={cancelLongPress}
                    className={`chat-row chat-row-${conversationMode} archive-row d-flex justify-content-between align-items-center rounded mb-1 text-light border-0 bg-dark`}
                    style={{ cursor: "pointer" }}
                  >
                    <ChatAvatar mode={conversationMode} className="chat-row-avatar" />
                    <div className="chat-row-text flex-grow-1 me-2">
                      <div className="chat-row-title text-truncate">{c.title}</div>
                      <div className="archive-row-meta">
                        {getModeLabel(conversationMode)}
                        {archivedLabel ? ` · Archived ${archivedLabel}` : ""}
                      </div>
                    </div>
                    <Button
                      variant="link"
                      className="p-0 text-white-50 text-decoration-none chat-row-action"
                      title="Unarchive"
                      aria-label="Unarchive this conversation"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleUnarchive(c.id);
                      }}
                    >
                      <UnarchiveIcon />
                    </Button>
                    <Button
                      variant="link"
                      className="p-0 text-white-50 text-decoration-none fs-5 chat-row-action"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDelete(c.id);
                      }}
                      title="Delete"
                      aria-label="Delete this conversation"
                    >
                      &times;
                    </Button>
                  </ListGroup.Item>
                );
              })}
            </ListGroup>
          )}

          {isLoading && (
            <div className="text-center p-3 text-secondary">
              <small>Loading...</small>
            </div>
          )}

          {/* Scrollable pages load on their own; this is the same request for
              keyboards and for lists too short to scroll. */}
          {hasMore && !isLoading && (
            <div className="text-center p-2">
              <Button variant="outline-light" size="sm" onClick={loadMore}>
                Load more
              </Button>
            </div>
          )}
        </div>
      </div>

      {menu && (() => {
        const target = items.find((c) => c.id === menu.id);
        if (!target) return null;
        return (
          <ConversationMenu
            x={menu.x}
            y={menu.y}
            archived
            onClose={() => setMenu(null)}
            onUnarchive={() => handleUnarchive(target.id)}
            onDelete={() => handleDelete(target.id)}
          />
        );
      })()}
    </Container>
  );
}
