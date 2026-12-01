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
      // Nested branches propagate the root identity instead of starting a new
      // one. New messages do not have usage_id and are counted by their own id.
      ...(message.id ? { usage_id: message.usage_id || message.id } : {}),
    };
  });
}
