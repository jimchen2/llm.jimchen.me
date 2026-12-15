// lib/testConversations.js
//
// Sample conversations used by test mode (TEST_MODE=true). This file is pure
// data with no imports, so both the memory store (lib/memoryStore.js, used when
// there is no Redis) and the Redis seeder (lib/testSeed.js) can share it.
//
// IDs are fixed, so seeding again is harmless.

export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;

export const TEST_CONVERSATIONS = [
  {
    id: 'test-conv-coding',
    title: 'Binary search complexity',
    mode: 'default',
    ageMs: 3 * HOUR,
    messages: [
      {
        role: 'user',
        content: 'What is the time complexity of binary search?',
      },
      {
        role: 'assistant',
        model: 'gemini-3.8-flash',
        content:
          'Binary search runs in **O(log n)** time. Each comparison halves the remaining range, so it needs at most about log₂(n) comparisons. The iterative version uses O(1) extra space.\n\n' +
          '```python\n' +
          'def binary_search(arr, target):\n' +
          '    lo, hi = 0, len(arr) - 1\n' +
          '    while lo <= hi:\n' +
          '        mid = (lo + hi) // 2\n' +
          '        if arr[mid] == target:\n' +
          '            return mid\n' +
          '        if arr[mid] < target:\n' +
          '            lo = mid + 1\n' +
          '        else:\n' +
          '            hi = mid - 1\n' +
          '    return -1\n' +
          '```',
      },
      {
        role: 'user',
        content: 'Does it work on unsorted input?',
      },
      {
        role: 'assistant',
        model: 'gemini-3.8-flash',
        content:
          'No. Binary search depends on the array being sorted. On unsorted input, the halving step can throw away the half that holds the target.',
      },
    ],
  },
  {
    id: 'test-conv-math',
    title: 'Geometric series and a comparison',
    mode: 'default',
    // Older than a day: the automatic archive rule moves it into the
    // archive the first time the chat list is read.
    ageMs: 26 * HOUR,
    messages: [
      {
        role: 'user',
        content: 'Show me the geometric series formula and a quick example.',
      },
      {
        role: 'assistant',
        model: 'gemini-3.1-pro',
        content:
          'For $|r| < 1$ the infinite geometric series converges:\n\n' +
          '$$\\sum_{k=0}^{\\infty} ar^k = \\frac{a}{1-r}$$\n\n' +
          'With $a = 1$ and $r = \\tfrac{1}{2}$:\n\n' +
          '$$1 + \\frac{1}{2} + \\frac{1}{4} + \\cdots = \\frac{1}{1-\\tfrac{1}{2}} = 2$$\n\n' +
          '| Partial sum | Value |\n' +
          '| --- | --- |\n' +
          '| $S_1$ | 1 |\n' +
          '| $S_2$ | 1.5 |\n' +
          '| $S_3$ | 1.75 |\n' +
          '| $S_4$ | 1.875 |\n\n' +
          'The partial sums approach 2 from below, and the error after $n$ terms is $r^n$.',
      },
      {
        role: 'user',
        content: 'What if r = 2?',
      },
      {
        role: 'assistant',
        model: 'gemini-3.1-pro',
        content:
          'Then the series diverges: $1 + 2 + 4 + 8 + \\cdots$ grows without bound, so there is no finite sum. The formula $\\frac{a}{1-r}$ only applies when $|r| < 1$.',
      },
    ],
  },
  {
    id: 'test-conv-russian',
    title: 'Исправление грамматики',
    mode: 'grammar',
    ageMs: 2 * HOUR,
    messages: [
      {
        role: 'user',
        content: 'Вчера я ходил в магазине и купил хлеб.',
      },
      {
        role: 'assistant',
        model: 'gemini-3.8-flash',
        content:
          'Вчера я ходил в ~~магазине~~ **магазин** и купил хлеб.',
      },
    ],
  },
  {
    id: 'test-conv-practical',
    title: 'What is a hash table?',
    mode: 'practical',
    ageMs: 1 * HOUR,
    messages: [
      {
        role: 'user',
        content: 'What is a hash table?',
      },
      {
        role: 'assistant',
        model: 'gemini-3.8-flash',
        content:
          'A hash table maps keys to values. A hash function turns each key into an array index, so lookups take O(1) on average.',
      },
      {
        role: 'user',
        content: 'What about collisions?',
      },
      {
        role: 'assistant',
        model: 'gemini-3.8-flash',
        content: 'Collisions are handled by chaining (a list per bucket) or by open addressing (probing for a free slot).',
      },
    ],
  },
  {
    id: 'test-conv-random',
    title: 'Why is the sky blue?',
    // Random mode sends no system prompt, so the sample is an off-topic,
    // free-form question. Its conversation and messages are seeded without a
    // TTL, just like anything else written in random mode.
    mode: 'random',
    ageMs: 30 * MINUTE,
    messages: [
      {
        role: 'user',
        content: 'Why is the sky blue? You can ignore the usual coding rules here.',
      },
      {
        role: 'assistant',
        model: 'gemini-3.8-flash',
        content:
          'Sunlight contains every colour. Air molecules scatter the short blue wavelengths far more strongly than the long red ones (Rayleigh scattering), so blue light reaches your eyes from every direction in the sky. At sunset the light travels farther through the atmosphere, the blue is scattered away, and the reds come through.',
      },
    ],
  },
  {
    id: 'test-conv-branching',
    title: 'Branching demo',
    mode: 'default',
    ageMs: 30 * MINUTE,
    // Archived by hand: it starts in the archive instead of the chat list.
    archived: true,
    messages: [
      {
        role: 'user',
        content: 'Give me one advantage of a linked list over an array.',
      },
      {
        role: 'assistant',
        model: 'gemini-3.8-flash',
        content:
          'Inserting or deleting a node at a known position is **O(1)** and never requires moving the rest of the elements.',
      },
      {
        role: 'user',
        content: 'And one disadvantage?',
      },
      {
        role: 'assistant',
        model: 'gemini-3.8-flash',
        content:
          'No random access: reaching element $i$ costs **O(i)** pointer hops, while an array is O(1). Nodes also need extra memory for the pointers.',
      },
    ],
  },
];

// Writes the samples through a Redis-compatible client. Shared by the Redis
// seeder and the memory store so both produce identical data.
export function buildSeedCommands(client, now = Date.now(), ttlSeconds = 86400) {
  const pipeline = client.pipeline();

  for (const conv of TEST_CONVERSATIONS) {
    const createdAt = now - conv.ageMs;
    const convKey = `conv:${conv.id}`;
    const msgKey = `msgs:${conv.id}`;

    // Archived samples live in the archive index, the others in the chat
    // list.
    if (conv.archived) pipeline.zadd('conversations:archived:index', createdAt, conv.id);
    else pipeline.zadd('conversations:index', createdAt, conv.id);
    pipeline.hset(convKey, {
      id: conv.id,
      title: conv.title,
      created_at: createdAt,
      // The last activity in the conversation: the automatic archive rule
      // looks at this.
      updated_at: createdAt,
      mode: conv.mode,
      ...(conv.archived ? { archived: '1', archived_at: createdAt, archived_reason: 'manual' } : {}),
    });
    // Random-mode samples are seeded exactly like a real random-mode
    // conversation: no TTL at all (PERSIST clears any earlier one). Archived
    // samples are kept around as well.
    if (conv.mode === 'random' || conv.archived) pipeline.persist(convKey);
    else pipeline.expire(convKey, ttlSeconds);

    let parentId = null;
    conv.messages.forEach((m, i) => {
      const id = `${conv.id}-msg-${i + 1}`;
      const payload = {
        id,
        conversation_id: conv.id,
        parent_id: parentId,
        role: m.role,
        content: m.content,
        // Assistant samples remember the model that produced them, like any
        // real reply does.
        ...(m.model ? { model: m.model } : {}),
        created_at: createdAt + (i + 1) * MINUTE,
      };
      pipeline.hset(msgKey, id, JSON.stringify(payload));
      parentId = id;
    });
    if (conv.mode === 'random' || conv.archived) pipeline.persist(msgKey);
    else pipeline.expire(msgKey, ttlSeconds);
  }

  // The shared index holds at least one never-expiring random-mode sample, so
  // it is kept forever too (GET /api/conversations prunes stale IDs).
  if (TEST_CONVERSATIONS.some((conv) => conv.mode === 'random')) {
    pipeline.persist('conversations:index');
  } else {
    pipeline.expire('conversations:index', ttlSeconds);
  }

  // The archive index holds the archived samples, which never expire.
  if (TEST_CONVERSATIONS.some((conv) => conv.archived)) {
    pipeline.persist('conversations:archived:index');
  }
  return pipeline;
}
