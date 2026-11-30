// app/page.jsx
"use client";

import { useState, useEffect, useRef } from "react";
import { Container, Button, Form, InputGroup, Offcanvas, Modal } from "react-bootstrap";
import Sidebar from "../components/Sidebar";
import SettingsModal from "../components/SettingsModal";
import MessageNode from "../components/MessageNode";
import ChatAvatar from "../components/ChatAvatar";
import { updateReplyContent } from "../lib/replyContent";
import {
  getModeLabel,
  getModeMessages,
  getModeMaxMessages,
  modeIsReadOnlyOnDevice,
} from "../lib/modes";
import {
  isComputerDevice,
  randomModeHeaders,
} from "../lib/desktopGate";
import { applyThemePreference, normalizeTheme } from "../lib/theme";
import { readActiveTheme } from "../lib/useActiveTheme";

// Placeholder sent in x-db-token while the server runs in test mode (TEST_MODE=true).
const TEST_MODE_TOKEN = "test-mode";

const ChatInput = ({ onSend, placeholder, disabled = false }) => {
  const [input, setInput] = useState("");
  const textareaRef = useRef(null);

  const submitMessage = () => {
    if (disabled || !input.trim()) return;
    onSend(input);
    setInput("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";
  };

  const handleKeyDown = (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitMessage();
    }
  };

  return (
    <InputGroup>
      <Form.Control
        ref={textareaRef}
        as="textarea"
        rows={1}
        className="shadow-none border-secondary fs-5"
        autoFocus
        style={{ resize: "none", maxHeight: "200px", overflowY: "auto" }}
        value={input}
        onChange={(e) => {
          setInput(e.target.value);
          e.target.style.height = "auto";
          e.target.style.height = `${e.target.scrollHeight}px`;
        }}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        disabled={disabled}
      />
      <Button
        variant="primary"
        className="chat-send-button px-3 px-md-4 fw-bold"
        onClick={submitMessage}
        disabled={disabled}
        aria-label="Send message"
        title="Send message (Enter)"
      >
        <span className="chat-send-label">Send</span>
        <svg className="chat-send-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path
            fill="currentColor"
            d="M3.4 20.4 20.6 12.5c.8-.4.8-1.6 0-2L3.4 2.6c-.7-.3-1.4.3-1.3 1l1 5.6 9.6 1.6-9.6 1.6-1 5.6c-.1.7.6 1.3 1.3 1Z"
          />
        </svg>
      </Button>
    </InputGroup>
  );
};

export default function App({ routeMode = "default" }) {
  const [conversations, setConversations] = useState([]);
  const [activeConversation, setActiveConversation] = useState(null);
  const [messages, setMessages] = useState({});
  const [currentId, setCurrentId] = useState(null);
  const [showSettings, setShowSettings] = useState(false);
  // When true, the Settings dialog pops its Mode dropdown open on open.
  // Set by the Ctrl+Shift+P handler and cleared when the dialog closes.
  const [openModeDropdown, setOpenModeDropdown] = useState(false);
  const [showMobileMenu, setShowMobileMenu] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  // Whether the device behaves like a computer. The computer-only gate for
  // random mode is currently DISABLED: the cursor/pointer detection in
  // lib/desktopGate.js is commented out (kept for later), so isComputerDevice()
  // reports every device — phones included — as a computer and random mode is
  // fully usable everywhere. This state and the read-only wiring below are
  // kept so the gate can be restored by uncommenting that detection.
  const [isComputer, setIsComputer] = useState(() => isComputerDevice());

  // Authentication Modal State
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [inputPassword, setInputPassword] = useState("");
  const [authError, setAuthError] = useState("");

  // Pagination states
  const [hasMoreConv, setHasMoreConv] = useState(true);
  const [isLoadingConv, setIsLoadingConv] = useState(false);

  // The archive (Telegram-style): conversations the user put away by hand, and
  // conversations that went idle for more than a day and were archived
  // automatically.
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archivedConversations, setArchivedConversations] = useState([]);
  const [archivedCount, setArchivedCount] = useState(0);
  const [hasMoreArchived, setHasMoreArchived] = useState(false);
  const [isLoadingArchived, setIsLoadingArchived] = useState(false);

  const isInitializedRef = useRef(false);

  // A mode-specific route already tells us which copy to show; on the default
  // route, wait for the saved mode from settings so the default wording does
  // not flash before (for example) Russian mode is known.
  const [modeResolved, setModeResolved] = useState(routeMode !== "default");

  const [settings, setSettings] = useState({
    model: "",
    dbToken: "",
    mode: routeMode,
  });

  const modePrefix = (mode) => mode === "default" ? "" : mode === "grammar" ? "/russian" : `/${mode}`;
  const homePath = modePrefix(routeMode) || "/";
  const pageMode = routeMode === "default" ? settings.mode : routeMode;
  // An archived conversation is not in the chat list any more, but it can
  // still be open — so both lists are searched for it.
  const findConversation = (id) =>
    conversations.find((conversation) => conversation.id === id) ||
    archivedConversations.find((conversation) => conversation.id === id);
  const getConversationMode = (id) => findConversation(id)?.mode || pageMode;
  const chatPath = (id, mode = pageMode) =>
    `${modePrefix(mode)}/chat/${id}`;

  // A conversation can have a different mode than the route it was opened on;
  // prefer the conversation's saved mode, otherwise use the page's mode.
  const requestedMode =
    (activeConversation && getConversationMode(activeConversation)) || pageMode;
  const mode = requestedMode;
  const uiMode = modeResolved ? mode : null;
  // Random mode works like any other conversation on every device, phones
  // included. While the gate in lib/desktopGate.js is disabled, isComputer is
  // always true, so this is always false; the read-only wiring (composer,
  // message actions, notice) is kept for restoring the gate later.
  const randomReadOnly = modeIsReadOnlyOnDevice(mode, isComputer);

  const endOfMessagesRef = useRef(null);

  const fetchRemoteSettings = async (token) => {
    try {
      const res = await fetch("/api/settings", {
        headers: { "x-db-token": token },
      });
      if (!res.ok) throw new Error("Invalid password");

      const data = await res.json();
      if (data.settings) {
        // The root route can use the saved mode directly. Don't force a full
        // page navigation to /russian or /practical just to learn the mode —
        // the route and the settings request are enough to initialize the UI.
        // A saved random mode applies on every device; it is only read-only
        // where randomReadOnly is true.
        const initialMode =
          typeof window !== "undefined" && window.location.pathname === "/"
            ? data.settings.mode || routeMode
            : routeMode;
        const resolvedTheme = normalizeTheme(data.settings.theme);
        setSettings({
          dbToken: token,
          model: data.settings.model ?? "gemini-3.8-flash",
          mode: initialMode,
          theme: resolvedTheme,
        });
        applyThemePreference(resolvedTheme);
      } else {
        setSettings((prev) => ({ ...prev, dbToken: token, mode: routeMode }));
      }
      setModeResolved(true);
      return true;
    } catch {
      return false;
    }
  };

  const handleOpenSettings = async () => {
    if (settings.dbToken) {
      // Refresh model and theme from server, but don't reset mode — mode is
      // per-conversation and only resets on page refresh or new chat.
      try {
        const res = await fetch("/api/settings", {
          headers: { "x-db-token": settings.dbToken },
        });
        if (res.ok) {
          const data = await res.json();
          if (data.settings) {
            const serverTheme = data.settings.theme
              ? normalizeTheme(data.settings.theme)
              : undefined;
            setSettings((prev) => ({
              ...prev,
              ...(data.settings.model ? { model: data.settings.model } : {}),
              ...(serverTheme ? { theme: serverTheme } : {}),
            }));
            if (serverTheme) {
              applyThemePreference(serverTheme);
            }
          }
        }
      } catch {
        // ignore — just show modal with current settings
      }
    }
    setShowSettings(true);
  };

  // Ctrl+Shift+P toggles the settings dialog (the "settings mode"). While it
  // is open, 1/2/3 switch the common modes; 4 selects random mode (available on
  // every device, phones included).
  useEffect(() => {
    const onKeyDown = (e) => {
      if (!e.ctrlKey || !e.shiftKey || e.altKey || e.repeat) return;
      if (e.key.toLowerCase() !== "p") return;
      e.preventDefault();
      // Don't pop settings over the password prompt.
      if (showAuthModal) return;
      if (showSettings) {
        setShowSettings(false);
        setOpenModeDropdown(false);
      } else {
        // Open Settings and pop the Mode dropdown (Default / Russian /
        // Short) open inside it right away.
        setOpenModeDropdown(true);
        handleOpenSettings();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showSettings, showAuthModal, handleOpenSettings]);

  const initializeApp = async (token) => {
    loadConversations(token, 0);
    // The archive folder in the sidebar shows how many conversations are in
    // it, so the count is fetched up front.
    loadArchivedCount(token);

    const pathname = window.location.pathname;
    const params = new URLSearchParams(window.location.search);
    let urlId = params.get("chat");

    if (pathname.startsWith("/random/chat/")) {
      urlId = pathname.split("/random/chat/")[1];
    } else if (pathname.startsWith("/russian/chat/")) {
      urlId = pathname.split("/russian/chat/")[1];
    } else if (pathname.startsWith("/practical/chat/")) {
      urlId = pathname.split("/practical/chat/")[1];
    } else if (pathname.startsWith("/chat/")) {
      urlId = pathname.split("/chat/")[1];
    }

    if (urlId) {
      loadMessages(token, urlId);
    }
    isInitializedRef.current = true;
  };

  useEffect(() => {
    setIsComputer(isComputerDevice());

    // In test mode (TEST_MODE=true on the server) no password is needed. Skip
    // the prompt and use a placeholder token, which is never stored locally.
    fetch("/api/test-mode")
      .then((r) => (r.ok ? r.json() : { testMode: false }))
      .catch(() => ({ testMode: false }))
      .then(({ testMode }) => {
        if (testMode) {
          setSettings((prev) => ({ ...prev, dbToken: TEST_MODE_TOKEN }));
          initializeApp(TEST_MODE_TOKEN);
          fetchRemoteSettings(TEST_MODE_TOKEN);
          return;
        }

        const savedToken = localStorage.getItem("db_access_token");
        if (!savedToken) {
          setShowAuthModal(true);
        } else {
          // The token is already stored locally; make it available to the UI and
          // start list/history requests while settings validation is in flight.
          setSettings((prev) => ({ ...prev, dbToken: savedToken }));
          initializeApp(savedToken);
          fetchRemoteSettings(savedToken).then((success) => {
            if (!success) {
              localStorage.removeItem("db_access_token");
              setShowAuthModal(true);
            }
          });
        }
      });

    const handleSaveEdit = async (e) => {
      const { id, content } = e.detail;
      await fetch("/api/messages", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-db-token": settings.dbToken },
        body: JSON.stringify({ id, content }),
      });
      setMessages((prev) => ({ ...prev, [id]: { ...prev[id], content } }));
    };
    window.addEventListener("save-message-edit", handleSaveEdit);
    return () => window.removeEventListener("save-message-edit", handleSaveEdit);
  }, []);

  const handleAuthSubmit = async (e) => {
    e.preventDefault();
    setAuthError("");
    const success = await fetchRemoteSettings(inputPassword);
    if (success) {
      localStorage.setItem("db_access_token", inputPassword);
      setShowAuthModal(false);
      initializeApp(inputPassword);
    } else {
      setAuthError("Invalid access password");
    }
  };

  useEffect(() => {
    if (!isInitializedRef.current) return;

    if (activeConversation) {
      window.history.pushState(
        {},
        "",
        chatPath(activeConversation, getConversationMode(activeConversation))
      );
    } else {
      window.history.pushState({}, "", homePath);
    }
  }, [activeConversation, conversations, pageMode]);

  const loadConversations = (dbToken, offset = 0) => {
    setIsLoadingConv(true);
    fetch(`/api/conversations?offset=${offset}&limit=10`, { headers: { "x-db-token": dbToken } })
      .then(async (r) => {
        if (!r.ok) {
          throw new Error(`Failed to load conversations (${r.status})`);
        }
        return r.json();
      })
      .then((data) => {
        // Guard against phantom rows (e.g. conversations whose Redis hash
        // expired but whose ID lingered in the index). Random-mode
        // conversations are listed exactly like every other conversation, on
        // every device, and open fully usable on a phone too.
        const rows = Array.isArray(data) ? data.filter((c) => c && c.id) : [];

        if (offset === 0) {
          setConversations(rows);
        } else {
          setConversations((prev) => [...prev, ...rows]);
        }
        setHasMoreConv(rows.length === 10);
      })
      .catch((err) => {
        console.error(err);
        if (offset === 0) setHasMoreConv(false);
      })
      .finally(() => setIsLoadingConv(false));
  };

  // The archived conversations. The endpoint also reports how many there are
  // in total, which the sidebar shows as a badge on the archive folder.
  const loadArchivedConversations = (dbToken, offset = 0) => {
    setIsLoadingArchived(true);
    fetch(`/api/archive?offset=${offset}&limit=10`, { headers: { "x-db-token": dbToken } })
      .then(async (r) => {
        if (!r.ok) {
          throw new Error(`Failed to load archived conversations (${r.status})`);
        }
        return r.json();
      })
      .then((data) => {
        const rows = Array.isArray(data?.items) ? data.items.filter((c) => c && c.id) : [];
        if (typeof data?.count === "number") setArchivedCount(data.count);
        if (offset === 0) {
          setArchivedConversations(rows);
        } else {
          setArchivedConversations((prev) => [...prev, ...rows]);
        }
        setHasMoreArchived(rows.length === 10);
      })
      .catch((err) => {
        console.error(err);
        if (offset === 0) setHasMoreArchived(false);
      })
      .finally(() => setIsLoadingArchived(false));
  };

  // Just the number of archived conversations, for the badge on the archive
  // folder. No rows are hydrated for this.
  const loadArchivedCount = (dbToken) => {
    fetch(`/api/archive?limit=0`, { headers: { "x-db-token": dbToken } })
      .then(async (r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && typeof data.count === "number") setArchivedCount(data.count);
      })
      .catch(() => {
        // The badge is a nicety — ignore a failed count.
      });
  };

  const handleOpenArchive = () => {
    setArchiveOpen(true);
    loadArchivedConversations(settings.dbToken, 0);
  };

  const handleCloseArchive = () => {
    setArchiveOpen(false);
  };

  // Move a conversation into the archive (or take it out again). The server
  // keeps the truth; the lists are updated here so the UI reacts at once.
  const handleArchiveConversation = async (id, archived) => {
    if (!settings.dbToken) return;
    const source = findConversation(id);
    try {
      const res = await fetch("/api/archive", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-db-token": settings.dbToken,
        },
        body: JSON.stringify({ id, archived }),
      });
      if (!res.ok) throw new Error(`Failed to archive conversation (${res.status})`);

      if (archived) {
        setConversations((prev) => prev.filter((c) => c.id !== id));
        setArchivedConversations((prev) => {
          const row = prev.find((c) => c.id === id) ||
            (source ? { ...source, archived: true } : null);
          if (!row) return prev;
          return [{ ...row, archived: true }, ...prev.filter((c) => c.id !== id)];
        });
        setArchivedCount((prev) => prev + 1);
      } else {
        setArchivedConversations((prev) => prev.filter((c) => c.id !== id));
        setConversations((prev) => {
          const row = prev.find((c) => c.id === id) ||
            (source ? { ...source, archived: false } : null);
          if (!row) return prev;
          return [{ ...row, archived: false }, ...prev.filter((c) => c.id !== id)];
        });
        setArchivedCount((prev) => Math.max(0, prev - 1));
      }
    } catch (err) {
      console.error(err);
      // Fall back to the server's list so the UI matches the truth again.
      loadArchivedConversations(settings.dbToken, 0);
      loadConversations(settings.dbToken, 0);
    }
  };

  const loadMessages = (dbToken, convId) => {
    fetch(`/api/messages?conversationId=${convId}`, { headers: { "x-db-token": dbToken } })
      .then(async (r) => {
        const data = await r.json().catch(() => null);
        if (!r.ok) {
          const err = new Error(data?.error || `Failed to load messages (${r.status})`);
          err.status = r.status;
          err.conversationExpired = data?.error === "conversation_expired";
          throw err;
        }
        return data;
      })
      .then((data) => {
        if (!data || data.error) return;
        const msgMap = {};
        let lastId = null;
        data.forEach((m) => {
          msgMap[m.id] = m;
          lastId = m.id;
        });
        setMessages(msgMap);
        setCurrentId(lastId);
        setActiveConversation(convId);
        setShowMobileMenu(false);
      })
      .catch((err) => {
        console.error(err);
        // The conversation's data expired server-side: drop the phantom entry
        // from the sidebar and clear the view instead of showing a stale chat.
        if (err.conversationExpired || err.status === 404) {
          setConversations((prev) => prev.filter((c) => c.id !== convId));
          if (activeConversation === convId) {
            setActiveConversation(null);
            setMessages({});
            setCurrentId(null);
          }
          // Clean the expired ID out of the URL as well.
          if (
            typeof window !== "undefined" &&
            (window.location.pathname.startsWith("/chat/") ||
              window.location.pathname.startsWith("/random/chat/") ||
              window.location.pathname.startsWith("/russian/chat/") ||
              window.location.pathname.startsWith("/practical/chat/") ||
              new URLSearchParams(window.location.search).get("chat"))
          ) {
            window.history.replaceState({}, "", homePath);
          }
        }
      });
  };

  const handleNewChat = () => {
    setActiveConversation(null);
    setMessages({});
    setCurrentId(null);
    setShowMobileMenu(false);
    setSettings((prev) => ({
      ...prev,
      mode: routeMode === "default" ? prev.mode : routeMode,
    }));
  };

  const handleDeleteConversation = async (e, id) => {
    e.stopPropagation();
    if (!confirm("Delete this entire conversation?")) return;
    await fetch("/api/conversations", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", "x-db-token": settings.dbToken },
      body: JSON.stringify({ id }),
    });
    setConversations((prev) => prev.filter((c) => c.id !== id));
    setArchivedConversations((prev) => prev.filter((c) => c.id !== id));
    if (activeConversation === id) handleNewChat();
  };

  const saveSettings = async () => {
    try {
      const resolvedTheme = normalizeTheme(settings.theme ?? readActiveTheme());
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-db-token": settings.dbToken,
        },
        body: JSON.stringify({
          model: settings.model,
          mode: settings.mode,
          theme: resolvedTheme,
        }),
      });

      if (!res.ok) {
        alert("Failed to sync settings to Redis.");
        return;
      }
      setShowSettings(false);
    } catch (err) {
      alert(`Error updating settings: ${err.message}`);
    }
  };

  const getActivePath = () => {
    const path = [];
    let curr = currentId;
    while (curr && messages[curr]) {
      path.unshift(messages[curr]);
      curr = messages[curr].parent_id;
    }
    return path;
  };

  const scrollToBottom = () => endOfMessagesRef.current?.scrollIntoView({ behavior: "smooth" });
  useEffect(() => {
    scrollToBottom();
  }, [currentId]);

  const generateId = () => Math.random().toString(36).substring(2, 15);

  const sendMessage = async (text = null) => {
    if (!text?.trim() || !settings.dbToken) {
      if (!settings.dbToken) alert("Please authenticate first.");
      return;
    }
    // Guard kept from the computer-only gate (currently disabled, so this is
    // never true): when randomReadOnly is on, never send from that device.
    if (randomReadOnly) return;

    const content = text;
    let convId = activeConversation;
    const isNewConv = !convId;

    if (isNewConv) {
      convId = generateId();
    }

    // Determine the mode for this conversation:
    // - New conversations use the active route mode or the saved mode on "/".
    // - Existing conversations keep the mode they were created with.
    const conversationMode = isNewConv
      ? (routeMode !== "default" ? routeMode : settings.mode)
      : getConversationMode(convId);
    // Enforce the short-conversation cap before anything is added locally —
    // bailing out afterwards would leave a phantom empty turn on screen.
    const maxMessages = getModeMaxMessages(conversationMode);
    if (Number.isFinite(maxMessages) && getActivePath().length >= maxMessages) {
      return;
    }

    const parentId = currentId;
    const userMsgId = generateId();
    const botMsgId = generateId();

    // Add the new turn with a functional update so a message sent in the same
    // tick as another update (a streamed chunk, a deletion) is never dropped —
    // building from the render-time snapshot used to resurrect messages that
    // had just been deleted and lose concurrent stream writes.
    const addedMessages = {
      [userMsgId]: { id: userMsgId, parent_id: parentId, role: "user", content },
      [botMsgId]: { id: botMsgId, parent_id: userMsgId, role: "assistant", content: "" },
    };
    setMessages((prev) => ({ ...prev, ...addedMessages }));
    setCurrentId(botMsgId);
    // The prompt only needs the ancestry of the new turn, so the render-time
    // snapshot plus the added turn is enough — no need to wait a render.
    const newMsgs = { ...messages, ...addedMessages };

    const title = content ? content.substring(0, 30) + (content.length > 30 ? "..." : "") : "New Chat";
    if (isNewConv) {
      setActiveConversation(convId);
      setConversations((prev) => [{ id: convId, title, mode: conversationMode }, ...prev]);
    }

    // Send the mode's context to the LLM. Default/grammar/random keep the full
    // active chain; short conversation mode caps it.
    // Random mode sends no system prompt at all — the server drops it there.
    const path = getModeMessages(conversationMode, newMsgs, userMsgId);

    try {
      if (isNewConv) {
        await fetch("/api/conversations", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-db-token": settings.dbToken,
            // Unlock header kept from the computer-only gate; the server-side
            // check is currently disabled (see lib/desktopGate.js).
            ...randomModeHeaders(conversationMode, isComputer),
          },
          body: JSON.stringify({ id: convId, title, mode: conversationMode }),
        });
      }

      const response = await fetch("/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-db-token": settings.dbToken,
          ...randomModeHeaders(conversationMode, isComputer),
        },
        body: JSON.stringify({
          messages: path,
          userMsgId,
          botMsgId,
          parentId,
          conversationId: convId,
          model: settings.model,
          mode: conversationMode,
        }),
      });

      if (!response.ok) {
        throw new Error(`Server returned status ${response.status}`);
      }

      const source = new EventSource(`/api/chatstream?id=${botMsgId}&dbToken=${encodeURIComponent(settings.dbToken)}`);

      // Keep the text with its stream so switching away and back between
      // chunks doesn't lose the prefix of an in-progress reply.
      let streamedText = "";
      source.onmessage = (e) => {
        streamedText += JSON.parse(e.data);
        const content = streamedText;
        setMessages((prev) => updateReplyContent(prev, botMsgId, () => content));
      };

      source.onerror = () => {
        source.close();
        setMessages((prev) => updateReplyContent(prev, botMsgId, (content) =>
          content || streamedText || "⚠️ **Network Error:** Connection lost to the stream."
        ));
      };
    } catch (error) {
      setMessages((prev) => updateReplyContent(prev, botMsgId, () =>
        `⚠️ **Network Error:** Failed to send message.\n\n\`${error.message}\``
      ));
    }
  };

  const handleCopy = (text) => navigator.clipboard.writeText(text);

  const handleBranch = async (msgId) => {
    if (!settings.dbToken) return;
    const path = [];
    let curr = msgId;
    while (curr && messages[curr]) {
      path.unshift(messages[curr]);
      curr = messages[curr].parent_id;
    }

    const newConvId = generateId();
    const sourceConv = conversations.find((c) => c.id === activeConversation);
    const title = "Branch: " + (sourceConv?.title || "New");
    const branchMode = sourceConv?.mode || "default";

    try {
      await fetch("/api/conversations", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-db-token": settings.dbToken,
          ...randomModeHeaders(branchMode, isComputer),
        },
        body: JSON.stringify({ id: newConvId, title, mode: branchMode }),
      });

      const newMessages = [];
      let lastNewId = null;
      const idMap = {};
      let time = Date.now();

      for (const m of path) {
        const newId = generateId();
        idMap[m.id] = newId;
        newMessages.push({
          id: newId,
          conversation_id: newConvId,
          parent_id: m.parent_id ? idMap[m.parent_id] : null,
          role: m.role,
          content: m.content,
          created_at: time++,
        });
        lastNewId = newId;
      }

      await fetch("/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-db-token": settings.dbToken },
        body: JSON.stringify({ messages: newMessages }),
      });

      setConversations((prev) => [{ id: newConvId, title, mode: branchMode }, ...prev]);
      setActiveConversation(newConvId);

      const msgMap = {};
      newMessages.forEach((m) => (msgMap[m.id] = m));
      // Branching deliberately swaps the whole view to the copied history.
      setMessages(() => msgMap);
      setCurrentId(lastNewId);
    } catch {
      alert("Network Error: Could not branch conversation.");
    }
  };

  const deleteMessage = async (msgId) => {
    if (!confirm("Delete this message?")) return false;

    const msgToDelete = messages[msgId];
    const parentId = msgToDelete ? msgToDelete.parent_id : null;

    try {
      await fetch("/api/messages", {
        method: "DELETE",
        headers: { "Content-Type": "application/json", "x-db-token": settings.dbToken },
        body: JSON.stringify({ id: msgId }),
      });
    } catch (error) {
      console.warn("Local deletion only:", error);
    }

    // Functional update: children of the deleted message are re-parented to
    // its parent, and nothing else in the map is rebuilt from a stale
    // snapshot — leaving it to object-form state used to resurrect just-
    // deleted messages and drop in-flight stream chunks.
    setMessages((prev) => {
      const next = {};
      for (const [id, m] of Object.entries(prev)) {
        if (id === msgId) continue;
        next[id] = m.parent_id === msgId ? { ...m, parent_id: parentId } : m;
      }
      return next;
    });

    if (currentId === msgId) {
      setCurrentId(parentId);
    }

    return true;
  };

  const getSiblings = (msgId, parentId) => {
    const siblings = Object.values(messages).filter((m) => m.parent_id === parentId);
    return { siblings, index: siblings.findIndex((m) => m.id === msgId) };
  };

  const switchBranch = (siblingId) => {
    let leaf = siblingId,
      found = true;
    while (found) {
      const child = Object.values(messages).find((m) => m.parent_id === leaf);
      if (child) leaf = child.id;
      else found = false;
    }
    setCurrentId(leaf);
  };

  const activePath = getActivePath();
  const maxMessages = getModeMaxMessages(mode);
  const conversationLimitReached =
    Number.isFinite(maxMessages) && activePath.length >= maxMessages;

  return (
    <Container fluid className="chat-app-root p-0 overflow-hidden d-flex" style={{ height: "100dvh" }}>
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

      {/* Desktop Sidebar */}
      <div
        className={`chat-sidebar-shell d-none d-md-block flex-shrink-0${sidebarCollapsed ? " is-collapsed" : ""}`}
        style={{ width: sidebarCollapsed ? "56px" : "280px" }}
      >
        {sidebarCollapsed ? (
          <div className="chat-sidebar-rail h-100 bg-dark border-end border-secondary p-2 d-flex justify-content-center align-items-start">
            <Button variant="outline-light" size="sm" onClick={() => setSidebarCollapsed(false)} aria-label="Expand sidebar" title="Expand sidebar">
              <span aria-hidden="true">›</span>
            </Button>
          </div>
        ) : (
        <Sidebar
          conversations={conversations}
          archivedConversations={archivedConversations}
          archiveOpen={archiveOpen}
          onOpenArchive={handleOpenArchive}
          onCloseArchive={handleCloseArchive}
          onArchiveConversation={(id) => handleArchiveConversation(id, true)}
          onUnarchiveConversation={(id) => handleArchiveConversation(id, false)}
          archivedCount={archivedCount}
          activeConversation={activeConversation}
          handleNewChat={handleNewChat}
          loadMessages={loadMessages}
          handleDeleteConversation={handleDeleteConversation}
          setShowSettings={handleOpenSettings}
          dbToken={settings.dbToken}
          loadMore={() => loadConversations(settings.dbToken, conversations.length)}
          hasMore={hasMoreConv}
          isLoading={isLoadingConv}
          loadMoreArchived={() => loadArchivedConversations(settings.dbToken, archivedConversations.length)}
          archivedHasMore={hasMoreArchived}
          isLoadingArchived={isLoadingArchived}
          onCollapse={() => setSidebarCollapsed(true)}
        />
        )}
      </div>

      {/* Mobile Sidebar */}
      <Offcanvas
        show={showMobileMenu}
        onHide={() => setShowMobileMenu(false)}
        placement="start"
        className="chat-mobile-sidebar bg-dark text-light w-75"
      >
        <Offcanvas.Header closeButton closeVariant="white">
          <Offcanvas.Title>Chats</Offcanvas.Title>
        </Offcanvas.Header>
        <Offcanvas.Body className="p-0">
          <Sidebar
            conversations={conversations}
            archivedConversations={archivedConversations}
            archiveOpen={archiveOpen}
            onOpenArchive={handleOpenArchive}
            onCloseArchive={handleCloseArchive}
            onArchiveConversation={(id) => handleArchiveConversation(id, true)}
            onUnarchiveConversation={(id) => handleArchiveConversation(id, false)}
            archivedCount={archivedCount}
            activeConversation={activeConversation}
            handleNewChat={handleNewChat}
            loadMessages={loadMessages}
            handleDeleteConversation={handleDeleteConversation}
            setShowSettings={handleOpenSettings}
            dbToken={settings.dbToken}
            loadMore={() => loadConversations(settings.dbToken, conversations.length)}
            hasMore={hasMoreConv}
            isLoading={isLoadingConv}
            loadMoreArchived={() => loadArchivedConversations(settings.dbToken, archivedConversations.length)}
            archivedHasMore={hasMoreArchived}
            isLoadingArchived={isLoadingArchived}
          />
        </Offcanvas.Body>
      </Offcanvas>

      <SettingsModal
        show={showSettings}
        onHide={() => {
          setShowSettings(false);
          setOpenModeDropdown(false);
        }}
        settings={settings}
        setSettings={setSettings}
        onSave={saveSettings}
        routeMode={routeMode}
        openModeDropdown={openModeDropdown}
        randomModeAvailable={isComputer}
      />

      {/* Main Area */}
      <div className="chat-main d-flex flex-column bg-white h-100 flex-grow-1 position-relative">
        <div className="chat-mobile-bar d-md-none p-2 border-bottom d-flex align-items-center bg-light">
          <Button variant="outline-dark" size="sm" onClick={() => setShowMobileMenu(true)}>
            ☰ Menu
          </Button>
          <span className="ms-3 fw-bold">Chat</span>
        </div>

        {/* Chat header: the Telegram theme styles this as the contact bar
            (avatar, title, last-seen line); other themes hide it entirely and
            keep their original layout without it. */}
        <div className="chat-header align-items-center">
          {/* The contact-bar avatar shows the conversation's mode, matching the
              row it was opened from in the chat list. */}
          <ChatAvatar mode={mode} className="chat-header-avatar" />
          <div className="chat-header-text">
            <div className="chat-header-title">{settings.model || 'Chat'}</div>
            <div className="chat-header-status">
              {`${getModeLabel(mode)}${activePath.length > 0
                ? ` · ${activePath.length} message${activePath.length === 1 ? '' : 's'}`
                : ''}`}
            </div>
          </div>
        </div>

        {/* No top padding here or on the messages container: it would
            stay pinned as a strip above a stuck message header. The
            first message sits flush at the absolute top of the page,
            so its sticky header can pin there with no gap above it. */}
        {/* Full-bleed message list: no horizontal padding here so a user
            message's white band can run edge to edge. Each row supplies its
            own readable column (see .message-row-inner). */}
        <div className="chat-messages flex-grow-1 overflow-auto pb-3 pb-md-4 bg-light">
          {activePath.length === 0 ? (
            <div className="h-100 d-flex justify-content-center align-items-center px-3">
              <h3 className="text-muted">
                {uiMode === null
                  ? ""
                  : uiMode === "grammar"
                    ? "Russian mode — исправьте грамматику"
                    : uiMode === "practical"
                      ? "Short conversation mode — concise replies, up to 5 exchanges"
                      : uiMode === "random"
                        ? "Random mode — no system prompt, ask anything"
                        : "Please only talk about coding"}
              </h3>
            </div>
          ) : (
            <div className="conversation-rows">
              {activePath.map((msg) => {
                const { siblings, index } = getSiblings(msg.id, msg.parent_id);
                return (
                  <MessageNode
                    key={msg.id}
                    msg={msg}
                    siblings={siblings}
                    index={index}
                    switchBranch={switchBranch}
                    handleCopy={handleCopy}
                    handleBranch={handleBranch}
                    deleteMessage={deleteMessage}
                    modelName={settings.model}
                    readOnly={randomReadOnly}
                  />
                );
              })}
              <div ref={endOfMessagesRef} />
            </div>
          )}
        </div>

        <div className="chat-composer-shell p-3 bg-white border-top">
          <Container className="px-0" style={{ maxWidth: "800px" }}>
            {conversationLimitReached && (
              <div className="alert alert-info py-2 mb-2" role="status">
                This conversation has reached its limit of 5 exchanges (10 messages). Start a new conversation to continue.
              </div>
            )}
            {randomReadOnly && (
              <div className="alert alert-info py-2 mb-2" role="status">
                Random mode is read-only on this device. Open this chat on a computer to send messages.
              </div>
            )}
            <ChatInput
              // Re-mount when the UI mode becomes known so the placeholder is
              // right from the first paint instead of updating in place.
              key={`${activeConversation || "new-chat"}:${uiMode ?? "pending"}`}
              onSend={(text) => sendMessage(text)}
              placeholder={
                randomReadOnly
                  ? "Random mode is read-only on this device"
                  : uiMode === null
                    ? ""
                    : uiMode === "grammar"
                      ? "Введите текст для исправления"
                      : uiMode === "practical"
                        ? "Say something — short conversational replies"
                        : uiMode === "random"
                          ? "Ask anything — no system prompt"
                          : "Please only talk about coding"
              }
              disabled={conversationLimitReached || randomReadOnly}
            />
          </Container>
        </div>
      </div>
    </Container>
  );
}
