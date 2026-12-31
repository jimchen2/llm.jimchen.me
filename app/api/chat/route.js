import { NextResponse, after } from "next/server";
import { redis } from "@/lib/redis";
import { execPipelineChecked } from "@/lib/redisPipeline";
import { callLLM } from "@/lib/llm";
import {
  getModeConfig,
  getModeMemory,
  getModeMaxMessages,
  modeWriteRequiresComputer,
} from "@/lib/modes";
import { allowsRandomMode } from "@/lib/desktopGate";
import { relieveRedis, restoreConversation } from "@/lib/coldStorage";
import {
  SETTINGS_KEY,
  resolveRequestModel,
  resolveStoredThinkingLevel,
} from "@/lib/settings";
import {
  buildDiagnostic,
  isRedisOomError,
  logDiagnostic,
  resolveRequestId,
  serverErrorBody,
  truncate,
} from "@/lib/diagnostics";

// Vercel rejects request bodies over ~4.5 MB before the function ever runs,
// with a generic platform page. Rejecting just under that here (and on the
// client, before sending) turns that into a clear, copyable 413 diagnostic
// instead of an opaque "Failed to send message". The full history is
// re-sent with every message, so one huge pasted message can push a
// conversation over this even when each single message looks reasonable.
export const MAX_CHAT_PAYLOAD_BYTES = 4_000_000;
// How long a finished reply stays replayable for a stream client that
// subscribed after [DONE] was already published (see /api/chatstream).
const DONE_REPLAY_TTL_SECONDS = 300;

export async function POST(req) {
  // One id per send attempt: the client generates it (x-request-id header),
  // echoes it in its diagnostic panel, and every log line below carries it,
  // so a copied report can be grepped in the server logs verbatim.
  const requestId = resolveRequestId(
    req.headers.get("x-request-id") || req.headers.get("x-client-request-id"),
    "chat"
  );
  const startedAt = Date.now();
  const headers = { "x-request-id": requestId };
  let conversationId = null;
  let botMsgId = null;
  let userMsgId = null;
  let mode = null;
  let payloadBytes = null;
  let messageChars = null;

  try {
    // Cheap pre-check from the Content-Length header, before parsing a
    // body that may be hundreds of KB of pasted text.
    const declaredLength = Number(req.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_CHAT_PAYLOAD_BYTES) {
      const err = new Error(
        `Request body is ${declaredLength.toLocaleString()} bytes, over the ${MAX_CHAT_PAYLOAD_BYTES.toLocaleString()}-byte limit.`
      );
      const diagnostic = buildDiagnostic({
        stage: "validate-request",
        endpoint: "/api/chat",
        method: "POST",
        status: 413,
        requestId,
        serverRequestId: requestId,
        payloadBytes: declaredLength,
        durationMs: Date.now() - startedAt,
        error: err,
      });
      logDiagnostic(diagnostic, { level: "warn" });
      return NextResponse.json(
        serverErrorBody({ requestId, stage: "validate-request", errorCode: "payload_too_large", error: err, status: 413 }),
        { status: 413, headers }
      );
    }
    let body;
    try {
      body = await req.json();
    } catch (err) {
      const diagnostic = buildDiagnostic({
        stage: "parse-request",
        endpoint: "/api/chat",
        method: "POST",
        status: 400,
        requestId,
        serverRequestId: requestId,
        durationMs: Date.now() - startedAt,
        error: err,
      });
      logDiagnostic(diagnostic, { level: "warn" });
      return NextResponse.json(
        serverErrorBody({ requestId, stage: "parse-request", errorCode: "invalid_json", error: err, status: 400 }),
        { status: 400, headers }
      );
    }
    const { messages = [], userMsgId: uid, botMsgId: bid, parentId, conversationId: cid, model, mode: reqMode } = body || {};
    userMsgId = uid || null;
    botMsgId = bid || null;
    conversationId = cid || null;
    mode = reqMode || null;

    // Sizes go into every diagnostic from here on: "how big was the thing
    // you tried to send?" is the first question for a failed large paste.
    // Buffer.byteLength over the re-stringified body is approximate for
    // chunked requests (no Content-Length) but plenty for diagnosis.
    try {
      payloadBytes = Buffer.byteLength(JSON.stringify(body ?? {}));
    } catch {
      payloadBytes = declaredLength > 0 ? declaredLength : null;
    }
    messageChars = Array.isArray(messages)
      ? messages.reduce((sum, m) => sum + (typeof m?.content === "string" ? m.content.length : 0), 0)
      : null;

    // A malformed body used to crash below as a bare 500 ("messages.length
    // of undefined" and friends). Name the missing piece instead.
    const invalidReason = !Array.isArray(messages)
      ? "`messages` must be an array."
      : !conversationId || typeof conversationId !== "string"
        ? "`conversationId` is required."
        : !botMsgId || typeof botMsgId !== "string"
          ? "`botMsgId` is required."
          : messages.some((m) => !m || typeof m.content !== "string")
            ? "every message needs a string `content`."
            : null;
    if (invalidReason) {
      const err = new Error(`Invalid chat request: ${invalidReason}`);
      const diagnostic = buildDiagnostic({
        stage: "validate-request",
        endpoint: "/api/chat",
        method: "POST",
        status: 400,
        requestId,
        serverRequestId: requestId,
        conversationId,
        botMsgId,
        userMsgId,
        payloadBytes,
        messageChars,
        durationMs: Date.now() - startedAt,
        error: err,
      });
      logDiagnostic(diagnostic, { level: "warn" });
      return NextResponse.json(
        serverErrorBody({ requestId, stage: "validate-request", errorCode: "invalid_request", error: err, status: 400 }),
        { status: 400, headers }
      );
    }
    if (payloadBytes != null && payloadBytes > MAX_CHAT_PAYLOAD_BYTES) {
      const err = new Error(
        `Request body is about ${payloadBytes.toLocaleString()} bytes, over the ${MAX_CHAT_PAYLOAD_BYTES.toLocaleString()}-byte limit.`
      );
      const diagnostic = buildDiagnostic({
        stage: "validate-request",
        endpoint: "/api/chat",
        method: "POST",
        status: 413,
        requestId,
        serverRequestId: requestId,
        conversationId,
        botMsgId,
        userMsgId,
        payloadBytes,
        messageChars,
        durationMs: Date.now() - startedAt,
        error: err,
      });
      logDiagnostic(diagnostic, { level: "warn" });
      return NextResponse.json(
        serverErrorBody({ requestId, stage: "validate-request", errorCode: "payload_too_large", error: err, status: 413 }),
        { status: 413, headers }
      );
    }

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
    const thinkingLevel = resolveStoredThinkingLevel(rawSettings);

    // The computer-only write gate for random mode is currently disabled:
    // allowsRandomMode() accepts every device (its original User-Agent + header
    // check is commented out in lib/desktopGate.js, kept for later). This check
    // is kept here so the gate can be restored by uncommenting that code.
    // Reading random conversations is not gated anywhere.
    if (modeWriteRequiresComputer(mode) && !allowsRandomMode(req)) {
      const diagnostic = buildDiagnostic({
        stage: "authorize",
        endpoint: "/api/chat",
        method: "POST",
        status: 403,
        requestId,
        serverRequestId: requestId,
        conversationId,
        botMsgId,
        userMsgId,
        model: resolvedModel,
        mode,
        durationMs: Date.now() - startedAt,
        error: new Error("random_mode_desktop_only"),
      });
      logDiagnostic(diagnostic, { level: "warn" });
      return NextResponse.json(
        serverErrorBody({
          requestId,
          stage: "authorize",
          errorCode: "random_mode_desktop_only",
          status: 403,
          error: "Random mode writes require a computer device.",
        }),
        { status: 403, headers }
      );
    }

    // Replying in an old chat brings it back from Postgres first, so the reply
    // joins its history instead of starting an empty conversation in Redis.
    await restoreConversation(redis, conversationId);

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
        const diagnostic = buildDiagnostic({
          stage: "validate-conversation",
          endpoint: "/api/chat",
          method: "POST",
          status: 409,
          requestId,
          serverRequestId: requestId,
          conversationId,
          botMsgId,
          userMsgId,
          model: resolvedModel,
          mode,
          durationMs: Date.now() - startedAt,
          error: new Error("conversation_limit_reached"),
        });
        logDiagnostic(diagnostic, { level: "warn" });
        return NextResponse.json(
          serverErrorBody({
            requestId,
            stage: "validate-conversation",
            errorCode: "conversation_limit_reached",
            status: 409,
            error: "This conversation reached its message limit. Start a new chat.",
          }),
          { status: 409, headers }
        );
      }
    }

    const { systemPrompt } = getModeConfig(mode);

    // No conversation ever gets a TTL: the stored row is read only to know
    // whether the conversation exists before updating `updated_at` below.
    const conversation = await redis.hgetall(`conv:${conversationId}`);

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

    // Clear any replay record left by an earlier attempt at this same bot
    // message. The client generates both ids, so a retried send (see
    // lib/chatSend.js: a server-reported generation failure is retried with a
    // fresh POST) reuses them — and `/api/chatstream` polls `msgdone:<id>` the
    // moment it subscribes. A record from the previous attempt would therefore
    // be replayed to the new stream instead of the new generation's output,
    // ending it with the old error within one poll tick. Deleting it here makes
    // "the record exists" mean again "the reply we are generating has finished".
    //
    // Best-effort inside the same pipeline: a rejected DEL under a full Redis
    // leaves the old behaviour (a stale replay), which is better than failing
    // the whole write.
    pipeline.del(`msgdone:${botMsgId}`);

    // No TTL on the messages, the conversation hash or the shared
    // conversation index — PERSIST on every write also clears a TTL set
    // before this change, so a conversation is never expired, only deleted
    // by hand. (Stale IDs from conversations that did expire back then are
    // pruned by GET /api/conversations.)
    pipeline.persist(msgKey);
    pipeline.persist(`conv:${conversationId}`);
    pipeline.persist('conversations:index');

    // Remember when the conversation was last used: the automatic one-day
    // archive rule looks at this timestamp. Only an existing conversation is
    // touched, so a stale client cannot leave an empty hash behind.
    if (conversation && conversation.id) {
      pipeline.hset(`conv:${conversationId}`, 'updated_at', Date.now());
    }

    // Checked, not bare `exec()`: ioredis resolves a pipeline even when
    // individual commands fail (one [err, result] pair each), so an
    // unchecked exec silently "succeeded" when a full Redis OOM-rejected
    // these HSETs — the user/bot messages were never stored, yet the client
    // was told to open a stream for a reply that could not be saved, and
    // died at open-stream with the OOM message two stages away from its
    // cause. Throwing here lands in the catch below: structured 500 (kind
    // redis_oom under OOM) and no LLM call is started for a reply Redis
    // has just refused to store.
    await execPipelineChecked(pipeline);

    // Background processing. A failure here happens AFTER this POST has
    // already returned success, so it can only reach the user through the
    // stream: publish the plain error text (copyable via the message itself)
    // AND a structured diagnostic object (rendered as the copyable panel),
    // and store the diagnostic on the saved bot message so it survives a
    // reload.
    //
    // `after()` (not process.nextTick) schedules this: on Vercel, work
    // started with nextTick after the response is sent can be frozen
    // mid-generation when the function instance is suspended, which looks
    // exactly like a stream that hangs or 500s "even though everything is
    // correct". after() tells the platform to keep the invocation alive
    // until the callback settles.
    const runGeneration = async () => {
      const channel = `msg:${botMsgId}:channel`;
      logDiagnostic(
        buildDiagnostic({
          stage: "llm",
          endpoint: "/api/chat",
          method: "POST",
          requestId,
          serverRequestId: requestId,
          conversationId,
          botMsgId,
          userMsgId,
          model: resolvedModel,
          mode,
          payloadBytes,
          messageChars,
          durationMs: Date.now() - startedAt,
          error: new Error("LLM generation started"),
        }),
        { level: "info" }
      );
      try {
        let finalContent = "";

        // Redis writes/publishes below are best-effort *individually*, never
        // all-or-nothing. Under a full Redis (`OOM command not allowed…`)
        // each of HSET / SET msgdone / PUBLISH is rejected on its own; the
        // old sequence — hset, then set, then publish [DONE], all in one
        // unguarded await chain — meant the first rejection skipped the
        // rest, so [DONE] was never published and the stream hung until its
        // timeout even for a reply that had fully generated. Isolating each
        // step lets whichever path Redis still allows (reads/polls always
        // work; writes may recover mid-generation) deliver what it can,
        // and always attempts the closing [DONE]. Failures are logged once
        // per step under this requestId instead of aborting generation.
        const logRedisStepFailure = (label, err) => {
          logDiagnostic(
            buildDiagnostic({
              stage: "llm",
              endpoint: "/api/chat",
              method: "POST",
              requestId,
              serverRequestId: requestId,
              conversationId,
              botMsgId,
              userMsgId,
              model: resolvedModel,
              mode,
              payloadBytes,
              messageChars,
              durationMs: Date.now() - startedAt,
              error: err,
              extra: { failedStep: label },
            }),
            { level: "warn" }
          );
        };
        const bestEffort = async (label, fn) => {
          try {
            await fn();
          } catch (err) {
            logRedisStepFailure(label, err);
          }
        };
        let publishFailureLogged = false;
        let publishFailures = 0;
        const safePublish = async (payload) => {
          try {
            await redis.publish(channel, payload);
          } catch (err) {
            publishFailures += 1;
            if (!publishFailureLogged) {
              publishFailureLogged = true;
              logRedisStepFailure("publish", err);
            }
          }
        };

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
          thinkingLevel,
          messages: llmMessages,
          onChunk: async (chunk) => {
            finalContent += chunk;
            // A rejected publish (Redis OOM) must not abort an otherwise
            // healthy generation: the text is already accumulated, the next
            // chunk retries the publish, and the replay record written by
            // onDone lets the still-connected stream client recover the
            // full reply. (lib/llm.js also swallows onChunk errors into its
            // parse-error catch, but that hid the failure entirely.)
            await safePublish(JSON.stringify(chunk));
          },
          onDone: async () => {
            botPayload.content = finalContent;
            delete botPayload.diagnostic;
            await bestEffort("save-bot-message", () =>
              redis.hset(msgKey, botMsgId, JSON.stringify(botPayload))
            );
            // Replay record for a stream client that subscribes after this
            // [DONE] publish (fast replies / fast errors race the client's
            // stream-open). Written BEFORE [DONE] so /api/chatstream can
            // always tell "finished with this content" from "still running".
            await bestEffort("save-replay-record", () =>
              redis.set(
                `msgdone:${botMsgId}`,
                JSON.stringify({ content: finalContent, diagnostic: null }),
                "EX",
                DONE_REPLAY_TTL_SECONDS
              )
            );
            await safePublish("[DONE]");
            if (publishFailures > 0) {
              console.warn(
                `[chat-diagnostic] ${publishFailures} chunk publish(es) failed for ${requestId}; the saved/replayed reply is the recovery path`
              );
            }
          },
          onError: async (err) => {
            const diagnostic = buildDiagnostic({
              stage: "llm",
              endpoint: "/api/chat",
              method: "POST",
              status: typeof err?.status === "number" ? err.status : null,
              requestId,
              serverRequestId: requestId,
              conversationId,
              botMsgId,
              userMsgId,
              model: resolvedModel,
              mode,
              payloadBytes,
              messageChars,
              durationMs: Date.now() - startedAt,
              error: err,
            });
            logDiagnostic(diagnostic);
            const errorMsg =
              `\n\n⚠️ **Generation failed.**\n\n${truncate(err?.message || "Unknown error")}` +
              `\n\nDiagnostic requestId: ${requestId} (search the server logs for it).`;
            // Each step isolated (see bestEffort above): Redis itself
            // failing must not skip the remaining notifications — under
            // OOM the old all-in-one try meant a rejected HSET also
            // skipped the error text, the diagnostic and [DONE], leaving
            // the stream to hang. The log line above still carries the
            // requestId when nothing can be delivered.
            botPayload.content = finalContent + errorMsg;
            botPayload.diagnostic = diagnostic;
            await bestEffort("save-error-message", () =>
              redis.hset(msgKey, botMsgId, JSON.stringify(botPayload))
            );
            // Same replay record as onDone, written before publishing so
            // a late subscriber gets the error text + diagnostic instead
            // of hanging on a stream whose [DONE] already went out.
            await bestEffort("save-replay-record", () =>
              redis.set(
                `msgdone:${botMsgId}`,
                JSON.stringify({ content: finalContent + errorMsg, diagnostic }),
                "EX",
                DONE_REPLAY_TTL_SECONDS
              )
            );
            await safePublish(JSON.stringify(errorMsg));
            await safePublish(JSON.stringify({ __diagnostic: diagnostic }));
            await safePublish("[DONE]");
          },
        });
      } catch (err) {
        // callLLM routes its own failures to onError; anything reaching here
        // failed outside that (e.g. publishing a chunk). Log it under the
        // same requestId instead of crashing as an unhandled rejection.
        logDiagnostic(
          buildDiagnostic({
            stage: "llm",
            endpoint: "/api/chat",
            method: "POST",
            status: typeof err?.status === "number" ? err.status : null,
            requestId,
            serverRequestId: requestId,
            conversationId,
            botMsgId,
            userMsgId,
            model: resolvedModel,
            mode,
            payloadBytes,
            messageChars,
            durationMs: Date.now() - startedAt,
            error: err,
          })
        );
      }
    };

    try {
      after(runGeneration);
    } catch {
      // after() must be called inside the request lifecycle; if a runtime
      // rejects it, fall back to the old scheduling rather than dropping
      // the generation entirely.
      process.nextTick(runGeneration);
    }

    // Tell the client which model this reply was started with: it may differ
    // from what the tab had in memory if the model changed in Redis meanwhile.
    return NextResponse.json(
      { success: true, model: resolvedModel, requestId, botMsgId, conversationId },
      { headers }
    );
  } catch (err) {
    // Full Redis: make room in the background so a retry goes through.
    if (isRedisOomError(err)) after(() => relieveRedis(redis));
    // Redis down, JSON parse of a stored message, pipeline failure… — this
    // used to surface as a bare "Server returned status 500" with the real
    // reason only in an unhandled server stack trace. Now the client gets
    // the detail and both sides share the requestId.
    const diagnostic = buildDiagnostic({
      stage: "post-chat",
      endpoint: "/api/chat",
      method: "POST",
      status: 500,
      requestId,
      serverRequestId: requestId,
      conversationId,
      botMsgId,
      userMsgId,
      mode,
      payloadBytes,
      messageChars,
      durationMs: Date.now() - startedAt,
      error: err,
    });
    logDiagnostic(diagnostic);
    return NextResponse.json(
      serverErrorBody({ requestId, stage: "post-chat", error: err, status: 500 }),
      { status: 500, headers }
    );
  }
}
