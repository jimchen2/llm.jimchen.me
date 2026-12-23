// Counts reflect messages currently stored in random-mode conversations, not a
// separate event log. Deleted chats/messages therefore disappear from usage.
// A branched copy has a new Redis id but retains the source message's usage_id
// and created_at, so copied history is neither double-counted nor moved to the
// day on which the branch was created.

// Usage is grouped by US Central time rather than UTC so a message sent in the
// evening lands on the bar for that day, not on tomorrow's UTC date. Both the
// server-side daily counts and the client-side day/week/month buckets use this
// zone, and the component labels it in the UI.
export const USAGE_TIME_ZONE = 'America/Chicago';
export const USAGE_TIME_ZONE_LABEL = 'US Central Time';

const DAY_MS = 24 * 60 * 60 * 1000;
const zoneDateParts = new Intl.DateTimeFormat('en-US', {
  timeZone: USAGE_TIME_ZONE, year: 'numeric', month: 'numeric', day: 'numeric',
});

// Calendar arithmetic on plain {year, month, day} numbers. Date.UTC is only a
// convenient way to count civil days here; the result is never interpreted in
// any time zone, so DST transitions cannot move a boundary.
function isoDate({ year, month, day }) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// The calendar date an instant falls on in the usage time zone.
function calendarParts(timestamp) {
  const parts = {};
  for (const { type, value } of zoneDateParts.formatToParts(new Date(timestamp))) parts[type] = value;
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day) };
}

// Same date formatted as YYYY-MM-DD, the shape stored in the daily counts.
export function calendarDate(timestamp) {
  return isoDate(calendarParts(timestamp));
}

function dayNumber({ year, month, day }) {
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

function fromDayNumber(day) {
  const date = new Date(day * DAY_MS);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

// 0 = Sunday, matching Date#getDay.
function weekday(day) {
  return new Date(day * DAY_MS).getUTCDay();
}

function addMonths({ year, month, day }, amount) {
  const index = year * 12 + (month - 1) + amount;
  return { year: Math.floor(index / 12), month: (index % 12) + 1, day };
}

export async function getRandomMessageCounts(redis, coldMessages = []) {
  const keys = await redis.keys('conv:*');
  const counts = new Map();
  const usageMessages = new Map();
  const chunkSize = 50;

  const record = (message, storedKey) => {
    if (!message || !['user', 'assistant'].includes(message.role)) return;
    const timestamp = Number(message.created_at);
    if (!Number.isFinite(timestamp) || timestamp <= 0) return;
    const date = new Date(timestamp);
    if (!Number.isFinite(date.getTime())) return;

    const usageId = message.usage_id || message.id;
    // Old or malformed records without an id retain the previous behavior:
    // their conversation and hash field make a unique fallback. Real
    // messages use their stable logical id, shared by every branch copy.
    const dedupKey = (typeof usageId === 'string' && usageId) || Number.isFinite(usageId)
      ? `message:${usageId}`
      : `stored:${storedKey}`;
    const previousTimestamp = usageMessages.get(dedupKey);
    // Copies normally have exactly the same timestamp. If a just-sent
    // local message had no timestamp when it was branched, the source is
    // still earlier than the copy's fallback time. Taking the earliest
    // value also makes the result independent of Redis key order.
    if (previousTimestamp === undefined || timestamp < previousTimestamp) {
      usageMessages.set(dedupKey, timestamp);
    }
  };

  // Conversations moved to Postgres still count towards the history.
  for (const row of coldMessages) record(row, `msgs:${row.conv_id}:${row.msg_id}`);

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
        record(message, `${messageKeys[resultIndex]}:${field}`);
      }
    }
  }

  for (const timestamp of usageMessages.values()) {
    const day = calendarDate(timestamp);
    counts.set(day, (counts.get(day) || 0) + 1);
  }
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([date, count]) => ({ date, count }));
}

// Build buckets from the usage time zone's calendar boundaries for all three
// views. Weeks begin on Monday. Daily counts arrive as plain YYYY-MM-DD dates
// (already grouped into the same zone by the server), so `now` only decides
// which date counts as today.
export function buildUsageBuckets(dailyCounts, period, length, now = Date.now()) {
  if (!['day', 'week', 'month'].includes(period) || !Number.isInteger(length) || length < 1) return [];
  const todayDay = dayNumber(calendarParts(now));
  const toMonday = (day) => day - (weekday(day) + 6) % 7;
  let startDay = todayDay;
  if (period === 'week') startDay = toMonday(startDay);
  if (period === 'month') startDay = dayNumber({ ...fromDayNumber(startDay), day: 1 });
  const advance = (day, amount) => {
    if (period === 'month') return dayNumber(addMonths(fromDayNumber(day), amount));
    return day + amount * (period === 'week' ? 7 : 1);
  };
  startDay = advance(startDay, 1 - length);
  const buckets = Array.from({ length }, (_, i) => ({ date: isoDate(fromDayNumber(advance(startDay, i))), count: 0 }));
  const lookup = new Map(buckets.map((bucket) => [bucket.date, bucket]));
  for (const item of dailyCounts) {
    // Strictly validate calendar dates so malformed saved data cannot shift buckets.
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(item.date);
    if (!match) continue;
    let day = dayNumber({ year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) });
    if (isoDate(fromDayNumber(day)) !== item.date || day > todayDay) continue;
    if (period === 'week') day = toMonday(day);
    if (period === 'month') day = dayNumber({ ...fromDayNumber(day), day: 1 });
    const bucket = lookup.get(isoDate(fromDayNumber(day)));
    if (bucket && Number.isFinite(item.count) && item.count >= 0) bucket.count += item.count;
  }
  return buckets;
}
