import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SETTINGS_KEY,
  FALLBACK_MODEL,
  buildSettingsResponse,
  mergeSettingsUpdate,
} from '../lib/settings.js';
import { createMemoryRedis } from '../lib/memoryStore.js';

test('buildSettingsResponse returns defaults when nothing is stored or JSON is invalid', () => {
  for (const raw of [null, undefined, '', 'not-json']) {
    const res = buildSettingsResponse(raw, 'gemini-test');
    assert.equal(res.model, 'gemini-test');
    assert.equal(res.mode, 'default');
    assert.equal(res.theme, 'light');
    assert.ok(res.modes && res.modes.default && res.modes.random);
  }

  const fallback = buildSettingsResponse(null, undefined);
  assert.equal(fallback.model, FALLBACK_MODEL);
});

test('buildSettingsResponse normalizes stored mode and theme', () => {
  const res = buildSettingsResponse(
    JSON.stringify({ model: 'gemini-2.5-pro', mode: 'grammar', theme: 'telegram' })
  );
  assert.equal(res.model, 'gemini-2.5-pro');
  assert.equal(res.mode, 'grammar');
  assert.equal(res.theme, 'telegram');

  const invalid = buildSettingsResponse(
    JSON.stringify({ model: 'gemini-2.5-pro', mode: 'unknown', theme: 'neon' })
  );
  assert.equal(invalid.mode, 'default');
  assert.equal(invalid.theme, 'light');
});

test('mergeSettingsUpdate preserves existing settings on partial updates', () => {
  // Device 1 saves initial model, mode, and theme.
  const initial = mergeSettingsUpdate(null, {
    model: 'gemini-2.5-pro',
    mode: 'grammar',
    theme: 'telegram',
  });
  assert.deepEqual(initial, {
    model: 'gemini-2.5-pro',
    mode: 'grammar',
    theme: 'telegram',
  });

  // Switching mode without sending theme keeps the saved theme intact.
  const afterModeSwitch = mergeSettingsUpdate(JSON.stringify(initial), {
    model: 'gemini-2.5-pro',
    mode: 'practical',
  });
  assert.deepEqual(afterModeSwitch, {
    model: 'gemini-2.5-pro',
    mode: 'practical',
    theme: 'telegram',
  });

  // Changing theme alone keeps the saved model and mode intact.
  const afterThemeChange = mergeSettingsUpdate(JSON.stringify(afterModeSwitch), {
    theme: 'brutalist',
  });
  assert.deepEqual(afterThemeChange, {
    model: 'gemini-2.5-pro',
    mode: 'practical',
    theme: 'brutalist',
  });

  // Unknown themes fall back to light.
  const afterInvalidTheme = mergeSettingsUpdate(JSON.stringify(afterThemeChange), {
    theme: 'invalid-theme',
  });
  assert.deepEqual(afterInvalidTheme, {
    model: 'gemini-2.5-pro',
    mode: 'practical',
    theme: 'light',
  });
});

test('theme persists alongside mode in Redis across devices', async () => {
  const redis = createMemoryRedis();
  await redis.del(SETTINGS_KEY);

  // Device A saves mode and theme.
  const saved = mergeSettingsUpdate(await redis.get(SETTINGS_KEY), {
    model: 'gemini-3.8-flash',
    mode: 'random',
    theme: 'telegram',
  });
  await redis.set(SETTINGS_KEY, JSON.stringify(saved));

  // Device B fetches settings and sees the exact same mode and theme.
  const deviceB = buildSettingsResponse(await redis.get(SETTINGS_KEY));
  assert.equal(deviceB.model, 'gemini-3.8-flash');
  assert.equal(deviceB.mode, 'random');
  assert.equal(deviceB.theme, 'telegram');

  // Device B updates only the theme; mode and model stay untouched for Device A.
  const updated = mergeSettingsUpdate(await redis.get(SETTINGS_KEY), {
    theme: 'dark',
  });
  await redis.set(SETTINGS_KEY, JSON.stringify(updated));

  const deviceA = buildSettingsResponse(await redis.get(SETTINGS_KEY));
  assert.equal(deviceA.model, 'gemini-3.8-flash');
  assert.equal(deviceA.mode, 'random');
  assert.equal(deviceA.theme, 'dark');

  await redis.del(SETTINGS_KEY);
});
