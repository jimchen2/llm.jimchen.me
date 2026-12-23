// lib/thinking.js
//
// Gemini thinking levels, shared by the settings panel and the server.
// Supported levels per model come from the generateContent docs:
// https://ai.google.dev/gemini-api/docs/generate-content/thinking

// Ordered from the least to the most thinking.
export const THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh'];
export const DEFAULT_THINKING_LEVEL = 'low';

export const THINKING_LEVEL_LABELS = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
};

// Matched by prefix, first match wins: keep specific names above general ones.
const MODEL_LEVELS = [
  ['gemini-helium', ['minimal', 'low', 'medium', 'high', 'xhigh']],
  ['gemini-4-neon', ['low', 'medium', 'high', 'xhigh']],
  ['gemini-4-hydrogen', ['low', 'medium', 'high', 'xhigh']],
  ['gemini-3.6-flash', ['minimal', 'low', 'medium', 'high']],
  ['gemini-3.5-flash-lite', ['minimal', 'low', 'medium', 'high']],
  ['gemini-3.1-flash-lite-image', ['minimal', 'high']],
  ['gemini-3.1-flash-lite', ['minimal', 'low', 'medium', 'high']],
  ['gemini-3-flash-preview', ['minimal', 'low', 'medium', 'high']],
  ['gemini-3-pro-preview', ['low', 'high']],
  ['gemini-nano-banana', ['minimal', 'medium', 'high']],
  ['gemini-robotics-er-2', ['minimal', 'low', 'medium', 'high']],
];

// gemini-3.8-flash, gemini-4-carbon and gemini-3.1-pro take exactly these, and
// they are the safest guess for a model that is not listed above.
const COMMON_LEVELS = ['low', 'medium', 'high'];

// Gemini 2.5 rejects thinkingLevel and takes a token budget instead. These are
// the values Google maps the levels to in its OpenAI-compatible API.
const GEMINI_25_BUDGETS = { low: 1024, medium: 8192, high: 24576 };

function modelId(model) {
  return typeof model === 'string'
    ? model.trim().toLowerCase().replace(/^models\//, '')
    : '';
}

export function isThinkingLevel(level) {
  return THINKING_LEVELS.includes(level);
}

export function getThinkingLevels(model) {
  const id = modelId(model);
  const match = MODEL_LEVELS.find(([prefix]) => id.startsWith(prefix));
  return match ? match[1] : COMMON_LEVELS;
}

// The level a model really runs with. A saved level the model does not support
// (Gemini answers those with a 400) becomes the nearest supported one, the
// lower of the two on a tie.
export function resolveThinkingLevel(model, level) {
  const wanted = THINKING_LEVELS.indexOf(
    isThinkingLevel(level) ? level : DEFAULT_THINKING_LEVEL
  );
  const distance = (candidate) => Math.abs(THINKING_LEVELS.indexOf(candidate) - wanted);
  return getThinkingLevels(model).reduce((best, candidate) =>
    distance(candidate) < distance(best) ? candidate : best
  );
}

// `generationConfig.thinkingConfig` for a generateContent request.
export function buildThinkingConfig(model, level) {
  const resolved = resolveThinkingLevel(model, level);
  if (modelId(model).startsWith('gemini-2.5')) {
    return { thinkingBudget: GEMINI_25_BUDGETS[resolved] };
  }
  return { thinkingLevel: resolved };
}
