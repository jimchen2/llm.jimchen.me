// lib/drafts.js
//
// The one unified composer draft.
//
// There is exactly ONE unsent draft for the whole app — not one per
// conversation and not one per mode's "new chat". Whatever is typed into
// the prompt composer at the bottom of the chat is that draft, wherever
// the composer happens to be open: switching chats, switching modes or
// reloading puts the same text back into the box, and sending the message
// clears it. Because the draft belongs to no conversation, the text typed
// for one chat simply carries over when the user moves to another.
//
// The draft lives on the server in Redis under DRAFT_KEY (no expiry, like
// the settings), so it is the same on every device — this app has one user
// across all of them. The browser also keeps a localStorage cache of the
// same envelope so the composer paints instantly and typing is never lost
// while a save is in flight or offline; writes are debounced to the server
// and flushed on page hide/unmount.
//
// Last write wins: every save carries an `updatedAt` timestamp and the
// newer envelope is taken when the local cache and the server disagree
// (e.g. a draft typed on a phone vs. an older one still cached on a
// laptop). Clearing the draft stores an empty envelope with a fresh
// timestamp — a tombstone — rather than deleting the key, so a sent
// message is not resurrected by another device's older cached copy.
//
// Everything is wrapped so a missing or blocked store degrades to
// "no draft" instead of breaking the UI.

export const DRAFT_KEY = "app_llm_draft";

// localStorage key of the browser-side cache of the unified draft.
export const DRAFT_STORAGE_KEY = "chat-draft:unified";

// Drafts from the old per-conversation / per-mode scheme lived under this
// prefix ("chat-draft:conv:<id>", "chat-draft:new:<mode>"). They are
// migrated into the unified draft on first read and then removed.
const LEGACY_DRAFT_PREFIX = "chat-draft:";

// Fired in this tab whenever the draft changes, so the chat list can refresh
// its "Draft:" preview without the whole app re-rendering on every
// keystroke. Other tabs are covered by the native `storage` event.
export const DRAFT_CHANGED_EVENT = "chat-drafts-changed";

// Upper bound on a saved draft. Deliberately large: pasting a whole blog
// post (hundreds of thousands of characters) into the composer and then
// reloading or switching device must not silently lose the tail of the
// paste. The composer still sends from its own state immediately, and
// send-time payload limits are diagnosed separately (see the 413 handling
// in app/page.jsx and app/api/chat/route.js).
export const MAX_DRAFT_LENGTH = 1000000;

// How long to wait after the last keystroke before saving to the server.
const SYNC_DEBOUNCE_MS = 400;

function emptyDraftEnvelope() {
  return { draft: "", updatedAt: 0 };
}

// Coerce any value to a storable draft string: non-strings become "" and
// over-long text is capped instead of being rejected.
export function normalizeDraft(value) {
  if (typeof value !== "string") return "";
  return value.slice(0, MAX_DRAFT_LENGTH);
}

export function normalizeUpdatedAt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// The envelope a write produces. `updatedAt` defaults to now.
export function buildDraftEnvelope(text, updatedAt) {
  return {
    draft: normalizeDraft(text),
    updatedAt: normalizeUpdatedAt(updatedAt) || Date.now(),
  };
}

// Parse a stored draft (Redis value, localStorage value, API body, ...) into
// an envelope. Anything unrecognised degrades to the empty envelope; a
// plain non-JSON string is taken as the draft text with no timestamp, so a
// hand-written or legacy value still loads.
export function parseStoredDraft(raw) {
  if (!raw) return emptyDraftEnvelope();
  if (typeof raw === "object") {
    return {
      draft: normalizeDraft(raw.draft),
      updatedAt: normalizeUpdatedAt(raw.updatedAt),
    };
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        return {
          draft: normalizeDraft(parsed.draft),
          updatedAt: normalizeUpdatedAt(parsed.updatedAt),
        };
      }
    } catch {
      // Not JSON: fall through to the plain-string reading below.
    }
    return { draft: normalizeDraft(raw), updatedAt: 0 };
  }
  return emptyDraftEnvelope();
}

export function serializeDraft(envelope) {
  const parsed = parseStoredDraft(envelope);
  return JSON.stringify(parsed);
}

// Pick the winning envelope when the local cache and the server disagree:
// the newer `updatedAt` wins, and a tie goes to the server so every device
// converges on the same text. An empty-but-newer envelope (a tombstone from
// a send on another device) therefore beats older unsent text.
export function reconcileDrafts(local, server) {
  const localEnvelope = parseStoredDraft(local);
  const serverEnvelope = parseStoredDraft(server);
  return localEnvelope.updatedAt > serverEnvelope.updatedAt
    ? localEnvelope
    : serverEnvelope;
}

// The store itself, or null on the server / when storage is unavailable
// (private mode, blocked cookies). Callers fall back to the empty envelope.
function draftStorage() {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// Remove every legacy per-conversation/per-mode draft key, returning the
// first non-empty legacy text found (old values carried no timestamp, so
// there is no "newest" to prefer) or "" when there was none.
function takeLegacyDraftText(store) {
  let found = "";
  const legacyKeys = [];
  for (let i = 0; i < store.length; i++) {
    const storageKey = store.key(i);
    if (
      storageKey &&
      storageKey.startsWith(LEGACY_DRAFT_PREFIX) &&
      storageKey !== DRAFT_STORAGE_KEY
    ) {
      legacyKeys.push(storageKey);
    }
  }
  for (const storageKey of legacyKeys) {
    const text = store.getItem(storageKey);
    if (!found && text) found = text;
    store.removeItem(storageKey);
  }
  return found;
}

// The cached draft envelope, migrating any old per-chat drafts into the
// unified slot on the way (once migrated they are gone from localStorage).
// Clearing writes an empty envelope instead of removing the key, so the
// tombstone's timestamp survives a reload.
export function readDraftEnvelope() {
  const store = draftStorage();
  if (!store) return emptyDraftEnvelope();
  try {
    const raw = store.getItem(DRAFT_STORAGE_KEY);
    if (raw != null) {
      takeLegacyDraftText(store); // superseded by the unified draft
      return parseStoredDraft(raw);
    }
    const legacyText = takeLegacyDraftText(store);
    if (!legacyText) return emptyDraftEnvelope();
    const envelope = buildDraftEnvelope(legacyText);
    try {
      store.setItem(DRAFT_STORAGE_KEY, serializeDraft(envelope));
    } catch {
      // Storage full/blocked: the migrated text still shows this once.
    }
    return envelope;
  } catch {
    return emptyDraftEnvelope();
  }
}

// The saved draft text, or "" when there is none.
export function readDraft() {
  return readDraftEnvelope().draft;
}

// Write an envelope to the local cache only (no network), and ping this tab
// so the chat list preview stays in step.
function writeDraftCache(envelope) {
  const parsed = parseStoredDraft(envelope);
  const store = draftStorage();
  if (store) {
    try {
      store.setItem(DRAFT_STORAGE_KEY, serializeDraft(parsed));
    } catch {
      // Storage full or blocked: the composer keeps its text in React state
      // and the server save below still carries it.
    }
  }
  notifyDraftsChanged();
  return parsed;
}

// Adopt an envelope (typically the server's, after reconciliation) into the
// local cache without saving it back to the server.
export function adoptDraft(envelope) {
  return writeDraftCache(envelope);
}

// --- Server sync -----------------------------------------------------------
// One pending save at a time: each keystroke replaces it and resets the
// debounce timer, and flushPendingDraftSync() sends it immediately when the
// page is hidden, closed, or unmounts (a mode switch navigates to another
// route). The save uses `keepalive` so it survives page unload. A failed
// save is dropped quietly — the local cache still holds the text and the
// next write (or the load-time reconciliation) retries it.

let pendingSync = null; // { envelope, token, timer }

function sendPendingSync() {
  const pending = pendingSync;
  pendingSync = null;
  if (!pending) return;
  fetch("/api/draft", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-db-token": pending.token,
    },
    body: serializeDraft(pending.envelope),
    keepalive: true,
  }).catch(() => {
    // Offline / unauthenticated: the cache keeps the draft locally.
  });
}

export function syncDraftToServer(envelope, token, { immediate = false } = {}) {
  if (!token || typeof fetch !== "function") return;
  if (pendingSync?.timer) clearTimeout(pendingSync.timer);
  pendingSync = { envelope: parseStoredDraft(envelope), token, timer: null };
  if (immediate) sendPendingSync();
  else pendingSync.timer = setTimeout(sendPendingSync, SYNC_DEBOUNCE_MS);
}

// Send any debounced save right now (page hide/close/unmount). No-op when
// nothing is pending.
export function flushPendingDraftSync() {
  if (!pendingSync) return;
  if (pendingSync.timer) clearTimeout(pendingSync.timer);
  sendPendingSync();
}

// Save a draft: update the local cache at once, then debounce the server
// save (or send immediately when clearing after a send). Returns the
// envelope that was written.
export function writeDraft(text, token = "", options = {}) {
  const envelope = writeDraftCache(buildDraftEnvelope(text, options.updatedAt));
  syncDraftToServer(envelope, token, options);
  return envelope;
}

// Fetch the server's draft envelope, or null when it cannot be loaded
// (no token yet, unauthorized, offline) — callers then keep the local one.
export async function fetchServerDraft(token) {
  if (!token || typeof fetch !== "function") return null;
  try {
    const response = await fetch("/api/draft", {
      headers: { "x-db-token": token },
    });
    if (!response.ok) return null;
    return parseStoredDraft(await response.json());
  } catch {
    return null;
  }
}

// Tell listeners in this tab that the draft changed. Called by writeDraft;
// other tabs hear about changes through the native `storage` event.
export function notifyDraftsChanged() {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  try {
    window.dispatchEvent(new Event(DRAFT_CHANGED_EVENT));
  } catch {
    // No Event constructor (very old browser): previews just refresh later.
  }
}

// One line for the chat list: a multi-line draft collapses to a single
// line of text, the way Telegram's "Draft: ..." preview reads.
export function draftPreview(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}
