// Counts reflect messages currently stored in random-mode conversations, not a
// separate event log. Deleted chats/messages therefore disappear from usage.
// A branched copy has a new Redis id but retains the source message's usage_id
// and created_at, so copied history is neither double-counted nor moved to the
// day on which the branch was created.
export async function getRandomMessageCounts(redis) {
  const keys = await redis.keys('conv:*');
  const counts = new Map();
  const usageMessages = new Map();
  const chunkSize = 50;

  for (let i = 0; i < keys.length; i += chunkSize) {
    const chunk = keys.slice(i, i + chunkSize);
    const conversations = redis.pipeline();
    chunk.forEach((key) => conversations.hgetall(key));
    const rows = await conversations.exec();
    const messageKeys = [];
    rows.forEach(([err, conversation], index) => {
      if (err) throw err;
      if (conversation?.id && conversation.mode === 'random') {
        messageKeys.push(`msgs:${chunk[index].slice('conv:'.length)}`);
      }
    });
    if (!messageKeys.length) continue;
    const messages = redis.pipeline();
    messageKeys.forEach((key) => messages.hgetall(key));
    const results = await messages.exec();
    for (let resultIndex = 0; resultIndex < results.length; resultIndex++) {
      const [err, hash] = results[resultIndex];
      if (err) throw err;
      for (const [field, raw] of Object.entries(hash || {})) {
        let message;
        try {
          message = typeof raw === 'string' ? JSON.parse(raw) : raw;
        } catch {
          continue;
        }
        if (!message || !['user', 'assistant'].includes(message.role)) continue;
        const timestamp = Number(message.created_at);
        if (!Number.isFinite(timestamp) || timestamp <= 0) continue;
        const date = new Date(timestamp);
        if (!Number.isFinite(date.getTime())) continue;

        const usageId = message.usage_id || message.id;
        // Old or malformed records without an id retain the previous behavior:
        // their conversation and hash field make a unique fallback. Real
        // messages use their stable logical id, shared by every branch copy.
        const dedupKey = (typeof usageId === 'string' && usageId) || Number.isFinite(usageId)
          ? `message:${usageId}`
          : `stored:${messageKeys[resultIndex]}:${field}`;
        const previousTimestamp = usageMessages.get(dedupKey);
        // Copies normally have exactly the same timestamp. If a just-sent
        // local message had no timestamp when it was branched, the source is
        // still earlier than the copy's fallback time. Taking the earliest
        // value also makes the result independent of Redis key order.
        if (previousTimestamp === undefined || timestamp < previousTimestamp) {
          usageMessages.set(dedupKey, timestamp);
        }
      }
    }
  }

  for (const timestamp of usageMessages.values()) {
    const day = new Date(timestamp).toISOString().slice(0, 10);
    counts.set(day, (counts.get(day) || 0) + 1);
  }
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([date, count]) => ({ date, count }));
}

// Use UTC calendar boundaries for all three views. Weeks begin on Monday.
export function buildUsageBuckets(dailyCounts, period, length, now = Date.now()) {
  if (!['day', 'week', 'month'].includes(period) || !Number.isInteger(length) || length < 1) return [];
  const today = new Date(now);
  let start = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  if (period === 'week') start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
  if (period === 'month') start.setUTCDate(1);
  const advance = (date, amount) => {
    const next = new Date(date);
    if (period === 'month') next.setUTCMonth(next.getUTCMonth() + amount);
    else next.setUTCDate(next.getUTCDate() + amount * (period === 'week' ? 7 : 1));
    return next;
  };
  start = advance(start, 1 - length);
  const buckets = Array.from({ length }, (_, i) => ({ date: advance(start, i).toISOString().slice(0, 10), count: 0 }));
  const lookup = new Map(buckets.map((bucket) => [bucket.date, bucket]));
  for (const item of dailyCounts) {
    // Strictly validate calendar dates so malformed saved data cannot shift buckets.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(item.date)) continue;
    const date = new Date(`${item.date}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== item.date || date > today) continue;
    if (period === 'week') date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
    if (period === 'month') date.setUTCDate(1);
    const bucket = lookup.get(date.toISOString().slice(0, 10));
    if (bucket && Number.isFinite(item.count) && item.count >= 0) bucket.count += item.count;
  }
  return buckets;
}
