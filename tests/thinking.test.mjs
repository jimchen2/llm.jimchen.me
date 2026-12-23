import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildThinkingConfig,
  getThinkingLevels,
  resolveThinkingLevel,
} from '../lib/thinking.js';
import {
  buildSettingsResponse,
  mergeSettingsUpdate,
  resolveStoredThinkingLevel,
} from '../lib/settings.js';

test('getThinkingLevels follows the Gemini docs per model', () => {
  assert.deepEqual(getThinkingLevels('gemini-3.8-flash'), ['low', 'medium', 'high']);
  assert.deepEqual(getThinkingLevels('gemini-3.6-flash'), ['minimal', 'low', 'medium', 'high']);
  assert.deepEqual(getThinkingLevels('gemini-4-neon'), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(getThinkingLevels(' models/gemini-helium '), ['minimal', 'low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(getThinkingLevels('gemini-3.1-flash-lite-image'), ['minimal', 'high']);
  for (const model of ['some-future-model', '', undefined]) {
    assert.deepEqual(getThinkingLevels(model), ['low', 'medium', 'high']);
  }
});

test('resolveThinkingLevel keeps supported levels and moves others to the nearest', () => {
  assert.equal(resolveThinkingLevel('gemini-3.8-flash', 'high'), 'high');
  assert.equal(resolveThinkingLevel('gemini-3.8-flash', 'minimal'), 'low');
  assert.equal(resolveThinkingLevel('gemini-3.8-flash', 'xhigh'), 'high');
  assert.equal(resolveThinkingLevel('gemini-3-pro-preview', 'medium'), 'low');
  assert.equal(resolveThinkingLevel('gemini-3.8-flash', undefined), 'low');
  assert.equal(resolveThinkingLevel('gemini-3.8-flash', 'nonsense'), 'low');
});

test('buildThinkingConfig sends a budget instead of a level to Gemini 2.5', () => {
  assert.deepEqual(buildThinkingConfig('gemini-3.8-flash', 'medium'), { thinkingLevel: 'medium' });
  assert.deepEqual(buildThinkingConfig('gemini-2.5-flash-lite', 'medium'), { thinkingBudget: 8192 });
  assert.deepEqual(buildThinkingConfig('gemini-2.5-flash-lite', 'xhigh'), { thinkingBudget: 24576 });
});

test('the thinking level is saved with the other settings and survives partial updates', () => {
  assert.equal(buildSettingsResponse(null).thinkingLevel, 'low');

  const saved = mergeSettingsUpdate(null, { model: 'gemini-3.8-flash', thinkingLevel: 'high' });
  assert.equal(saved.thinkingLevel, 'high');

  const afterTheme = mergeSettingsUpdate(JSON.stringify(saved), { theme: 'dark' });
  assert.equal(afterTheme.thinkingLevel, 'high');

  const afterInvalid = mergeSettingsUpdate(JSON.stringify(afterTheme), { thinkingLevel: 'nonsense' });
  assert.equal(afterInvalid.thinkingLevel, 'high');
  assert.equal(resolveStoredThinkingLevel(JSON.stringify(afterInvalid)), 'high');
  assert.equal(resolveStoredThinkingLevel('not-json'), 'low');
});
