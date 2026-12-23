// lib/redisPipeline.js
//
// Checked pipeline execution + stream-subscribe retry pacing, kept free of
// the Redis client (like lib/ttl.js) so it can be unit-tested without a
// Redis server or ioredis installed.
//
// Why "checked": ioredis `pipeline.exec()` does NOT reject when an
// individual command fails — it resolves with one `[err, result]` pair per
// queued command. The send path used to `await pipeline.exec()` and return
// success unconditionally, so when a full Redis (`noeviction`, used_memory
// over maxmemory) rejected the HSETs with "OOM command not allowed", POST
// /api/chat still answered `{success: true}`, generation started against a
// store that had saved nothing, and the failure only surfaced downstream as
// a mysterious open-stream 500 (the SUBSCRIBE got the same OOM reply). The
// routes that must not lie about having saved something use
// execPipelineChecked() and let the first per-command error fail the request
// with a structured diagnostic instead.

export function firstPipelineError(results) {
  if (!Array.isArray(results)) return null;
  for (const entry of results) {
    const err = entry?.[0];
    if (!err) continue;
    if (err instanceof Error) return err;
    return new Error(err?.message ? String(err.message) : String(err));
  }
  return null;
}

export async function execPipelineChecked(pipeline) {
  const results = await pipeline.exec();
  const err = firstPipelineError(results);
  if (err) throw err;
  return results;
}

// /api/chatstream subscribes to the reply channel on a shared connection.
// A failed SUBSCRIBE (Redis OOM-rejecting it, a reconnect in flight, …) used
// to kill the stream instantly — typically ~2 ms in, before the LLM had even
// produced a token — even though the reply would finish seconds later and
// the stream already polls the replay record (`msgdone:{id}`, a plain GET
// that keeps working under OOM). Retrying the subscribe with backoff keeps
// the stream open for that recovery instead of forcing a resend.
export const SUBSCRIBE_RETRY_BASE_MS = 1_000;
export const SUBSCRIBE_RETRY_MAX_MS = 10_000;

export function subscribeRetryDelayMs(attempt) {
  const n = Math.max(1, Math.floor(Number(attempt)) || 1);
  return Math.min(SUBSCRIBE_RETRY_MAX_MS, SUBSCRIBE_RETRY_BASE_MS * 2 ** (n - 1));
}
