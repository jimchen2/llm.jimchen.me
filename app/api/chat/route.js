import { NextResponse } from "next/server";
import { redis } from "@/lib/redis";
import { callLLM } from "@/lib/llm";
import {
  getModeConfig,
  getModeMemory,
  getModeMaxMessages,
  modeWriteRequiresComputer,
  modePersistsConversation,
} from "@/lib/modes";
import { allowsRandomMode } from "@/lib/desktopGate";
import { getConversationTtlSeconds, isArchived } from "@/lib/archive";
import { SETTINGS_KEY, resolveRequestModel } from "@/lib/settings";

export async function POST(req) {
  const { messages, userMsgId, botMsgId, parentId, conversationId, model, mode } = await req.json();
  const userMsg = messages.length > 0 ? messages[messages.length - 1] : null;
  const msgKey = `msgs:${conversationId}`;

  // The model the user has saved in Redis is the current one — it can change
  // while a tab is open (or on another device), so the request's own `model`
  // is only a fallback. The reply is generated with this model, and the model
  // is stored on the bot message itself so every message keeps the model that
  // produced it even after the setting changes again.
  let rawSettings = null;
  try {
    rawSettings = await redis.get(SETTINGS_KEY);
  } catch {
    // A settings read failure falls back to the request's model below.
  }
  const resolvedModel = resolveRequestModel(rawSettings, model);

  // The computer-only write gate for random mode is currently disabled:
  // allowsRandomMode() accepts every device (its original User-Agent + header
  // check is commented out in lib/desktopGate.js, kept for later). This check
  // is kept here so the gate can be restored by uncommenting that code.
  // Reading random conversations is not gated anywhere.
  if (modeWriteRequiresComputer(mode) && !allowsRandomMode(req)) {
    return NextResponse.json({ error: "random_mode_desktop_only" }, { status: 403 });
  }

  // Enforce the short-conversation cap on the server as well as in the UI.
  // Count the ancestry before accepting another complete user/assistant turn.
  const maxMessages = getModeMaxMessages(mode);
  if (userMsgId && Number.isFinite(maxMessages)) {
    const stored = await redis.hgetall(msgKey);
    let cursor = parentId;
    let pathLength = 0;
    const visited = new Set();
    while (cursor && stored[cursor] && !visited.has(cursor)) {
      visited.add(cursor);
      const message = typeof stored[cursor] === "string"
        ? JSON.parse(stored[cursor])
        : stored[cursor];
      pathLength++;
      cursor = message.parent_id;
    }
    if (pathLength + 2 > maxMessages) {
      return NextResponse.json(
        { error: "conversation_limit_reached" },
        { status: 409 }
      );
    }
  }

  const { systemPrompt } = getModeConfig(mode);

  // The stored conversation decides how long the data is kept: random-mode
  // conversations and archived conversations are never expired, everything
  // else follows the normal cache expiry.
  const conversation = await redis.hgetall(`conv:${conversationId}`);
  const keepsForever =
    modePersistsConversation(mode) ||
    modePersistsConversation(conversation && conversation.mode) ||
    isArchived(conversation);

  const pipeline = redis.pipeline();

  // Save User Message
  if (userMsg && userMsg.role === "user" && userMsgId) {
    const userPayload = {
      id: userMsgId, conversation_id: conversationId, parent_id: parentId,
      role: "user", content: userMsg.content, created_at: Date.now()
    };
    pipeline.hset(msgKey, userMsgId, JSON.stringify(userPayload));
  }

  // Create Bot Message placeholder. `model` records which model produced this
  // reply, so the message keeps its own model label even after the user
  // switches to a different model later.
  const botPayload = {
    id: botMsgId, conversation_id: conversationId, parent_id: userMsgId || parentId,
    role: "assistant", content: "", model: resolvedModel, created_at: Date.now() + 1
  };
  pipeline.hset(msgKey, botMsgId, JSON.stringify(botPayload));

  // Random-mode conversations are kept in Redis forever: no TTL on the messages,
  // the conversation hash, or the shared conversation index (PERSIST also
  // clears a TTL set earlier). Archived conversations are kept too — the
  // archive is meant to outlive the cache window. Every other mode keeps the
  // normal cache expiry.
  if (keepsForever) {
    pipeline.persist(msgKey);
    pipeline.persist(`conv:${conversationId}`);
    pipeline.persist('conversations:index');
  } else {
    const ttl = getConversationTtlSeconds();
    pipeline.expire(msgKey, ttl);
    pipeline.expire(`conv:${conversationId}`, ttl);
    // Extend the shared index expiration for cache-like modes. (The index is
    // kept forever once any random-mode conversation is stored in it; stale IDs
    // from expired conversations are pruned by GET /api/conversations.)
    pipeline.expire('conversations:index', ttl);
  }

  // Remember when the conversation was last used: the automatic one-day
  // archive rule looks at this timestamp. Only an existing conversation is
  // touched, so a stale client cannot leave an empty hash behind.
  if (conversation && conversation.id) {
    pipeline.hset(`conv:${conversationId}`, 'updated_at', Date.now());
  }

  await pipeline.exec();

  // Background processing
  process.nextTick(async () => {
    let finalContent = "";

    // Enforce the mode's memory server-side too, so capped modes stay capped
    // even if a client sends the full history: short conversation mode only
    // forwards its last few messages. The messages are still saved above
    // exactly as before — this only limits LLM context.
    const memory = getModeMemory(mode);
    const contextMessages =
      memory === Infinity ? messages : messages.slice(-(memory + 1));

    // Prepend the mode's system prompt (from env) when configured. Random mode
    // resolves to no system prompt at all, so the model sees only the
    // conversation itself.
    const llmMessages =
      systemPrompt && systemPrompt.length > 0
        ? [{ role: "system", content: systemPrompt }, ...contextMessages]
        : contextMessages;

    await callLLM({
      model: resolvedModel,
      messages: llmMessages,
      onChunk: async (chunk) => {
        finalContent += chunk;
        await redis.publish(`msg:${botMsgId}:channel`, JSON.stringify(chunk));
      },
      onDone: async () => {
        botPayload.content = finalContent;
        await redis.hset(msgKey, botMsgId, JSON.stringify(botPayload));
        await redis.publish(`msg:${botMsgId}:channel`, "[DONE]");
      },
      onError: async (err) => {
        const errorMsg = `\n\n[Error: ${err.message}]`;
        botPayload.content = finalContent + errorMsg;
        await redis.hset(msgKey, botMsgId, JSON.stringify(botPayload));
        await redis.publish(`msg:${botMsgId}:channel`, JSON.stringify(errorMsg));
        await redis.publish(`msg:${botMsgId}:channel`, "[DONE]");
      },
    });
  });

  // Tell the client which model this reply was started with: it may differ
  // from what the tab had in memory if the model changed in Redis meanwhile.
  return NextResponse.json({ success: true, model: resolvedModel });
}
