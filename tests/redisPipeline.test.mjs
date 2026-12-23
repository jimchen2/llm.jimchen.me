import test from 'node:test';
import assert from 'node:assert/strict';
import {
  firstPipelineError,
  execPipelineChecked,
  subscribeRetryDelayMs,
  SUBSCRIBE_RETRY_BASE_MS,
  SUBSCRIBE_RETRY_MAX_MS,
} from '../lib/redisPipeline.js';
import { createMemoryRedis } from '../lib/memoryStore.js';

const OOM = "OOM command not allowed when used memory > 'maxmemory'.";

test('firstPipelineError finds the first per-command error', () => {
  assert.equal(firstPipelineError(null), null);
  assert.equal(firstPipelineError([]), null);
  assert.equal(firstPipelineError([[null, 'OK'], [null, 1]]), null);
  const err = firstPipelineError([[null, 'OK'], [new Error(OOM), null], [new Error('later'), null]]);
  assert.equal(err.message, OOM);
  // Non-Error rejections (some clients) are wrapped, not passed through raw.
  assert.equal(firstPipelineError([[{ message: 'boom' }, null]]).message, 'boom');
});

test('execPipelineChecked throws the command error instead of resolving past it', async () => {
  // This is the ioredis shape that made POST /api/chat report success while
  // a full Redis rejected every HSET: exec() resolves, errors ride along.
  const failing = { exec: async () => [[new Error(OOM), null], [null, 'OK']] };
  await assert.rejects(() => execPipelineChecked(failing), /OOM command not allowed/);

  const ok = { exec: async () => [[null, 'OK']] };
  assert.deepEqual(await execPipelineChecked(ok), [[null, 'OK']]);
});

test('execPipelineChecked works against the in-memory store pipeline', async () => {
  const redis = createMemoryRedis();
  const pipeline = redis.pipeline();
  pipeline.hset('pipeline-check', 'field', 'value');
  const results = await execPipelineChecked(pipeline);
  assert.equal(results[0][0], null);
  assert.equal((await redis.hgetall('pipeline-check')).field, 'value');
});

test('subscribe retry backs off exponentially and is capped', () => {
  assert.equal(subscribeRetryDelayMs(1), SUBSCRIBE_RETRY_BASE_MS);
  assert.equal(subscribeRetryDelayMs(2), SUBSCRIBE_RETRY_BASE_MS * 2);
  assert.equal(subscribeRetryDelayMs(3), SUBSCRIBE_RETRY_BASE_MS * 4);
  assert.equal(subscribeRetryDelayMs(100), SUBSCRIBE_RETRY_MAX_MS);
  // Garbage attempts fall back to the base delay rather than NaN.
  assert.equal(subscribeRetryDelayMs(0), SUBSCRIBE_RETRY_BASE_MS);
  assert.equal(subscribeRetryDelayMs(undefined), SUBSCRIBE_RETRY_BASE_MS);
});
