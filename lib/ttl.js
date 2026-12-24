// lib/ttl.js
//
// The lifetime of the test-mode seed marker (`test_mode:seeded`), so the
// sample conversations are written again a day after they were deleted.
// Conversations themselves no longer expire at all — nothing gets a TTL.
export const CACHE_TTL_SECONDS = parseInt(process.env.CACHE_TTL_SECONDS || '86400', 10);
