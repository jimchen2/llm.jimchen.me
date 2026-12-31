// app/page.jsx
"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { Container, Button, Form, InputGroup, Offcanvas, Modal } from "react-bootstrap";
import Sidebar from "../components/Sidebar";
import SettingsPanel from "../components/SettingsPanel";
import MessageNode from "../components/MessageNode";
import ChatAvatar from "../components/ChatAvatar";
import {
  updateReplyContent,
  updateReplyModel,
  attachReplyDiagnostic,
  setReplyRecovery,
} from "../lib/replyContent";
import {
  buildDiagnostic,
  createRequestId,
  formatDiagnosticReport,
  summarizeDiagnostic,
  timedFetch,
} from "../lib/diagnostics";
import { deliverSend } from "../lib/chatSend";
import { createConnectionMonitor } from "../lib/resilience";
import { buildBranchMessages, getBranchMode } from "../lib/branching";
import {
  getModeChatPath,
  getModeHomePath,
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
import {
  DRAFT_STORAGE_KEY,
  adoptDraft,
  fetchServerDraft,
  flushPendingDraftSync,
  readDraft,
  readDraftEnvelope,
  reconcileDrafts,
  syncDraftToServer,
  writeDraft,
} from "../lib/drafts";

// Placeholder sent in x-db-token while the server runs in test mode (TEST_MODE=true).
const TEST_MODE_TOKEN = "test-mode";

// The prompt composer at the bottom of the chat. Its unsent text is the
// one unified draft (see lib/drafts): the same text in every chat, mode and
// device — switching chats or modes never swaps it for another draft, and
// sending the message clears it everywhere.
//
// When `editing` is set ({ id, content }) the composer switches to
// Telegram-style editing: the message's text drops into this box (the bar
// above it says what is being edited), Enter or Save writes it back, and Esc
// cancels. The unified draft is untouched underneath — it reappears the
// moment the edit ends.
const ChatInput = ({ onSend, placeholder, disabled = false, inputRef, dbToken = "", editing = null, onCancelEdit, onSaveEdit }) => {
  // Start from the locally cached draft so the box paints instantly; the
  // server copy is reconciled in below once the token is known.
  const [input, setInput] = useState(() => readDraft());
  // The text of the message being edited. Kept separate from the draft so
  // neither can clobber the other: typing here never writes the draft, and
  // draft syncs never overwrite what is being edited.
  const [editText, setEditText] = useState("");
  const textareaRef = useRef(null);
  // True once the user has typed (or sent) in this mount: a late-arriving
  // server draft must never overwrite those keystrokes.
  const userEditedRef = useRef(false);

  // Whatever the box shows right now: the edit in progress, or the draft.
  const shownValue = editing ? editText : input;

  const setRefs = useCallback(
    (node) => {
      textareaRef.current = node;
      if (typeof inputRef === "function") {
        inputRef(node);
      } else if (inputRef) {
        inputRef.current = node;
      }
    },
    [inputRef]
  );

  // Keep the textarea tall enough for whatever it holds — a restored
  // multi-line draft on mount, the text as it grows, the message dropped
  // in for editing, and the empty state after a send.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [shownValue]);

  // Edit starts: seed the box with the message's text. The unified draft
  // below is left alone; it reappears the moment the edit ends.
  const pendingCaretRef = useRef(false);
  useEffect(() => {
    if (!editing) return;
    pendingCaretRef.current = true;
    setEditText(editing.content);
  }, [editing]);

  // Once the seeded text has actually landed in the box, focus it and park
  // the caret at the end, ready to type (Telegram opens the edit the same
  // way). The flag makes this a one-shot for the start of each edit, so
  // ordinary typing never drags the caret back to the end, and the value
  // check waits for the seeded text instead of measuring the old content.
  useEffect(() => {
    if (!pendingCaretRef.current) return;
    const el = textareaRef.current;
    if (!el || !editing) return;
    if (el.value !== editing.content) return;
    pendingCaretRef.current = false;
    el.focus();
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }, [shownValue, editing]);

  // Once authenticated, reconcile the local cache with the server's draft
  // (the same unified draft on every device): the newer updatedAt wins. A
  // newer local draft is pushed straight up; an older one is replaced by
  // the server's. Keystrokes typed before the fetch returns always win.
  useEffect(() => {
    if (!dbToken) return;
    let cancelled = false;
    fetchServerDraft(dbToken).then((serverEnv) => {
      if (cancelled || !serverEnv || userEditedRef.current) return;
      const localEnv = readDraftEnvelope();
      const winner = reconcileDrafts(localEnv, serverEnv);
      if (winner.draft !== localEnv.draft || winner.updatedAt !== localEnv.updatedAt) {
        adoptDraft(winner);
        setInput(winner.draft);
      }
      if (winner.draft !== serverEnv.draft || winner.updatedAt !== serverEnv.updatedAt) {
        syncDraftToServer(winner, dbToken, { immediate: true });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [dbToken]);

  // Another tab of this browser updated the cached draft: adopt it unless
  // the user is typing in this tab right now.
  useEffect(() => {
    const onStorage = (e) => {
      if (e.key !== DRAFT_STORAGE_KEY) return;
      if (document.activeElement === textareaRef.current) return;
      setInput(readDraft());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // Flush any debounced server save when the tab is hidden/closed, and on
  // unmount (a mode switch navigates to another route and unmounts us), so
  // the last keystrokes reach the server instead of dying with the timer.
  useEffect(() => {
    const flush = () => flushPendingDraftSync();
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      flush();
    };
  }, []);

  const submitMessage = () => {
    // In edit mode Enter/Save writes the edit back; the draft underneath
    // is not sent and not cleared. An empty edit is never saved (Telegram
    // disables Save the same way).
    if (editing) {
      if (!editText.trim()) return;
      onSaveEdit(editText);
      return;
    }
    if (disabled || !input.trim()) return;
    onSend(input);
    // The text was sent: it is a message now, not a draft. Clear it
    // everywhere at once (immediate, so the tombstone beats other devices'
    // older cached copies).
    userEditedRef.current = true;
    setInput("");
    writeDraft("", dbToken, { immediate: true });
  };

  const handleKeyDown = (e) => {
    if (e.key === "Escape" && editing) {
      e.preventDefault();
      onCancelEdit();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitMessage();
    }
  };

  return (
    <>
      {/* Telegram's edit header, fused to the top of the box below: names
          the message being edited and carries the cancel (×). */}
      {editing && (
        <div className="chat-edit-bar">
          <svg className="chat-edit-bar-icon" viewBox="0 0 24 24" focusable="false" aria-hidden="true">
            <path d="M17 3a2.83 2.83 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5z" />
          </svg>
          <span className="chat-edit-bar-label">Edit message</span>
          <button
            type="button"
            className="chat-edit-bar-close"
            onClick={onCancelEdit}
            aria-label="Cancel editing"
            title="Cancel editing (Esc)"
          >
            <svg viewBox="0 0 24 24" focusable="false" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      )}
      <InputGroup>
        <Form.Control
          ref={setRefs}
          as="textarea"
          rows={1}
          className="shadow-none border-secondary fs-5"
          autoFocus
          style={{ resize: "none", maxHeight: "200px", overflowY: "auto" }}
          value={shownValue}
          onChange={(e) => {
            if (editing) {
              // Editing never writes the unified draft: this text belongs to
              // the message until Save puts it back.
              setEditText(e.target.value);
              e.target.style.height = "auto";
              e.target.style.height = `${e.target.scrollHeight}px`;
              return;
            }
            userEditedRef.current = true;
            setInput(e.target.value);
            // Save on every keystroke (cached instantly, synced debounced):
            // switching chats, modes, tabs or devices must never lose what
            // has been typed but not sent.
            writeDraft(e.target.value, dbToken);
            e.target.style.height = "auto";
            e.target.style.height = `${e.target.scrollHeight}px`;
          }}
          onKeyDown={handleKeyDown}
          placeholder={editing ? "Edit message" : placeholder}
          disabled={disabled && !editing}
        />
        <Button
          variant="primary"
          className="chat-send-button px-3 px-md-4 fw-bold"
          onClick={submitMessage}
          disabled={editing ? !editText.trim() : disabled}
          aria-label={editing ? "Save edited message" : "Send message"}
          title={editing ? "Save edit (Enter)" : "Send message (Enter)"}
        >
          <span className="chat-send-label">{editing ? "Save" : "Send"}</span>
          {editing ? (
            // Checkmark in place of the paper plane while editing — the same
            // swap Telegram makes (the Telegram themes show the icon, every
            // other theme shows the label).
            <svg className="chat-send-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <polyline
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                points="20 6 9 17 4 12"
              />
            </svg>
          ) : (
            <svg className="chat-send-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path
                fill="currentColor"
                d="M3.4 20.4 20.6 12.5c.8-.4.8-1.6 0-2L3.4 2.6c-.7-.3-1.4.3-1.3 1l1 5.6 9.6 1.6-9.6 1.6-1 5.6c-.1.7.6 1.3 1.3 1Z"
              />
            </svg>
          )}
        </Button>
      </InputGroup>
    </>
  );
};

// The toggle that shows only the user's own messages (bot replies stay in
// state but are hidden). Pure view state, per page, and not persisted.
function OwnMessagesToggle({ active, onClick, className = "" }) {
  return (
    <button
      type="button"
      className={`chat-header-own-only${active ? " is-active" : ""}${className ? " " + className : ""}`}
      aria-pressed={active}
      onClick={onClick}
      title={
        active
          ? "Showing only your messages — click to show everything"
          : "Show only your messages"
      }
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M12 5c-5.1 0-9.5 4.4-11 6.9C2.5 14.6 6.9 19 12 19s9.5-4.4 11-7.1C21.5 9.4 17.1 5 12 5Zm0 11.3a4.6 4.6 0 1 1 0-9.2 4.6 4.6 0 0 1 0 9.2Zm0-2.2a2.4 2.4 0 1 0 0-4.8 2.4 2.4 0 0 0 0 4.8Z" />
      </svg>
      <span className="chat-header-own-only-label">
        {active ? "My messages" : "All messages"}
      </span>
    </button>
  );
}

export default function App({ routeMode = "default" }) {
  const [conversations, setConversations] = useState([]);
  // Chats that are open but not in the chat list: archived ones opened from
  // /archive. Their rows are kept here so the header, the URL and the next
  // reply still use the conversation's own mode — without putting the chat
  // back into the list it was archived out of.
  const [hiddenConversations, setHiddenConversations] = useState([]);
  const [activeConversation, setActiveConversation] = useState(null);
  const [messages, setMessages] = useState({});
  // The message currently being edited (Telegram-style): { id, content }.
  // Its text lives in the composer at the bottom — Edit drops it down there
  // instead of opening an inline form inside the bubble, and the bubble
  // stays outlined while the edit is in progress.
  const [editing, setEditing] = useState(null);
  const [currentId, setCurrentId] = useState(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showArchive, setShowArchive] = useState(false);
  // True when this visit started at /archive (or ?view=archive). The URL stays
  // /archive for that sidebar view until a chat is opened or the archive is
  // closed; opening the archive from Settings does not rewrite the address.
  const archiveFromRouteRef = useRef(false);
  const handleSetShowArchive = (open) => {
    if (!open) archiveFromRouteRef.current = false;
    setShowArchive(Boolean(open));
  };
  // When true, only the user's own turns stay visible — bot replies are
  // hidden from the list (kept in state, nothing is deleted).
  const [showOwnOnly, setShowOwnOnly] = useState(false);
  const [isMobileSidebar, setIsMobileSidebar] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(max-width: 767.98px)');
    const update = () => setIsMobileSidebar(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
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

  useEffect(() => {
    const path = window.location.pathname;
    const view = new URLSearchParams(window.location.search).get("view");
    if (view === "archive") {
      archiveFromRouteRef.current = true;
      setShowArchive(true);
      // On a phone the list lives in the drawer; open it so /archive is the
      // archive, not an empty chat pane behind a closed menu.
      setShowMobileMenu(true);
    }
  }, []);

  const homePath = getModeHomePath(routeMode);
  const pageMode = routeMode === "default" ? settings.mode : routeMode;
  // The chat list first, then the archived chats that are open but hidden.
  const findConversation = (id) =>
    conversations.find((conversation) => conversation.id === id) ||
    hiddenConversations.find((conversation) => conversation.id === id);
  const getConversationMode = (id) => findConversation(id)?.mode || pageMode;
  const chatPath = (id, mode = pageMode) => getModeChatPath(mode, id);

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
  const chatInputRef = useRef(null);
  const showSettingsRef = useRef(showSettings);
  const showAuthModalRef = useRef(showAuthModal);
  showSettingsRef.current = showSettings;
  showAuthModalRef.current = showAuthModal;

  const focusChatInput = useCallback(() => {
    const el = chatInputRef.current;
    if (el && !el.disabled) {
      el.focus();
    }
  }, []);

  const prevShowSettingsRef = useRef(false);
  useEffect(() => {
    const wasOpen = prevShowSettingsRef.current;
    prevShowSettingsRef.current = showSettings;
    if (wasOpen && !showSettings && !showAuthModal) {
      focusChatInput();
    }
  }, [showSettings, showAuthModal, focusChatInput]);

  const prevShowAuthModalRef = useRef(false);
  useEffect(() => {
    const wasOpen = prevShowAuthModalRef.current;
    prevShowAuthModalRef.current = showAuthModal;
    if (wasOpen && !showAuthModal && !showSettings) {
      focusChatInput();
    }
  }, [showAuthModal, showSettings, focusChatInput]);

  const handleModalExited = useCallback(() => {
    setTimeout(() => {
      if (showSettingsRef.current || showAuthModalRef.current) return;
      const active = document.activeElement;
      if (!active || active === document.body || active.closest?.(".modal")) {
        focusChatInput();
      }
    }, 0);
  }, [focusChatInput]);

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
        // A mode-specific route keeps its own mode in the Mode dropdown; the
        // header/label below waits for this request (modeResolved) before it
        // names a mode, so nothing shows "Coding mode" in the meantime.
        const initialMode =
          typeof window !== "undefined" && window.location.pathname === "/"
            ? data.settings.mode || routeMode
            : routeMode;
        const resolvedTheme = normalizeTheme(data.settings.theme);
        setSettings({
          dbToken: token,
          model: data.settings.model ?? "gemini-3.8-flash",
          thinkingLevel: data.settings.thinkingLevel,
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
      // A failed request (bad password, network) must not leave the UI stuck
      // waiting for a mode that will never arrive: fall back to the route's
      // mode so the header and composer can render.
      setModeResolved(true);
      return false;
    }
  };

  const handleOpenSettings = async () => {
    setSidebarCollapsed(false);
    setShowMobileMenu(true);
    setShowSettings(true);
    if (settings.dbToken) {
      // Refresh model, thinking level and theme from server, but don't reset
      // mode — mode is per-conversation and only resets on page refresh or new chat.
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
              ...(data.settings.thinkingLevel
                ? { thinkingLevel: data.settings.thinkingLevel }
                : {}),
              ...(serverTheme ? { theme: serverTheme } : {}),
            }));
            if (serverTheme) {
              applyThemePreference(serverTheme);
            }
          }
        }
      } catch {
        // ignore — keep the current settings in the sidebar
      }
    }
  };

  const handleHideSettings = useCallback(() => {
    setShowSettings(false);
    setOpenModeDropdown(false);
  }, []);

  // Ctrl+Shift+P toggles the settings panel (the "settings mode"). While it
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

    // In test mode (TEST_MODE=true on the server) no password is needed: a
    // placeholder token is used and never stored locally. Test mode is checked
    // first, before asking the browser for the saved password, so the header
    // and composer can render immediately while settings arrive.
    fetch("/api/test-mode")
      .then((r) => (r.ok ? r.json() : { testMode: false }))
      .catch(() => ({ testMode: false }))
      .then(({ testMode }) => {
        if (testMode) {
          // Test mode needs no password: show the composer right away and let
          // the settings request fill in the model and theme. Nothing about
          // the mode is guessed; it is resolved once the request returns.
          setSettings((prev) => ({ ...prev, dbToken: TEST_MODE_TOKEN }));
          initializeApp(TEST_MODE_TOKEN);
          fetchRemoteSettings(TEST_MODE_TOKEN);
          return;
        }

        const savedToken = localStorage.getItem("db_access_token");
        if (!savedToken) {
          // No saved password: nothing is known about the saved mode, and the
          // password prompt is up. Resolve to the route's own mode so the UI
          // behind the prompt is complete instead of staying blank.
          setModeResolved(true);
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
      return;
    }

    // Visiting /archive opens the sidebar archive; keep that address until a
    // chat is selected or the archive is closed. Opening it from Settings
    // leaves the current mode URL alone.
    if (showArchive && archiveFromRouteRef.current) {
      if (window.location.pathname !== "/archive") {
        window.history.replaceState({}, "", "/archive");
      }
      return;
    }

    window.history.pushState({}, "", homePath);
  }, [activeConversation, conversations, pageMode, showArchive]);

  // Editing is scoped to the conversation it started in: switching chats
  // drops any in-progress edit and hands the composer back to the draft.
  useEffect(() => {
    setEditing(null);
  }, [activeConversation]);

  // Bring the message being edited into frame — Telegram scrolls it back
  // into view when the edit opens, so its outline is visible above the box
  // now holding its text.
  useEffect(() => {
    if (!editing) return;
    const el = document.querySelector(".message-card.is-editing");
    if (el) el.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [editing]);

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

  // The row of a single conversation, for a chat that the list does not hold
  // (an archived one opened from /archive). Without it the page would fall
  // back to the mode saved in settings and answer in the wrong mode.
  const loadHiddenConversation = async (dbToken, id) => {
    try {
      const res = await fetch(`/api/conversations?id=${encodeURIComponent(id)}`, {
        headers: { "x-db-token": dbToken },
      });
      if (!res.ok) return;
      const row = await res.json();
      if (!row || !row.id) return;
      setHiddenConversations((prev) =>
        prev.some((conversation) => conversation.id === row.id) ? prev : [...prev, row]
      );
    } catch {
      // The chat is gone or unreachable: the page keeps working without it.
    }
  };

  // The mode of an open chat, waiting for its row when the list does not hold
  // it yet. A chat opened from /archive is in neither list for the first
  // moment (the row is still being fetched), and a branch of it must not fall
  // back to the mode of the page — which is the coding mode on "/" — just
  // because the request has not come back. Asking the server directly keeps
  // Branch (and any reply) in the chat's own mode from the first click.
  const resolveConversationMode = async (id) => {
    const known = findConversation(id);
    if (known?.mode) return known.mode;
    if (!id || !settings.dbToken) return null;
    try {
      const res = await fetch(`/api/conversations?id=${encodeURIComponent(id)}`, {
        headers: { "x-db-token": settings.dbToken },
      });
      if (!res.ok) return null;
      const row = await res.json();
      if (!row || !row.id || !row.mode) return null;
      setHiddenConversations((prev) =>
        prev.some((conversation) => conversation.id === row.id) ? prev : [...prev, row]
      );
      return row.mode;
    } catch {
      return null;
    }
  };

  // Archive a chat, or put an archived one back. The archive itself is not
  // listed here any more: it lives in the sidebar archive view (Settings →
  // Archived chats, or /archive), so archiving simply takes the chat out of
  // this list and unarchiving brings it back. The server keeps the truth.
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
        if (source) {
          // The chat may still be open here: keep its row so the mode stays
          // right, but out of the list — it now lives in the sidebar archive.
          setHiddenConversations((prev) =>
            prev.some((c) => c.id === id) ? prev : [...prev, { ...source, archived: true }]
          );
        }
      } else if (source) {
        setConversations((prev) => [
          { ...source, archived: false },
          ...prev.filter((c) => c.id !== id),
        ]);
      } else {
        // The row is not in this list (it was archived elsewhere): ask the
        // server for the chat list again instead of inventing a row.
        loadConversations(settings.dbToken, 0);
      }
    } catch (err) {
      console.error(err);
      // Fall back to the server's list so the UI matches the truth again.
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
        // A reply still being generated when this conversation was opened
        // streams into its own bubble instead of waiting for a refresh.
        const pending = findPendingReply(msgMap);
        if (pending) resumePendingReply(convId, pending, dbToken);
        setShowMobileMenu(false);
        // An archived chat is not in the list: fetch its row so its own mode
        // is used for the header, the URL and any reply sent from here.
        if (!conversations.some((conversation) => conversation.id === convId)) {
          loadHiddenConversation(dbToken, convId);
        }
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
    focusChatInput();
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
          thinkingLevel: settings.thinkingLevel,
          mode: settings.mode,
          theme: resolvedTheme,
        }),
      });

      if (!res.ok) {
        alert("Failed to sync settings to Redis.");
        return;
      }
      setShowSettings(false);
      setOpenModeDropdown(false);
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

  // ---------------------------------------------------------------------
  // Self-healing sends (lib/chatSend.js + lib/resilience.js)
  // ---------------------------------------------------------------------

  // One connectivity watcher for the page, created lazily (never during SSR).
  // The recovery loop waits on it instead of firing requests into a radio that
  // is down: "send, then the internet drops for 20 seconds" resumes the moment
  // the browser reports `online`, rather than exhausting its retries meanwhile.
  const connectionRef = useRef(null);
  // botMsgId -> AbortController of the send currently recovering, so a bubble's
  // Stop button cancels exactly its own retry loop.
  const recoveryRef = useRef(new Map());

  const getConnection = () => {
    if (typeof window === "undefined") return null;
    if (!connectionRef.current) {
      connectionRef.current = createConnectionMonitor({ target: window });
    }
    return connectionRef.current;
  };

  useEffect(() => () => {
    recoveryRef.current.forEach((controller) => controller.abort());
    recoveryRef.current.clear();
    connectionRef.current?.dispose();
    connectionRef.current = null;
  }, []);

  // Stop auto-retrying one reply. The message stays as it is (partial text and
  // the diagnostic panel), and the reply is usually still saved server-side —
  // reopening the conversation shows it.
  const handleStopRecovery = useCallback((replyId) => {
    recoveryRef.current.get(replyId)?.abort();
  }, []);

  // Every failed attempt is logged with its full report before the loop retries,
  // so the browser console holds one line per attempt under the same requestId.
  const logSendDiagnostic = (diagnostic, meta) => {
    const attempt = meta?.attempt ? ` (attempt ${meta.attempt})` : "";
    console.error(
      `[chat-diagnostic] ${diagnostic.requestId}${attempt}\n${diagnostic.report || formatDiagnosticReport(diagnostic)}`
    );
  };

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
    // - Existing conversations keep the mode they were created with. A chat
    //   opened from /archive is not in the chat list, so its row is fetched
    //   when it is not known yet — otherwise a reply sent straight after
    //   opening it would go out in the page's mode (coding mode on "/").
    const conversationMode = isNewConv
      ? (routeMode !== "default" ? routeMode : settings.mode)
      : (await resolveConversationMode(convId)) || getConversationMode(convId);
    // Enforce the short-conversation cap before anything is added locally —
    // bailing out afterwards would leave a phantom empty turn on screen.
    const maxMessages = getModeMaxMessages(conversationMode);
    if (Number.isFinite(maxMessages) && getActivePath().length >= maxMessages) {
      return;
    }

    const parentId = currentId;
    const userMsgId = generateId();
    const botMsgId = generateId();
    // One id for the whole send, retries included: sent as x-request-id to every
    // stage and echoed back by the server, so the diagnostic panel on a failed
    // bubble and the server log lines share it (see lib/diagnostics.js). When a
    // send self-heals, the attempts appear in the logs under this one id, which
    // is what makes "it retried three times and then worked" traceable.
    const requestId = createRequestId("chat");
    const diagContext = {
      requestId,
      conversationId: convId,
      botMsgId,
      userMsgId,
      model: settings.model || null,
      mode: conversationMode,
    };

    // Add the new turn with a functional update so a message sent in the same
    // tick as another update (a streamed chunk, a deletion) is never dropped —
    // building from the render-time snapshot used to resurrect messages that
    // had just been deleted and lose concurrent stream writes.
    // Every bot message carries the model that generated it. The server
    // resolves the model from the settings saved in Redis (the current one) and
    // returns it, so the placeholder starts with what this tab knows and is
    // corrected below if Redis holds a different model.
    const addedMessages = {
      [userMsgId]: { id: userMsgId, parent_id: parentId, role: "user", content },
      [botMsgId]: {
        id: botMsgId,
        parent_id: userMsgId,
        role: "assistant",
        content: "",
        ...(settings.model ? { model: settings.model } : {}),
      },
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

    // Measure the exact body we are about to POST. The whole history goes
    // in it, so pasting one huge post (tens of thousands of characters)
    // into a long conversation can exceed the platform's ~4.5 MB request
    // limit — which used to fail as an unexplained "Failed to send
    // message". Now oversize bodies fail locally, in the bubble, with the
    // numbers included, and every diagnostic carries the sizes.
    const chatBody = JSON.stringify({
      messages: path,
      userMsgId,
      botMsgId,
      parentId,
      conversationId: convId,
      model: settings.model,
      mode: conversationMode,
    });
    const payloadBytes = new TextEncoder().encode(chatBody).length;
    const messageChars = path.reduce(
      (sum, m) => sum + (typeof m?.content === "string" ? m.content.length : 0),
      0
    );
    diagContext.payloadBytes = payloadBytes;
    diagContext.messageChars = messageChars;
    const MAX_PAYLOAD_BYTES = 4000000;

    // ---------------------------------------------------------------------
    // Self-healing send.
    //
    // The stages themselves (POST /api/conversations, POST /api/chat,
    // GET /api/chatstream, the SSE read) now live in lib/chatSend.js, which
    // wraps them in the recovery loop driven by lib/resilience.js. From here
    // it looks like one await: a temporary internet loss, a killed HTTP stream
    // or a 502 from a restarting deployment reconnects by itself every few
    // seconds instead of ending the message and asking the user to refresh —
    // the reply is normally still being generated server-side, and resuming
    // picks it up.
    //
    // This block keeps only what belongs to the page: the local payload guard,
    // the headers/ids, and turning the result into message state.
    // ---------------------------------------------------------------------
    if (payloadBytes > MAX_PAYLOAD_BYTES) {
      const diagnostic = buildDiagnostic({
        stage: "validate-payload",
        endpoint: "/api/chat",
        method: "POST",
        status: 413,
        ...diagContext,
        error: new Error(
          `Message too large to send: the request would be ${(payloadBytes / 1024).toFixed(0)} KB (limit ~${(MAX_PAYLOAD_BYTES / 1024).toFixed(0)} KB). The full conversation history is re-sent with every message — split the pasted text across several messages or start a new chat.`
        ),
      });
      logSendDiagnostic(diagnostic);
      setMessages((prev) => attachReplyDiagnostic(
        updateReplyContent(prev, botMsgId, () => `⚠️ **Failed to send message.**\n\n${summarizeDiagnostic(diagnostic)}`),
        botMsgId,
        diagnostic
      ));
      return;
    }

    const abort = new AbortController();
    recoveryRef.current.set(botMsgId, abort);

    // deliverSend handles its own failures; this catch is only for a bug in the
    // recovery layer itself. Without it an unexpected throw would leave the
    // bubble at *(typing...)* forever — the one outcome worse than an error.
    let result;
    try {
      result = await deliverSend({
        ids: { requestId, conversationId: convId, userMsgId, botMsgId },
        context: diagContext,
        headers: {
          "Content-Type": "application/json",
          "x-db-token": settings.dbToken,
          "x-request-id": requestId,
          ...randomModeHeaders(conversationMode, isComputer),
        },
        body: chatBody,
        conversation: isNewConv ? { id: convId, title, mode: conversationMode } : null,
        // Honour the bubble's Stop button: an in-flight fetch or a backoff sleep
        // gives up immediately instead of waiting out its timeout.
        fetchImpl: (url, options, opts) => timedFetch(url, { ...options, signal: abort.signal }, opts),
        connection: getConnection(),
        signal: abort.signal,
        // Streamed text replaces the bubble content as it arrives. No scroll
        // hijacking: the user may be reading earlier messages while this one
        // streams.
        onContent: (text) => setMessages((prev) => updateReplyContent(prev, botMsgId, () => text)),
        onRecovery: (status) => setMessages((prev) => setReplyRecovery(prev, botMsgId, status)),
        onDiagnostic: (diagnostic, meta) => logSendDiagnostic(diagnostic, meta),
      });
    } catch (unexpected) {
      recoveryRef.current.delete(botMsgId);
      const diagnostic = buildDiagnostic({
        stage: "recovery",
        endpoint: "/api/chat",
        method: "POST",
        ...diagContext,
        error: unexpected,
      });
      logSendDiagnostic(diagnostic);
      applySendResult(botMsgId, {
        ok: false,
        text: "",
        attempts: 1,
        recovered: false,
        cancelled: false,
        diagnostic,
      });
      return;
    }

    recoveryRef.current.delete(botMsgId);
    applySendResult(botMsgId, result);
    if (result.recovered && result.ok) {
      // Reached here only after at least one automatic retry: the reply is
      // complete and the bubble no longer looks like a failure — which is the
      // whole point of the recovery loop (no manual refresh).
      console.info(`[chat-recovery] ${requestId} recovered after ${result.attempts} attempts`);
    }
  };

  // Write the outcome of a send — or of resuming an in-progress reply — back
  // into message state: streamed text in the bubble, the retry note cleared, and
  // a diagnostic (plus the failure line) only when recovery truly gave up. While
  // retries are running the bubble keeps its partial text and the retry note, and
  // looks like a normal in-progress reply, which is the whole point.
  const applySendResult = (botMsgId, result, { kind = "send" } = {}) => {
    if (result.model) {
      setMessages((prev) => updateReplyModel(prev, botMsgId, result.model));
    }
    const finalText = result.text || "";
    setMessages((prev) => {
      let next = prev;
      if (finalText) next = updateReplyContent(next, botMsgId, () => finalText);
      next = setReplyRecovery(next, botMsgId, null);
      if (result.ok) return next;
      const summary = summarizeDiagnostic(result.diagnostic);
      const note = result.cancelled
        ? "⏹️ **Stopped retrying.** The reply may have been saved anyway — reopen this chat to check."
        : kind === "resume"
          ? "⚠️ **This reply never arrived.** The server kept generating but the stream stayed empty."
          : result.attempts > 1
            ? `⚠️ **Failed to send message after ${result.attempts} attempts.**\n\n${summary}`
            : `⚠️ **Failed to send message.**\n\n${summary}`;
      return attachReplyDiagnostic(
        updateReplyContent(next, botMsgId, (content) =>
          content ? `${content}\n\n${note}` : note
        ),
        botMsgId,
        result.diagnostic
      );
    });
  };

  // ---------------------------------------------------------------------
  // Resuming a reply that is still being generated.
  //
  // POST /api/chat saves an empty assistant placeholder and generates in the
  // background, so a reply can outlive the tab that asked for it: after a
  // refresh, a second device, or a closed tab the bubble would otherwise sit at
  // *(typing...)* forever. Opening its stream fixes that by itself — /api/chatstream
  // replays the finished reply from `msgdone:<id>`, or subscribes to what is
  // left of it — through the same recovery loop a send uses.
  // ---------------------------------------------------------------------
  const RESUMABLE_WINDOW_MS = 5 * 60 * 1000;

  const findPendingReply = (msgMap) => {
    const waiting = Object.values(msgMap).filter(
      (m) => m && m.role === "assistant" && !m.content
    );
    if (!waiting.length) return null;
    const newest = waiting.reduce((a, b) =>
      Number(a.created_at || 0) >= Number(b.created_at || 0) ? a : b
    );
    // Anything older than the window is a reply whose generation died with the
    // server. Reopening its stream would only end in a timeout, so leave it.
    return Date.now() - Number(newest.created_at || 0) < RESUMABLE_WINDOW_MS ? newest : null;
  };

  const resumePendingReply = async (convId, msg, dbToken) => {
    if (!msg?.id || recoveryRef.current.has(msg.id)) return; // already recovering in this tab
    const abort = new AbortController();
    recoveryRef.current.set(msg.id, abort);
    const requestId = createRequestId("resume");
    let result;
    try {
      result = await deliverSend({
        ids: { requestId, conversationId: convId, userMsgId: msg.parent_id, botMsgId: msg.id },
        context: { model: msg.model || settings.model, mode: getConversationMode(convId) },
        headers: { "x-db-token": dbToken, "x-request-id": requestId },
        resumeOnly: true,
        // Watching someone else's reply is less patient than sending one: three
        // quiet connections and the bubble goes back to being an empty message.
        policy: { maxAttempts: 3, baseDelayMs: 1500, dataIdleTimeoutMs: 90000 },
        fetchImpl: (url, options, opts) => timedFetch(url, { ...options, signal: abort.signal }, opts),
        connection: getConnection(),
        signal: abort.signal,
        onContent: (text) => setMessages((prev) => updateReplyContent(prev, msg.id, () => text)),
        onRecovery: (status) => setMessages((prev) => setReplyRecovery(prev, msg.id, status)),
        onDiagnostic: (diagnostic, meta) => logSendDiagnostic(diagnostic, meta),
      });
    } catch (unexpected) {
      recoveryRef.current.delete(msg.id);
      // A broken resume leaves the bubble exactly as it was loaded rather than
      // half-written: the reply is on the server either way.
      console.error(`[chat-recovery] ${requestId} resume failed`, unexpected);
      return;
    }
    recoveryRef.current.delete(msg.id);
    applySendResult(msg.id, result, { kind: "resume" });
  };

  const handleCopy = (text) => navigator.clipboard.writeText(text);

  // Telegram-style edit: the message's text drops down into the composer
  // (see ChatInput) instead of an inline form inside the bubble.
  const startEdit = (msg) => {
    setEditing({ id: msg.id, content: msg.content });
  };

  const cancelEdit = () => setEditing(null);

  const handleSaveEdit = async (content) => {
    if (!editing) return;
    const { id } = editing;
    try {
      const res = await fetch("/api/messages", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-db-token": settings.dbToken },
        body: JSON.stringify({ id, content }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      // Keep the edit open: the text is still in the box, nothing is lost,
      // and the user can retry Save instead of silently losing the change.
      console.error("Failed to save edit:", err);
      return;
    }
    setMessages((prev) => ({ ...prev, [id]: { ...prev[id], content } }));
    setEditing(null);
  };

  const handleBranch = async (msgId) => {
    if (!settings.dbToken) return;
    const path = [];
    let curr = msgId;
    while (curr && messages[curr]) {
      path.unshift(messages[curr]);
      curr = messages[curr].parent_id;
    }

    const newConvId = generateId();
    // Archived chats are opened from /archive and live in hiddenConversations,
    // not in the chat list, so look the source up in both — and ask the server
    // when neither has the row yet. A branch has to keep the source's mode:
    // falling back to "default" here used to turn every branch of an archived
    // chat into a Coding mode conversation.
    const sourceConv = findConversation(activeConversation);
    const fetchedMode = settings.dbToken
      ? await resolveConversationMode(activeConversation)
      : null;
    const title = "Branch: " + (sourceConv?.title || "New");
    const branchMode = getBranchMode(
      fetchedMode ? { mode: fetchedMode } : sourceConv,
      mode
    );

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

      const newMessages = buildBranchMessages(path, newConvId, generateId);
      const lastNewId = newMessages[newMessages.length - 1]?.id || null;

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
  // The view toggle: only the user's own turns stay in the list. The hidden
  // bot replies stay in state; toggling back brings the whole conversation back.
  const visiblePath = showOwnOnly
    ? activePath.filter((msg) => msg.role === "user")
    : activePath;
  const maxMessages = getModeMaxMessages(mode);
  const conversationLimitReached =
    Number.isFinite(maxMessages) && activePath.length >= maxMessages;

  return (
    <Container fluid className="chat-app-root p-0 overflow-hidden d-flex" style={{ height: "100dvh" }}>
      {/* Access Password Prompt Modal */}
      <Modal
        show={showAuthModal}
        backdrop="static"
        keyboard={false}
        enforceFocus={showAuthModal}
        restoreFocus={false}
        onExited={handleModalExited}
        centered
      >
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
          <div className="chat-sidebar-rail h-100 bg-dark border-end border-secondary p-2 d-flex flex-column justify-content-start align-items-center gap-3">
            <Button variant="outline-light" size="sm" onClick={() => setSidebarCollapsed(false)} aria-label="Expand sidebar" title="Expand sidebar">
              <span aria-hidden="true">›</span>
            </Button>
            {/* Collapsing the sidebar must not take "New chat" with it: the rail
                repeats the action as a compact icon button. It deliberately does
                not reuse `.chat-new-chat`, whose rules (hidden icon outside the
                Telegram themes, floating FAB inside them) target the open
                sidebar's button only. */}
            <Button
              variant="outline-light"
              size="sm"
              className="chat-new-chat-rail"
              onClick={handleNewChat}
              aria-label="New chat"
              title="New chat"
            >
              <svg className="chat-new-chat-rail-icon" viewBox="0 0 24 24" focusable="false" aria-hidden="true">
                <path d="M3 17.25V21h3.75L17.8 9.94l-3.75-3.75L3 17.25zM20.7 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z" />
              </svg>
            </Button>
          </div>
        ) : showSettings && !isMobileSidebar ? (
          <SettingsPanel
            show={showSettings}
            onHide={handleHideSettings}
            onOpenArchive={() => setShowArchive(true)}
            settings={settings}
            setSettings={setSettings}
            onSave={saveSettings}
            routeMode={routeMode}
            openModeDropdown={openModeDropdown}
            randomModeAvailable={isComputer}
          />
        ) : (
        <Sidebar
          conversations={conversations}
          onArchiveConversation={(id) => handleArchiveConversation(id, true)}
          onUnarchiveConversation={(id) => handleArchiveConversation(id, false)}
          activeConversation={activeConversation}
          handleNewChat={handleNewChat}
          loadMessages={loadMessages}
          setShowSettings={handleOpenSettings}
          dbToken={settings.dbToken}
          loadMore={() => loadConversations(settings.dbToken, conversations.length)}
          hasMore={hasMoreConv}
          isLoading={isLoadingConv}
          onCollapse={() => setSidebarCollapsed(true)}
          showArchive={showArchive}
          setShowArchive={handleSetShowArchive}
        />
        )}
      </div>

      {/* Mobile Sidebar */}
      <Offcanvas
        show={showMobileMenu && isMobileSidebar}
        onHide={() => { setShowMobileMenu(false); handleHideSettings(); }}
        placement="start"
        restoreFocus={false}
        className="chat-mobile-sidebar bg-dark text-light w-75"
      >
        <Offcanvas.Header closeButton closeVariant="white">
          <Offcanvas.Title>
            {showSettings ? "Settings" : showArchive ? "Archived chats" : "Chats"}
          </Offcanvas.Title>
        </Offcanvas.Header>
        <Offcanvas.Body className="p-0 overflow-hidden">
          {showSettings && isMobileSidebar && showMobileMenu ? (
            <SettingsPanel
              showHeading={false}
              show={showSettings}
              onHide={handleHideSettings}
              onOpenArchive={() => { setShowArchive(true); setShowMobileMenu(true); }}
              settings={settings}
              setSettings={setSettings}
              onSave={saveSettings}
              routeMode={routeMode}
              openModeDropdown={openModeDropdown}
              randomModeAvailable={isComputer}
            />
          ) : (
          <Sidebar
            conversations={conversations}
            onArchiveConversation={(id) => handleArchiveConversation(id, true)}
            onUnarchiveConversation={(id) => handleArchiveConversation(id, false)}
            activeConversation={activeConversation}
            handleNewChat={handleNewChat}
            loadMessages={loadMessages}
            setShowSettings={handleOpenSettings}
            dbToken={settings.dbToken}
            loadMore={() => loadConversations(settings.dbToken, conversations.length)}
            hasMore={hasMoreConv}
            isLoading={isLoadingConv}
            showArchive={showArchive}
            setShowArchive={handleSetShowArchive}
          />
          )}
        </Offcanvas.Body>
      </Offcanvas>


      {/* Main Area */}
      <div className="chat-main d-flex flex-column bg-white h-100 flex-grow-1 position-relative">
        <div className="chat-mobile-bar d-md-none p-2 border-bottom d-flex align-items-center bg-light">
          <Button variant="outline-dark" size="sm" onClick={() => setShowMobileMenu(true)}>
            ☰ Menu
          </Button>
          <span className="ms-3 fw-bold">Chat</span>
          {/* The own-messages toggle, on mobile where the slim header below
              is hidden. Telegram themes hide this duplicate: their floating
              header carries the same toggle at its right end. */}
          <OwnMessagesToggle
            active={showOwnOnly}
            onClick={() => setShowOwnOnly((v) => !v)}
            className="chat-mobile-own-only ms-auto"
          />
        </div>

        {/* Chat header: the Telegram theme styles this as the contact bar
            (avatar, title, last-seen line) floating over the wallpaper; every
            other theme shows a slim bar holding the own-messages toggle at its
            right end (the avatar and the title/status stay out of those
            layouts — their markup is still rendered there, hidden by CSS). */}
        <div className="chat-header align-items-center">
          {/* The contact-bar avatar shows the conversation's mode, matching the
              row it was opened from in the chat list. Until the saved mode is
              known (uiMode === null) both the avatar and the label stay
              neutral, so the header never paints "Coding mode" first and then
              swaps to the real mode a moment later. */}
          <ChatAvatar mode={uiMode} className="chat-header-avatar" />
          <div className="chat-header-text">
            <div className="chat-header-title">{settings.model || 'Chat'}</div>
            {/* The line stays in place (an empty, non-breaking space) while the
                mode is unknown so the contact bar keeps its height and the
                title does not jump once the label arrives. */}
            <div className="chat-header-status">
              {uiMode === null
                ? "\u00A0"
                : `${getModeLabel(uiMode)}${activePath.length > 0
                    ? showOwnOnly
                      ? ` · ${visiblePath.length} of ${activePath.length} messages`
                      : ` · ${activePath.length} message${activePath.length === 1 ? '' : 's'}`
                    : ''}`}
            </div>
          </div>
          {/* The own-messages toggle at the right end of the header. */}
          <OwnMessagesToggle
            active={showOwnOnly}
            onClick={() => setShowOwnOnly((v) => !v)}
          />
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
                        : ""}
              </h3>
            </div>
          ) : (
            <div className="conversation-rows">
              {visiblePath.map((msg) => {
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
                    isEditing={editing?.id === msg.id}
                    onEdit={startEdit}
                    onStopRecovery={handleStopRecovery}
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
              // No keying by chat/mode: there is one unified draft, so the
              // composer (and its text) simply stays put across switches.
              // The placeholder still updates in place when the mode
              // resolves, so anything typed while settings load is kept.
              inputRef={chatInputRef}
              dbToken={settings.dbToken}
              onSend={(text) => sendMessage(text)}
              editing={editing}
              onCancelEdit={cancelEdit}
              onSaveEdit={handleSaveEdit}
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
                          : ""
              }
              disabled={conversationLimitReached || randomReadOnly}
            />
          </Container>
        </div>
      </div>
    </Container>
  );
}
