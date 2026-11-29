// lib/settings.js
//
// Helpers for reading and updating global user settings stored in Redis under
// `app_llm_settings` (model, mode, and theme). Because this app has one user
// across all their devices, all three preferences live on the server and are
// merged on update so changing one does not clobber the others.

import { MODES, DEFAULT_MODE, normalizeMode } from './modes.js';
import { normalizeTheme } from './theme.js';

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
    mode: normalizeMode(config.mode),
    theme: normalizeTheme(config.theme),
    modes: MODES,
  };
}

export function mergeSettingsUpdate(rawConfig, body = {}) {
  const existing = parseStoredSettings(rawConfig);
  const input = body && typeof body === 'object' ? body : {};

  return {
    model: input.model !== undefined ? input.model : existing.model,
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
