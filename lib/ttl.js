// lib/ttl.js
//
// The cache lifetime of a conversation, kept in its own file so it can be
// read without pulling in the Redis client.

export const CACHE_TTL_SECONDS = parseInt(process.env.CACHE_TTL_SECONDS || '86400', 10);
