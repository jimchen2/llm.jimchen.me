// lib/drafts.js
//
// Telegram-style chat drafts for the prompt composer at the bottom of the
// chat. Whatever is typed into the composer but not sent is saved as a
// draft under the conversation it belongs to — or, for the "new chat"
// composer, under the mode it is open in — and is put back into the
// composer when that chat (or that mode) is opened again. Sending the
// message clears the draft.
//
// Drafts live in localStorage so they survive switching chats, switching
// modes (which navigates to a different route and unmounts the page) and
// plain reloads, exactly like a Telegram draft outlives opening another
// chat. Everything is wrapped so a missing or blocked store degrades to
// "no draft" instead of breaking the UI.

// localStorage key prefix; the part after it is the draft's own key
// ("conv:<id>" for a conversation, "new:<mode>" for a mode's new chat).
const STORAGE_PREFIX = "chat-draft:";

// Fired in this tab whenever a draft changes, so the chat list can refresh
// its "Draft:" preview without the whole app re-rendering on every
// keystroke. Other tabs are covered by the native `storage` event.
export const DRAFT_CHANGED_EVENT = "chat-drafts-changed";

// The draft key of an open conversation. One draft per conversation, the
// same for every mode a conversation can be read in.
export function conversationDraftKey(conversationId) {
  return conversationId ? `conv:${conversationId}` : null;
}

// The draft key of the "new chat" composer, per mode. Each mode keeps its
// own unsent text: typing in Coding mode and then switching to Russian
// mode leaves both drafts where they were.
export function newChatDraftKey(mode) {
  return mode ? `new:${mode}` : null;
}

// The store itself, or null on the server / when storage is unavailable
// (private mode, blocked cookies). Callers fall back to "" / {}.
function draftStorage() {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// The saved text of a draft, or "" when there is none.
export function readDraft(draftKey) {
  if (!draftKey) return "";
  try {
    return draftStorage()?.getItem(STORAGE_PREFIX + draftKey) || "";
  } catch {
    return "";
  }
}

// Save a draft. An empty (or missing) text removes it — an empty draft is
// no draft — and every change pings this tab so the chat list stays in
// step with what the composer is holding.
export function writeDraft(draftKey, text) {
  if (!draftKey) return;
  const store = draftStorage();
  if (!store) return;
  const value = text || "";
  try {
    const storageKey = STORAGE_PREFIX + draftKey;
    if (value) store.setItem(storageKey, value);
    else store.removeItem(storageKey);
  } catch {
    // Storage full or blocked: the composer keeps its text in React state.
  }
  notifyDraftsChanged();
}

// Every saved draft as a { draftKey: text } map, for the chat list's
// "Draft:" previews.
export function readAllDrafts() {
  const store = draftStorage();
  if (!store) return {};
  const drafts = {};
  try {
    for (let i = 0; i < store.length; i++) {
      const storageKey = store.key(i);
      if (storageKey && storageKey.startsWith(STORAGE_PREFIX)) {
        const text = store.getItem(storageKey);
        if (text) drafts[storageKey.slice(STORAGE_PREFIX.length)] = text;
      }
    }
  } catch {
    // A store that throws mid-scan yields whatever was collected so far.
  }
  return drafts;
}

// Tell listeners in this tab that a draft changed. Called by writeDraft;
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
