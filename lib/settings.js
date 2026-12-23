// lib/settings.js
//
// Helpers for reading and updating global user settings stored in Redis under
// `app_llm_settings` (model, thinking level, mode, and theme). Because this app
// has one user across all their devices, all of these preferences live on the
// server and are merged on update so changing one does not clobber the others.

import { MODES, DEFAULT_MODE, normalizeMode } from './modes.js';
import { normalizeTheme } from './theme.js';
import { DEFAULT_THINKING_LEVEL, isThinkingLevel } from './thinking.js';

export const SETTINGS_KEY = 'app_llm_settings';
export const FALLBACK_MODEL = 'gemini-3.8-flash';

export function parseStoredSettings(rawConfig) {
  if (!rawConfig) return {};
  try {
    const parsed = JSON.parse(rawConfig);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function buildSettingsResponse(rawConfig, defaultModelEnv = process.env.DEFAULT_MODEL) {
  const config = parseStoredSettings(rawConfig);
  return {
    model: config.model ?? defaultModelEnv ?? FALLBACK_MODEL,
    thinkingLevel: resolveStoredThinkingLevel(rawConfig),
    mode: normalizeMode(config.mode),
    theme: normalizeTheme(config.theme),
    modes: MODES,
  };
}

// The model a chat request should run with. The model saved in Redis settings
// is the source of truth: the user can change it (on any device), and a tab
// that has been open for a while still carries the old value. A stale model
// sent by the client must not win over the current one in Redis — the stored
// model is used whenever there is one. The request's model and the environment
// default are only fallbacks for when no model has been saved yet.
export function resolveRequestModel(
  rawConfig,
  requestedModel,
  defaultModelEnv = process.env.DEFAULT_MODEL
) {
  const config = parseStoredSettings(rawConfig);
  const stored = typeof config.model === 'string' ? config.model.trim() : '';
  if (stored) return stored;

  const requested = typeof requestedModel === 'string' ? requestedModel.trim() : '';
  if (requested) return requested;

  return defaultModelEnv || FALLBACK_MODEL;
}

// The saved thinking level. lib/llm.js adjusts it to what the model supports.
export function resolveStoredThinkingLevel(rawConfig) {
  const { thinkingLevel } = parseStoredSettings(rawConfig);
  return isThinkingLevel(thinkingLevel) ? thinkingLevel : DEFAULT_THINKING_LEVEL;
}

export function mergeSettingsUpdate(rawConfig, body = {}) {
  const existing = parseStoredSettings(rawConfig);
  const input = body && typeof body === 'object' ? body : {};
  // An invalid level never replaces the saved one.
  const thinkingLevel = [input.thinkingLevel, existing.thinkingLevel].find(isThinkingLevel);

  return {
    model: input.model !== undefined ? input.model : existing.model,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    mode: normalizeMode(
      input.mode !== undefined
        ? input.mode || DEFAULT_MODE
        : existing.mode || DEFAULT_MODE
    ),
    theme: normalizeTheme(
      input.theme !== undefined ? input.theme : existing.theme
    ),
  };
}
