// lib/archiveState.js
//
// The pure parts of the archive: how a conversation is flagged as archived
// and when it is due for the automatic archive. Kept in its own file (no
// server-only imports) so the chat list in the browser can read the same
// rules as the server.

import { CACHE_TTL_SECONDS } from './ttl.js';

// How long a conversation may sit idle before it is archived automatically.
export const DEFAULT_AUTO_ARCHIVE_HOURS = 24;

// The automatic rule, in milliseconds. `ARCHIVE_AUTO_AFTER_HOURS` overrides it
// (0.5 would mean half an hour, 48 two days, ...).
export function getAutoArchiveAfterMs() {
  const hours = Number(process.env.ARCHIVE_AUTO_AFTER_HOURS);
  if (Number.isFinite(hours) && hours > 0) {
    return hours * 60 * 60 * 1000;
  }
  return DEFAULT_AUTO_ARCHIVE_HOURS * 60 * 60 * 1000;
}

// True when a conversation row carries the archived flag. Redis stores hash
// fields as strings, but the in-memory store and freshly created rows may
// carry a boolean, so every shape is accepted.
export function isArchived(conversation) {
  if (!conversation) return false;
  const flag = conversation.archived;
  return flag === true || flag === 1 || flag === '1' || flag === 'true';
}

// The last time something happened in a conversation. Newer rows carry an
// `updated_at`; older ones only have `created_at`.
export function getLastActivityAt(conversation) {
  if (!conversation) return 0;
  const updated = Number(conversation.updated_at);
  if (Number.isFinite(updated) && updated > 0) return updated;
  const created = Number(conversation.created_at);
  return Number.isFinite(created) ? created : 0;
}

// True when the conversation has been idle for longer than the automatic
// archive window and is therefore due to be archived.
export function isAutoArchiveDue(conversation, options = {}) {
  const now = options.now ?? Date.now();
  const afterMs = options.afterMs ?? getAutoArchiveAfterMs();
  if (!conversation || isArchived(conversation)) return false;
  const lastActivity = getLastActivityAt(conversation);
  if (!lastActivity) return false;
  return now - lastActivity > afterMs;
}

// How long a conversation stays in the cache before it expires.
//
// It has to outlast the automatic archive window, otherwise a conversation
// would be gone before it could be swept into the archive. With the defaults
// a conversation is cached for two days, and anything idle for more than a
// day is moved into the archive the next time the chat list is read.
export function getConversationTtlSeconds() {
  const archiveWindow = Math.ceil(getAutoArchiveAfterMs() / 1000);
  return Math.max(CACHE_TTL_SECONDS, archiveWindow * 2);
}
