import { DEFAULT_MODE, normalizeMode } from './modes.js';

// The mode a branch inherits from the conversation it was forked from.
//
// A branch is a copy, so it has to keep the source's mode: branching a random
// mode chat must not produce a "Coding mode" conversation. The source row can
// be missing, though — an archived chat is not in the chat list, and its row
// may not have arrived yet when Branch is pressed. In that case the mode of the
// page the user is on is the best guess, and only when that is unknown too does
// it fall back to the default (coding) mode.
export function getBranchMode(sourceConversation, fallbackMode) {
  const sourceMode = sourceConversation && sourceConversation.mode;
  if (sourceMode) return normalizeMode(sourceMode);
  if (fallbackMode) return normalizeMode(fallbackMode);
  return DEFAULT_MODE;
}

// Branching still creates an independent conversation with copied messages.
// The copies need new Redis hash fields and parent IDs, but their creation
// time and usage identity belong to the original messages. Keeping those two
// values lets the archive usage chart count copied history only once without
// making the branch depend on the source conversation at runtime.
export function buildBranchMessages(path, conversationId, generateId, now = Date.now()) {
  const idMap = {};
  let fallbackTime = now;

  return path.map((message) => {
    const id = generateId();
    if (message.id) idMap[message.id] = id;

    const createdAt = Number(message.created_at);
    return {
      id,
      conversation_id: conversationId,
      parent_id: message.parent_id ? idMap[message.parent_id] : null,
      role: message.role,
      content: message.content,
      created_at: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : fallbackTime++,
      // A copied reply keeps the model that produced it: the branch is a copy
      // of the history, so its per-message model labels stay what they were,
      // even if the user has since switched to another model.
      ...(message.model ? { model: message.model } : {}),
      // Nested branches propagate the root identity instead of starting a new
      // one. New messages do not have usage_id and are counted by their own id.
      ...(message.id ? { usage_id: message.usage_id || message.id } : {}),
    };
  });
}
