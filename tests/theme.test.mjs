import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  THEME_INIT_SCRIPT,
  applyThemePreference,
  getRootThemeAttribute,
  getSavedTheme,
  initializeTheme,
  normalizeTheme,
  parseThemeCookie,
  subscribeToThemeChange,
} from '../lib/theme.js';

function runInitScript({ cookie = '', presetDatasetTheme } = {}) {
  let writes = 0;
  const store = {};
  if (presetDatasetTheme !== undefined) {
    store.theme = presetDatasetTheme;
  }

  const dataset = new Proxy(store, {
    set(target, prop, value) {
      writes += 1;
      target[prop] = String(value);
      return true;
    },
    deleteProperty(target, prop) {
      delete target[prop];
      return true;
    },
  });

  const context = {
    document: {
      cookie,
      documentElement: { dataset },
    },
  };

  vm.runInNewContext(THEME_INIT_SCRIPT, context);
  return { dataset: store, writes };
}

test('normalizeTheme and getRootThemeAttribute map themes to root html attributes', () => {
  assert.equal(normalizeTheme('telegram'), 'telegram');
  assert.equal(normalizeTheme('telegram-dark'), 'telegram-dark');
  assert.equal(normalizeTheme('brutalist'), 'brutalist');
  assert.equal(normalizeTheme('dark'), 'dark');
  assert.equal(normalizeTheme('light'), 'light');
  assert.equal(normalizeTheme(undefined), 'light');
  assert.equal(normalizeTheme('unknown'), 'light');

  // Scoped CSS themes set html[data-theme]; light and dark omit the attribute.
  assert.equal(getRootThemeAttribute('telegram'), 'telegram');
  assert.equal(getRootThemeAttribute('telegram-dark'), 'telegram-dark');
  assert.equal(getRootThemeAttribute('brutalist'), 'brutalist');
  assert.equal(getRootThemeAttribute('dark'), undefined);
  assert.equal(getRootThemeAttribute('light'), undefined);
  assert.equal(getRootThemeAttribute(undefined), undefined);
});

test('parseThemeCookie reads the saved theme from Cookie headers and document.cookie', () => {
  assert.equal(parseThemeCookie('theme=telegram'), 'telegram');
  assert.equal(parseThemeCookie('theme=telegram-dark'), 'telegram-dark');
  assert.equal(parseThemeCookie('foo=1; theme=telegram-dark; bar=2'), 'telegram-dark');
  assert.equal(parseThemeCookie('foo=1; theme=telegram; bar=2'), 'telegram');
  assert.equal(parseThemeCookie('other_theme=telegram; theme=brutalist'), 'brutalist');
  assert.equal(parseThemeCookie('other_theme=telegram'), 'light');
  assert.equal(parseThemeCookie('theme=dark'), 'dark');
  assert.equal(parseThemeCookie('theme=invalid'), 'light');
  assert.equal(parseThemeCookie(''), 'light');
});

test('THEME_INIT_SCRIPT applies telegram, telegram-dark and brutalist before first paint without redundant writes', () => {
  // Cached/static HTML fallback: sets data-theme="telegram" before body paint.
  const fromEmpty = runInitScript({ cookie: 'a=1; theme=telegram' });
  assert.equal(fromEmpty.dataset.theme, 'telegram');
  assert.equal(fromEmpty.writes, 1);

  // SSR already rendered <html data-theme="telegram">: no redundant DOM mutation.
  const alreadySet = runInitScript({
    cookie: 'theme=telegram',
    presetDatasetTheme: 'telegram',
  });
  assert.equal(alreadySet.dataset.theme, 'telegram');
  assert.equal(alreadySet.writes, 0);

  // Telegram dark is applied before paint as well.
  const telegramDark = runInitScript({ cookie: 'theme=telegram-dark' });
  assert.equal(telegramDark.dataset.theme, 'telegram-dark');
  assert.equal(telegramDark.writes, 1);

  // Brutalist is applied before paint as well.
  const brutalist = runInitScript({ cookie: 'theme=brutalist' });
  assert.equal(brutalist.dataset.theme, 'brutalist');

  // Light, dark, or missing cookies clear any stale data-theme attribute.
  for (const cookie of ['theme=light', 'theme=dark', 'theme=bogus', '']) {
    const cleared = runInitScript({ cookie, presetDatasetTheme: 'telegram' });
    assert.equal('theme' in cleared.dataset, false);
  }
});

test('initializeTheme syncs documentElement.dataset.theme from document.cookie', () => {
  const previousDocument = globalThis.document;
  try {
    globalThis.document = {
      cookie: 'theme=telegram',
      documentElement: { dataset: {} },
    };
    assert.equal(getSavedTheme(), 'telegram');
    assert.equal(initializeTheme(), 'telegram');
    assert.equal(globalThis.document.documentElement.dataset.theme, 'telegram');

    globalThis.document.cookie = 'theme=telegram-dark';
    assert.equal(getSavedTheme(), 'telegram-dark');
    assert.equal(initializeTheme(), 'telegram-dark');
    assert.equal(globalThis.document.documentElement.dataset.theme, 'telegram-dark');

    globalThis.document.cookie = 'theme=light';
    assert.equal(initializeTheme(), 'light');
    assert.equal('theme' in globalThis.document.documentElement.dataset, false);
  } finally {
    if (previousDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = previousDocument;
    }
  }
});

test('applyThemePreference updates cookie, root dataset, and notifies listeners', async () => {
  const previousDocument = globalThis.document;
  let notifications = 0;
  const unsubscribe = subscribeToThemeChange(() => {
    notifications += 1;
  });

  try {
    globalThis.document = {
      cookie: '',
      documentElement: { dataset: {} },
    };

    assert.equal(await applyThemePreference('telegram'), 'telegram');
    assert.match(globalThis.document.cookie, /^theme=telegram;/);
    assert.equal(globalThis.document.documentElement.dataset.theme, 'telegram');
    assert.equal(notifications, 1);

    assert.equal(await applyThemePreference('telegram-dark'), 'telegram-dark');
    assert.match(globalThis.document.cookie, /^theme=telegram-dark;/);
    assert.equal(globalThis.document.documentElement.dataset.theme, 'telegram-dark');
    assert.equal(notifications, 2);

    assert.equal(await applyThemePreference('brutalist'), 'brutalist');
    assert.match(globalThis.document.cookie, /^theme=brutalist;/);
    assert.equal(globalThis.document.documentElement.dataset.theme, 'brutalist');
    assert.equal(notifications, 3);

    assert.equal(await applyThemePreference('light'), 'light');
    assert.match(globalThis.document.cookie, /^theme=light;/);
    assert.equal('theme' in globalThis.document.documentElement.dataset, false);
    assert.equal(notifications, 4);
  } finally {
    unsubscribe();
    if (previousDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = previousDocument;
    }
  }
});

// ---------------------------------------------------------------------------
// The Telegram themes' stylesheet: a light/dark palette plus the two wallpapers
// ---------------------------------------------------------------------------
import { readFileSync, existsSync } from 'node:fs';

const telegramCss = readFileSync(new URL('../app/telegram.css', import.meta.url), 'utf8');

function palette(selector) {
  const start = telegramCss.indexOf(`${selector} {`);
  assert.ok(start >= 0, `${selector} palette exists`);
  const end = telegramCss.indexOf('\n}', start);
  return telegramCss.slice(start, end);
}

test('both Telegram palettes carry the client\'s own wallpaper tokens', () => {
  const light = palette('html[data-theme="telegram"]');
  const dark = palette('html[data-theme="telegram-dark"]');

  assert.match(light, /--tg-pattern-tile: url\("\/api\/telegram-pattern"\)/);
  assert.match(dark, /--tg-pattern-tile: url\("\/api\/telegram-pattern"\)/);

  // The four wallpaper stops of DEFAULT_LIGHT_WALLPAPER / DEFAULT_DARK_WALLPAPER.
  for (const stop of ['#bdcd8c', '#8eba89', '#83b28f', '#c5d3b0']) {
    assert.ok(light.includes(stop), `light wallpaper stop ${stop}`);
  }
  for (const stop of ['#4f5bd5', '#962fbf', '#dd6cb9', '#fec496']) {
    assert.ok(dark.includes(stop), `dark wallpaper stop ${stop}`);
  }
});

test('the night palette uses the client\'s derived bubble colors', () => {
  const dark = palette('html[data-theme="telegram-dark"]');
  assert.match(dark, /--tg-in-bg: #212121/);
  assert.match(dark, /--tg-out-bg: #766ac8/);
  assert.match(dark, /--tg-out-selected: #6549d4/);
  assert.match(dark, /--tg-in-meta: rgba\(255, 255, 255, 0\.5\)/);
  assert.match(dark, /--tg-out-meta: rgba\(255, 255, 255, 0\.8\)/);
  assert.match(dark, /--tg-code: #8774e1/);
  assert.match(dark, /--tg-code-bg: rgba\(0, 0, 0, 0\.5\)/);
  assert.match(dark, /--tg-text-placeholder: #a2acb4/);
});

test('the night palette matches themes.json values', () => {
  const dark = palette('html[data-theme="telegram-dark"]');
  const expected = {
    '--tg-primary': '#8774e1',
    '--tg-primary-shade': '#7b71c6',
    '--tg-primary-darker': '#7161bd',
    '--tg-background': '#212121',
    '--tg-background-secondary': '#0f0f0f',
    '--tg-background-secondary-accent': '#191919',
    '--tg-background-sidebar': '#0f0f0f',
    '--tg-chat-hover': '#2c2c2c',
    '--tg-chat-active': '#8774e1',
    '--tg-item-active': '#292929',
    '--tg-text': '#ffffff',
    '--tg-text-secondary': '#aaaaaa',
    '--tg-borders': '#303030',
    '--tg-borders-input': '#5b5b5a',
    '--tg-dividers': '#3b3b3d',
    '--tg-username': '#e9eef4',
    '--tg-link': '#8774e1',
  };
  for (const [name, value] of Object.entries(expected)) {
    assert.ok(
      new RegExp(`${name}: ${value};`).test(dark),
      `${name} should be ${value}`,
    );
  }
});

test('the doodle tile is served from lib with intrinsic dimensions and isolated wallpaper layers', async () => {
  assert.ok(existsSync(new URL('../lib/tg-pattern.svg', import.meta.url)), 'lib/tg-pattern.svg exists');
  assert.ok(existsSync(new URL('../app/api/telegram-pattern/route.js', import.meta.url)), 'pattern API route exists');
  const svg = readFileSync(new URL('../lib/tg-pattern.svg', import.meta.url), 'utf8');
  assert.match(svg, /width="1440"/);
  assert.match(svg, /height="2960"/);
  assert.match(svg, /viewBox="0 0 1440 2960"/);
  assert.ok(svg.includes('<path'), 'the tile carries doodle paths');

  const wallpaperContainer = palette(
    ':is(html[data-theme="telegram"], html[data-theme="telegram-dark"]) .tg-wallpaper',
  );
  assert.match(wallpaperContainer, /isolation: isolate;/);
  assert.match(wallpaperContainer, /background-color: var\(--tg-wallpaper-base\);/);

  const lightPattern = palette('html[data-theme="telegram"] .tg-wallpaper-pattern');
  assert.match(lightPattern, /background-image: var\(--tg-pattern-tile\), var\(--tg-pattern-tile\);/);
  assert.match(lightPattern, /background-size: auto clamp\(31\.25rem, 100%, 92rem\);/);
  assert.match(lightPattern, /mix-blend-mode: soft-light;/);
  assert.doesNotMatch(lightPattern, /mask-image/);

  const darkPattern = palette('html[data-theme="telegram-dark"] .tg-wallpaper-pattern');
  assert.match(darkPattern, /background-image: var\(--tg-wallpaper\);/);
  assert.match(darkPattern, /mask-image: var\(--tg-pattern-tile\), var\(--tg-pattern-tile\);/);
  assert.match(darkPattern, /mask-size: auto clamp\(31\.25rem, 100%, 92rem\);/);
  assert.match(darkPattern, /mix-blend-mode: normal;/);
  assert.doesNotMatch(darkPattern, /exclude|xor/);

  const {
    computeWallpaperMetrics,
    parseSvgPatternPaths,
    LIGHT_WALLPAPER_SPEC,
    DARK_WALLPAPER_SPEC,
  } = await import('../lib/telegramWallpaper.js');

  const parsed = parseSvgPatternPaths(svg);
  assert.equal(parsed.width, 1440);
  assert.equal(parsed.height, 2960);
  assert.equal(parsed.paths.length, 745);
  assert.ok(parsed.paths.every((d) => typeof d === 'string' && d.length > 0));

  const singleQuoted = parseSvgPatternPaths(
    `<svg viewBox="0 0 100 200"><path d='M0 0L10 10Z'/></svg>`,
  );
  assert.deepEqual(singleQuoted, {
    width: 100,
    height: 200,
    paths: ['M0 0L10 10Z'],
  });

  // 1x desktop laptop display is supersampled at 2x so sub-pixel strokes stay crisp.
  const laptop = computeWallpaperMetrics(1366, 768, 1, 16);
  assert.equal(laptop.scale, 2);
  assert.equal(laptop.canvasWidth, 2732);
  assert.equal(laptop.canvasHeight, 1536);
  assert.equal(laptop.tileHeight, 1536);
  assert.equal(laptop.startY, 0);

  // Lowering viewport height in DevTools clamps tile height at 31.25rem (500px).
  const compactDevtools = computeWallpaperMetrics(600, 360, 1, 16);
  assert.equal(compactDevtools.scale, 2);
  assert.equal(compactDevtools.tileHeight, 1000);
  assert.ok(compactDevtools.startY <= 0);
  assert.equal((compactDevtools.canvasHeight - compactDevtools.startY) % compactDevtools.tileHeight, 0);

  // Very tall desktop monitors cap tile height at 92rem (1472px) and tile upward from bottom.
  const tallDesktop = computeWallpaperMetrics(1920, 1800, 2, 16);
  assert.equal(tallDesktop.tileHeight, 1472 * 2);
  assert.ok(tallDesktop.startY <= 0);
  assert.equal((tallDesktop.canvasHeight - tallDesktop.startY) % tallDesktop.tileHeight, 0);

  assert.equal(LIGHT_WALLPAPER_SPEC.base, '#aac192');
  assert.equal(DARK_WALLPAPER_SPEC.base, '#000000');
});
