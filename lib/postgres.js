// lib/postgres.js
//
// Optional PostgreSQL cold-storage layer for conversations older than
// COLD_STORAGE_DAYS (default 7 days). When neither DATABASE_URL nor
// POSTGRES_URL is set (or in test mode), every helper safely reports
// unconfigured so the app keeps working on Redis alone.

import pg from 'pg';
import { isTestMode } from './testMode.js';

const { Pool } = pg;

function getConnectionString() {
  if (isTestMode()) return null;
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.NILEDB_URL || null;
}

export function isPostgresConfigured() {
  return Boolean(getConnectionString());
}

let pool = null;
let schemaPromise = null;

export function getPool() {
  const connectionString = getConnectionString();
  if (!connectionString) return null;
  if (!pool) {
    const isLocal =
      connectionString.includes('localhost') ||
      connectionString.includes('127.0.0.1');
    pool = new Pool({
      connectionString,
      max: 3,
      idleTimeoutMillis: 15000,
      connectionTimeoutMillis: 10000,
      ssl: isLocal ? false : { rejectUnauthorized: false },
    });
    // An idle connection dropped by the server is emitted here; without a
    // listener it would crash the whole process.
    pool.on('error', (err) => console.error('Postgres idle client error', err.message));
  }
  return pool;
}

// Runs once per process; a failure is not cached, so the next call retries.
export async function ensureSchema() {
  const p = getPool();
  if (!p) return false;
  schemaPromise ??= createSchema(p).catch((err) => {
    schemaPromise = null;
    throw err;
  });
  await schemaPromise;
  return true;
}

async function createSchema(p) {
  await p.query(`
    CREATE TABLE IF NOT EXISTS archived_conversations (
      id TEXT PRIMARY KEY,
      mode TEXT,
      title TEXT,
      data JSONB NOT NULL,
      last_activity_at BIGINT NOT NULL DEFAULT 0,
      archived_at BIGINT NOT NULL DEFAULT 0,
      migrated_at BIGINT NOT NULL DEFAULT 0
    );
  `);
  await p.query(`
    CREATE INDEX IF NOT EXISTS idx_archived_conversations_last_activity
      ON archived_conversations (last_activity_at DESC);
  `);
  await p.query(`
    CREATE TABLE IF NOT EXISTS archived_messages (
      conv_id TEXT NOT NULL REFERENCES archived_conversations(id) ON DELETE CASCADE,
      msg_id TEXT NOT NULL,
      data JSONB NOT NULL,
      PRIMARY KEY (conv_id, msg_id)
    );
  `);
  await p.query(`
    CREATE INDEX IF NOT EXISTS idx_archived_messages_msg_id ON archived_messages (msg_id);
  `);
}

// Writes a conversation hash and its messages hash to Postgres in a single
// transaction. Safe to call repeatedly (idempotent upsert).
export async function archiveConversationToPostgres(convId, convData, messagesHash = {}) {
  const p = getPool();
  if (!p) throw new Error('Postgres is not configured (DATABASE_URL / POSTGRES_URL missing).');
  await ensureSchema();

  const now = Date.now();
  const lastActivityAt =
    Number(convData.updated_at) ||
    Number(convData.last_activity_at) ||
    Number(convData.created_at) ||
    0;
  const archivedAt = Number(convData.archived_at) || now;
  const mode = convData.mode || null;
  const title = convData.title || null;

  const client = await p.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO archived_conversations (id, mode, title, data, last_activity_at, archived_at, migrated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET
         mode = EXCLUDED.mode,
         title = EXCLUDED.title,
         data = EXCLUDED.data,
         last_activity_at = EXCLUDED.last_activity_at,
         archived_at = EXCLUDED.archived_at,
         migrated_at = EXCLUDED.migrated_at`,
      [convId, mode, title, JSON.stringify({ ...convData, id: convId }), lastActivityAt, archivedAt, now]
    );

    // Replace rather than merge, so a message deleted since an earlier copy
    // cannot come back. An unparseable message throws: the conversation then
    // simply stays in Redis.
    await client.query('DELETE FROM archived_messages WHERE conv_id = $1', [convId]);
    const messages = Object.fromEntries(
      Object.entries(messagesHash || {}).map(([msgId, raw]) => [
        msgId,
        typeof raw === 'string' ? JSON.parse(raw) : raw,
      ])
    );
    const expected = Object.keys(messages).length;
    if (expected > 0) {
      const inserted = await client.query(
        `INSERT INTO archived_messages (conv_id, msg_id, data)
         SELECT $1, key, value FROM jsonb_each($2::jsonb)`,
        [convId, JSON.stringify(messages)]
      );
      if (inserted.rowCount !== expected) {
        throw new Error(`Postgres stored ${inserted.rowCount} of ${expected} messages`);
      }
    }

    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function getConversationFromPostgres(convId) {
  const p = getPool();
  if (!p) return null;
  await ensureSchema();

  const convRes = await p.query(
    `SELECT data FROM archived_conversations WHERE id = $1`,
    [convId]
  );
  if (!convRes.rows.length) return null;

  const msgsRes = await p.query(
    `SELECT msg_id, data FROM archived_messages WHERE conv_id = $1`,
    [convId]
  );
  const messages = {};
  for (const row of msgsRes.rows) {
    messages[row.msg_id] =
      typeof row.data === 'string' ? row.data : JSON.stringify(row.data);
  }
  return { conv: convRes.rows[0].data, messages };
}

// Cold conversations, most recently used first. `excludeIds` are the ones Redis
// also holds: the Redis copy is the live one and must not be listed twice.
export async function listColdConversationsFromPostgres({ limit = 50, offset = 0, excludeIds = [] } = {}) {
  const p = getPool();
  if (!p) return { items: [], count: 0 };
  await ensureSchema();

  const countRes = await p.query(
    `SELECT COUNT(*)::int AS count FROM archived_conversations WHERE id <> ALL($1::text[])`,
    [excludeIds]
  );
  const count = countRes.rows[0]?.count ?? 0;
  if (limit <= 0 || count === 0) return { items: [], count };
  const listRes = await p.query(
    `SELECT data FROM archived_conversations
     WHERE id <> ALL($1::text[])
     ORDER BY last_activity_at DESC, id
     LIMIT $2 OFFSET $3`,
    [excludeIds, limit, Math.max(0, offset)]
  );
  return { items: listRes.rows.map((r) => r.data), count };
}

// Which cold conversation holds a message (edits and deletes only send its ID).
export async function findColdConversationIdByMessage(msgId) {
  const p = getPool();
  if (!p) return null;
  await ensureSchema();
  const res = await p.query(`SELECT conv_id FROM archived_messages WHERE msg_id = $1 LIMIT 1`, [msgId]);
  return res.rows[0]?.conv_id ?? null;
}

// Just the fields the random-mode usage chart counts, never the text itself.
export async function getColdRandomUsageMessages() {
  const p = getPool();
  if (!p) return [];
  await ensureSchema();
  const res = await p.query(
    `SELECT m.conv_id, m.msg_id, m.data->'id' AS id, m.data->'usage_id' AS usage_id,
            m.data->>'role' AS role, m.data->>'created_at' AS created_at
     FROM archived_messages m JOIN archived_conversations c ON c.id = m.conv_id
     WHERE c.mode = 'random'`
  );
  return res.rows;
}

export async function deleteConversationFromPostgres(convId) {
  const p = getPool();
  if (!p) return false;
  await ensureSchema();
  const res = await p.query(`DELETE FROM archived_conversations WHERE id = $1`, [convId]);
  return res.rowCount > 0;
}
